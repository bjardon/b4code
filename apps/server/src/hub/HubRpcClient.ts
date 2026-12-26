import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Socket from "effect/socket/Socket";

import { upstreamWebSocketConstructor } from "../device/DeviceHubProxy.ts";
import { encodeFrame, type EncodedExit, parseServerFrames } from "./HubWire.ts";

const PING_INTERVAL = "10 seconds";
/** A stopped sandbox leaves its sockets open with nothing behind them, so silence ends them. */
const SILENCE_LIMIT_MS = 25_000;

/** The connection ended before an answer came, so whether the machine acted is unknown. */
export class HubConnectionLost extends Schema.TaggedError<HubConnectionLost>()(
  "HubConnectionLost",
  { message: Schema.String },
) {}

export interface HubRpcConnection {
  /** The answer as it was sent, a refusal included. */
  readonly request: (
    tag: string,
    payload: unknown,
  ) => Effect.Effect<EncodedExit, HubConnectionLost>;
  /** Ends when the method does; fails only with the connection. */
  readonly stream: (tag: string, payload: unknown) => Stream.Stream<unknown, HubConnectionLost>;
  readonly closed: Effect.Effect<void>;
}

interface Pending {
  readonly chunk: (values: ReadonlyArray<unknown>) => void;
  readonly exit: (exit: EncodedExit) => void;
  readonly lost: () => void;
}

const lost = new HubConnectionLost({ message: "The connection to the machine ended." });
const lostCause = Cause.fail(lost);

/** Speaks the RPC protocol without schemas, over a socket that lives as long as the scope. */
export const connectRpc = Effect.fn("hub.connectRpc")(function* (
  url: string,
  headers: Readonly<Record<string, string>>,
) {
  const socket = yield* Socket.makeWebSocket(url, {
    openTimeout: "10 seconds",
    headers: { ...headers },
  }).pipe(Effect.provide(upstreamWebSocketConstructor));
  const { pull } = yield* socket.reader;
  const writer = yield* socket.writer;
  const clock = yield* Clock.Clock;
  const pending = new Map<string, Pending>();
  const closed = yield* Deferred.make<void>();
  let open = true;
  let nextId = 1;
  let lastInbound = clock.currentTimeMillisUnsafe();

  const end = Effect.suspend(() => {
    open = false;
    const waiting = [...pending.values()];
    pending.clear();
    for (const entry of waiting) entry.lost();
    return Deferred.succeed(closed, undefined);
  });

  const write = (frame: Parameters<typeof encodeFrame>[0]) =>
    writer.write(encodeFrame(frame)).pipe(Effect.mapError(() => lost));

  yield* Effect.gen(function* () {
    for (;;) {
      const batch = yield* pull;
      lastInbound = clock.currentTimeMillisUnsafe();
      for (const data of batch) {
        for (const frame of parseServerFrames(data)) {
          if (frame._tag === "Chunk") {
            pending.get(String(frame.requestId))?.chunk(frame.values);
            yield* write({ _tag: "Ack", requestId: frame.requestId });
          } else if (frame._tag === "Exit") {
            const entry = pending.get(String(frame.requestId));
            pending.delete(String(frame.requestId));
            entry?.exit(frame.exit);
          }
        }
      }
    }
  }).pipe(Effect.ignoreCause, Effect.ensuring(end), Effect.forkScoped);

  yield* Effect.gen(function* () {
    for (;;) {
      yield* Effect.sleep(PING_INTERVAL);
      if (clock.currentTimeMillisUnsafe() - lastInbound > SILENCE_LIMIT_MS) return;
      yield* write({ _tag: "Ping" });
    }
  }).pipe(Effect.ignoreCause, Effect.ensuring(end), Effect.forkScoped);
  yield* Effect.addFinalizer(() => end);

  const start = (tag: string, payload: unknown, entry: Pending) =>
    Effect.suspend(() => {
      if (!open) return Effect.fail(lost);
      const id = String(nextId++);
      pending.set(id, entry);
      return write({ _tag: "Request", id, tag, payload }).pipe(Effect.as(id));
    });
  const abandon = (id: string) =>
    Effect.suspend(() =>
      pending.delete(id)
        ? write({ _tag: "Interrupt", requestId: id }).pipe(Effect.ignore)
        : Effect.void,
    );

  const request: HubRpcConnection["request"] = Effect.fnUntraced(function* (tag, payload) {
    const answer = yield* Deferred.make<EncodedExit, HubConnectionLost>();
    const id = yield* start(tag, payload, {
      chunk: () => undefined,
      exit: (exit) => Deferred.doneUnsafe(answer, Effect.succeed(exit)),
      lost: () => Deferred.doneUnsafe(answer, Effect.fail(lost)),
    });
    return yield* Deferred.await(answer).pipe(Effect.onInterrupt(() => abandon(id)));
  });

  const stream: HubRpcConnection["stream"] = (tag, payload) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const queue = yield* Queue.unbounded<unknown, HubConnectionLost | Cause.Done>();
        const id = yield* start(tag, payload, {
          chunk: (values) => Queue.offerAllUnsafe(queue, values),
          exit: () => Queue.endUnsafe(queue),
          lost: () => Queue.failCauseUnsafe(queue, lostCause),
        });
        yield* Effect.addFinalizer(() => abandon(id));
        return Stream.fromQueue(queue);
      }),
    );

  return {
    request,
    stream,
    closed: Deferred.await(closed),
  } satisfies HubRpcConnection;
});
