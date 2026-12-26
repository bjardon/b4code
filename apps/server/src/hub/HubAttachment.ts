import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type HubAttachEvent,
  HubError,
  type HubMachine,
  type HubNodeRequest,
  type HubNodeResponse,
} from "@t3tools/contracts/hub";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

const FLUSH_TIMEOUT = "20 seconds";
/** A move may clone and install before it answers. */
const REQUEST_TIMEOUT = "45 minutes";

/** A machine's end of its hub's connection: how it asks the hub for things only the hub can do. */
export class HubAttachment extends Context.Service<
  HubAttachment,
  {
    readonly attached: Effect.Effect<boolean>;
    /** Held open by the hub. The latest hub to attach is the one that is asked. */
    readonly events: (hub: {
      readonly environmentId: EnvironmentId;
      readonly machines: ReadonlyArray<HubMachine>;
    }) => Stream.Stream<HubAttachEvent>;
    /** Where the attached hub can move work; empty without one. */
    readonly machines: Effect.Effect<ReadonlyArray<HubMachine>>;
    readonly respond: (id: string, response: HubNodeResponse) => Effect.Effect<void>;
    /** Has the hub save everything here. Gives up quietly, because the caller is stopping anyway. */
    readonly flush: Effect.Effect<void>;
    readonly request: (request: HubNodeRequest) => Effect.Effect<HubNodeResponse, HubError>;
  }
>()("t3/hub/HubAttachment") {}

const make = Effect.sync(() => {
  const hubs: Array<{
    readonly queue: Queue.Queue<HubAttachEvent>;
    readonly machines: ReadonlyArray<HubMachine>;
  }> = [];
  const waiting = new Map<string, Deferred.Deferred<HubNodeResponse>>();
  let nextId = 1;

  const ask = Effect.fn("HubAttachment.ask")(function* (event: (id: string) => HubAttachEvent) {
    const hub = hubs.at(-1);
    if (hub === undefined) {
      return yield* new HubError({ message: "No control plane is connected to this machine." });
    }
    const id = String(nextId++);
    const answer = yield* Deferred.make<HubNodeResponse>();
    waiting.set(id, answer);
    yield* Queue.offer(hub.queue, event(id));
    return yield* Deferred.await(answer).pipe(
      Effect.ensuring(Effect.sync(() => waiting.delete(id))),
    );
  });

  return HubAttachment.of({
    attached: Effect.sync(() => hubs.length > 0),
    machines: Effect.sync(() => hubs.at(-1)?.machines ?? []),
    events: ({ machines }) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const queue = yield* Queue.unbounded<HubAttachEvent>();
          yield* Effect.acquireRelease(
            Effect.sync(() => {
              const hub = { queue, machines };
              hubs.push(hub);
              return hub;
            }),
            (hub) => Effect.sync(() => hubs.splice(hubs.indexOf(hub), 1)),
          );
          yield* Queue.offer(queue, { type: "attached" });
          return Stream.fromQueue(queue);
        }),
      ),
    respond: Effect.fn("HubAttachment.respond")((id, response) =>
      Effect.suspend(() => {
        const answer = waiting.get(id);
        return answer === undefined ? Effect.void : Deferred.succeed(answer, response);
      }),
    ),
    flush: ask((id) => ({ type: "flush", id })).pipe(
      Effect.timeoutOption(FLUSH_TIMEOUT),
      Effect.ignore,
    ),
    request: Effect.fn("HubAttachment.request")((request) =>
      ask((id) => ({ type: "request", id, request })).pipe(
        Effect.timeoutOrElse({
          duration: REQUEST_TIMEOUT,
          orElse: () =>
            Effect.fail(new HubError({ message: "The control plane did not answer in time." })),
        }),
      ),
    ),
  });
});

export const layer = Layer.effect(HubAttachment, make);
