import { HUB_WS_METHODS, HubError, HubRpcs, type HubStreamEvent } from "@t3tools/contracts/hub";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as RpcGroup from "effect/rpc/RpcGroup";

import * as HubAttachment from "./HubAttachment.ts";
import * as HubNodes from "./HubNodes.ts";
import * as HubWorkspace from "./HubWorkspace.ts";

const HubRpcGroup = RpcGroup.make(...HubRpcs);

const optional = <I, S>(key: Context.Key<I, S>) =>
  Effect.serviceOption(key).pipe(
    Effect.map(
      Option.match({
        onNone: () => Context.empty(),
        onSome: (service) => Context.make(key, service),
      }),
    ),
  );

/** The hub services this server runs, if any, to hand to each connection's handlers. */
export const services = Effect.gen(function* () {
  return Context.mergeAll(
    yield* optional(HubNodes.HubNodes),
    yield* optional(HubWorkspace.HubWorkspace),
    yield* optional(HubAttachment.HubAttachment),
  );
});

/** The `hub.*` methods, for the WebSocket's handler group. */
export const handlers = Effect.gen(function* () {
  const nodes = yield* Effect.serviceOption(HubNodes.HubNodes);
  const workspace = yield* Effect.serviceOption(HubWorkspace.HubWorkspace);
  const attachment = yield* Effect.serviceOption(HubAttachment.HubAttachment);
  const notHub = Effect.fail(new HubError({ message: "This server is not a control plane." }));
  const withNodes = <A, E>(
    use: (service: HubNodes.HubNodes["Service"]) => Effect.Effect<A, E>,
  ): Effect.Effect<A, E | HubError> => (Option.isSome(nodes) ? use(nodes.value) : notHub);

  return HubRpcGroup.of({
    [HUB_WS_METHODS.subscribe]: () => {
      if (Option.isNone(nodes) || Option.isNone(workspace)) return Stream.fromEffect(notHub);
      const service = nodes.value;
      const shared = workspace.value;
      return Stream.unwrap(
        Effect.gen(function* () {
          const changes = yield* shared.changes;
          const snapshot: HubStreamEvent = {
            type: "snapshot",
            nodes: yield* service.nodes,
            queue: yield* service.queue,
            workspace: yield* shared.entries,
          };
          return Stream.make(snapshot).pipe(
            Stream.concat(
              Stream.mergeAll(
                [
                  service.nodeChanges.pipe(
                    Stream.map((list): HubStreamEvent => ({ type: "nodes", nodes: list })),
                  ),
                  service.queueChanges.pipe(
                    Stream.map((list): HubStreamEvent => ({ type: "queue", queue: list })),
                  ),
                  Stream.fromSubscription(changes).pipe(
                    Stream.map((entries): HubStreamEvent => ({
                      type: "workspace",
                      workspace: entries,
                    })),
                  ),
                ],
                { concurrency: "unbounded" },
              ),
            ),
          );
        }),
      );
    },
    [HUB_WS_METHODS.cancelQueued]: ({ id }) =>
      withNodes((service) => service.cancel(id).pipe(Effect.map((cancelled) => ({ cancelled })))),
    [HUB_WS_METHODS.retryQueued]: ({ id }) =>
      withNodes((service) => service.retry(id).pipe(Effect.as({}))),
    [HUB_WS_METHODS.putWorkspace]: ({ entries }) =>
      Option.isNone(workspace)
        ? notHub
        : workspace.value.put(entries).pipe(Effect.map((saved) => ({ entries: saved }))),
    [HUB_WS_METHODS.attach]: (hub) =>
      Option.isNone(attachment)
        ? Stream.fromEffect(
            Effect.fail(new HubError({ message: "This server takes no control plane." })),
          )
        : attachment.value.events(hub),
    [HUB_WS_METHODS.respond]: ({ id, response }) =>
      Option.isNone(attachment)
        ? Effect.succeed({})
        : attachment.value.respond(id, response).pipe(Effect.as({})),
  });
});
