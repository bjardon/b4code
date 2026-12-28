import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthOrchestrationReadScope,
  AuthStandardClientScopes,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { BoatSandboxError, type BoatSandboxPower } from "@t3tools/contracts/boatSandbox";
import { HUB_NODE_AWAY_DEFECT } from "@t3tools/contracts/hub";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { PeerLinkSummary } from "@t3tools/contracts/peerLink";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as BoatSandboxes from "../boat/BoatSandboxes.ts";
import * as ServerConfig from "../config.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import {
  descriptorOf,
  layerEnvironmentAuth,
  layerLinkingEnvironment,
} from "../peer/PeerLinks.testkit.ts";
import * as ProcessRunner from "../processRunner.ts";
import { applyShellItem, MIRROR_KEYS } from "./HubMirror.ts";
import * as HubNodes from "./HubNodes.ts";
import * as HubOffline from "./HubOffline.ts";
import * as HubProxy from "./HubProxy.ts";
import * as HubSettings from "./HubSettings.ts";
import * as HubStore from "./HubStore.ts";
import * as HubUpstream from "./HubUpstream.ts";
import { dieExit, encodeFrame, parseClientFrames } from "./HubWire.ts";

const hub = descriptorOf("environment-hub", "Hub");
const machine = descriptorOf("environment-box", "Box");
const { environmentId } = machine;
const threadId = ThreadId.make("thread-1");
const { dispatchCommand, launchThread, subscribeShell } = ORCHESTRATION_V2_WS_METHODS;
const listRefs = WS_METHODS.vcsListRefs;
const getConfig = WS_METHODS.serverGetConfig;
const branches = [
  { name: "feature", current: true, isDefault: false, worktreePath: null },
  { name: "main", current: false, isDefault: true, worktreePath: null },
];

const thread = (title: string) => ({ id: threadId, title, updatedAt: "2026-01-01T00:00:00.000Z" });

/** Serves routes on a socket of their own and returns the address. */
const serve = Effect.fn(function* <E, R>(routes: Layer.Layer<never, E, R>) {
  const server = yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest));
  yield* HttpRouter.serve(routes, { disableListenLog: true, disableLogger: true }).pipe(
    Layer.provide(Layer.succeedContext(server)),
    Layer.fresh,
    Layer.build,
  );
  const { address } = Context.get(server, HttpServer.HttpServer);
  if (address._tag === "UnixPathAddress") return yield* Effect.die("expected a TCP address");
  return `http://127.0.0.1:${address.port}`;
});

/** A machine that lists one thread, records the commands it gets, and can refuse one. */
const serveMachine = Effect.gen(function* () {
  const commands = yield* Queue.unbounded<string>();
  const refused = yield* Ref.make<string | undefined>(undefined);
  const launched = yield* Deferred.make<void>();
  const answerLaunch = yield* Deferred.make<void>();
  const handler = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const socket = yield* request.upgrade;
    const { pull } = yield* socket.reader;
    const writer = yield* socket.writer;
    for (;;) {
      for (const data of yield* pull) {
        for (const frame of parseClientFrames(data)) {
          if (frame._tag !== "Request") continue;
          const { id: requestId, tag, payload } = frame;
          if (tag === subscribeShell) {
            const snapshot = {
              snapshotSequence: 1,
              projects: [{ id: "project-1", workspaceRoot: "/repo" }],
              threads: [thread("Before")],
              archivedThreads: [],
            };
            const values = [
              { kind: "snapshot", snapshot },
              { kind: "thread.updated", sequence: 2, thread: thread("After") },
            ];
            yield* writer.write(encodeFrame({ _tag: "Chunk", requestId, values }));
          } else if (tag === dispatchCommand) {
            const id =
              Predicate.isObject(payload) && "commandId" in payload
                ? String(payload.commandId)
                : "";
            yield* Queue.offer(commands, id);
            const exit =
              (yield* Ref.get(refused)) === id
                ? dieExit("No such thread.")
                : { _tag: "Success" as const, value: { sequence: 3 } };
            yield* writer.write(encodeFrame({ _tag: "Exit", requestId, exit }));
          } else if (tag === launchThread) {
            const exit = { _tag: "Success" as const, value: "launched" };
            yield* Deferred.succeed(launched, undefined);
            yield* Deferred.await(answerLaunch).pipe(
              Effect.andThen(writer.write(encodeFrame({ _tag: "Exit", requestId, exit }))),
              Effect.forkScoped,
            );
          } else if (tag === listRefs) {
            const exit = { _tag: "Success" as const, value: { isRepo: true, refs: branches } };
            yield* writer.write(encodeFrame({ _tag: "Exit", requestId, exit }));
          } else if (!/subscribe|attach/i.test(tag)) {
            yield* writer.write(encodeFrame({ _tag: "Exit", requestId, exit: dieExit("Unknown") }));
          }
        }
      }
    }
  }).pipe(
    Effect.scoped,
    Effect.catchCause(() => Effect.succeed(HttpServerResponse.empty())),
  );
  /** What each forwarded HTTP request was signed with. */
  const signatures = yield* Queue.unbounded<string | undefined>();
  const http = Effect.gen(function* () {
    const { headers, url } = yield* HttpServerRequest.HttpServerRequest;
    // The hub reads transcripts for itself.
    if (!url.startsWith("/api/orchestration/")) {
      yield* Queue.offer(signatures, headers.authorization);
    }
    return HttpServerResponse.jsonUnsafe({ from: "box" }, { headers: { "set-cookie": "a=b" } });
  });
  const url = yield* serve(
    Layer.merge(HttpRouter.add("GET", "/ws", handler), HttpRouter.add("*", "/*", http)),
  );
  return { url, commands, refused, launched, answerLaunch, signatures };
});

const layerServices = BoatSandboxes.layer.pipe(
  Layer.provideMerge(layerLinkingEnvironment(hub)),
  Layer.provideMerge(ProcessRunner.layer),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-hub-nodes-" })),
  Layer.provideMerge(Layer.merge(NodeServices.layer, FetchHttpClient.layer)),
);

const setup = Effect.fn(function* (options: {
  readonly sandbox: boolean;
  /** Starts wait in `starts` for the test to answer for boat. */
  readonly heldStarts?: boolean;
}) {
  const served = yield* serveMachine;
  const up = yield* Ref.make(false);
  const starts = yield* Queue.unbounded<{
    /** The hub's own wait for boat, which ends once the hub is done with the answer. */
    readonly waiting: Fiber.Fiber<unknown, unknown>;
    readonly answer: Deferred.Deferred<void, BoatSandboxError>;
  }>();
  const wakes = yield* Ref.make(0);
  const boatPower = yield* Ref.make<BoatSandboxPower | "unreachable">("running");
  /** One entry for each time the hub asked boat. */
  const boatAsked = yield* Queue.unbounded<BoatSandboxPower | "unreachable">();
  let beforeStop: (id: typeof environmentId) => Effect.Effect<void> = () => Effect.void;
  const file = `${yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()}/hub.sqlite`;
  const context = yield* Layer.build(layerServices);
  const links = Context.get(context, PeerLinks.PeerLinks);
  const sandboxes = Context.get(context, BoatSandboxes.BoatSandboxes);
  const link: PeerLinkSummary = {
    environmentId,
    label: "Box",
    urls: [served.url],
    access: "full-access",
    linkedAt: DateTime.makeUnsafe(0),
    expiresAt: DateTime.makeUnsafe(30 * 86_400_000),
    lastReachedAt: null,
    lastError: null,
    status: "reachable",
  };
  const layerAround = Layer.mergeAll(
    Layer.succeed(PeerLinks.PeerLinks, { ...links, list: links.list.pipe(Effect.as([link])) }),
    Layer.succeed(BoatSandboxes.BoatSandboxes, {
      ...sandboxes,
      sandboxFor: () =>
        Effect.succeed(
          options.sandbox
            ? Option.some({ id: "sbx", environmentId, label: "Box", url: served.url })
            : Option.none(),
        ),
      power: () =>
        Ref.get(boatPower).pipe(
          Effect.tap((power) => Queue.offer(boatAsked, power)),
          Effect.flatMap((power) =>
            power === "unreachable"
              ? Effect.fail(new BoatSandboxError({ message: "boat is down" }))
              : Effect.succeedSome(power),
          ),
        ),
      wake: () =>
        Ref.update(wakes, (count) => count + 1).pipe(
          Effect.andThen(
            options.heldStarts !== true
              ? Ref.set(up, true)
              : Effect.withFiber((waiting) => {
                  const answer = Deferred.makeUnsafe<void, BoatSandboxError>();
                  return Queue.offer(starts, { waiting, answer }).pipe(
                    Effect.andThen(Deferred.await(answer)),
                  );
                }),
          ),
          Effect.as({
            environmentId,
            sandboxId: "sbx",
            label: "Box",
            power: "running" as const,
            serverAnswering: true,
            stopsAt: null,
            error: null,
          }),
        ),
      beforeStops: (hook) =>
        Effect.sync(() => {
          beforeStop = hook;
        }),
      beforeWakes: () => Effect.void,
    }),
    Layer.succeed(HubUpstream.HubUpstream, {
      route: () =>
        Ref.get(up).pipe(
          Effect.map((running) =>
            running ? Option.some({ url: served.url, descriptor: machine }) : Option.none(),
          ),
        ),
      token: () => Effect.succeed("token"),
      linkRefused: () => Effect.succeed(false),
      verify: () => Effect.undefined,
      linkCode: () => Effect.succeed("code"),
    }),
    FetchHttpClient.layer,
  );
  /** The control plane's process. Building it again on the same file is a restart. */
  const start = Layer.build(
    HubNodes.layer.pipe(
      Layer.provideMerge(HubSettings.layer),
      Layer.provideMerge(HubStore.layer(file)),
      Layer.provideMerge(layerAround),
      Layer.provideMerge(Layer.succeedContext(context)),
      Layer.fresh,
    ),
  ).pipe(
    Effect.flatMap((context) =>
      Effect.gen(function* () {
        const offline = yield* HubOffline.make;
        const nodes = yield* HubNodes.HubNodes;
        const ask = Effect.fn(function* (
          command: Readonly<Record<string, unknown>>,
          scopes: ReadonlyArray<AuthEnvironmentScope> = AuthStandardClientScopes,
        ) {
          const node = yield* nodes.node(environmentId).pipe(Effect.flatMap(Effect.fromOption));
          const answer = yield* offline.answer(
            node,
            { _tag: "Request", id: 1, tag: dispatchCommand, payload: command },
            scopes,
            "key",
          );
          return answer.type === "exit" ? answer.exit : dieExit(answer.type);
        });
        const launch = Effect.fn(function* (commandId: string, text = "Hello") {
          const node = yield* nodes.node(environmentId).pipe(Effect.flatMap(Effect.fromOption));
          const payload = {
            commandId,
            threadId,
            projectId: "project-1",
            title: "New",
            modelSelection: { instanceId: "codex", model: "model" },
            runtimeMode: "full-access",
            interactionMode: "default",
            workspaceStrategy: { type: "root" },
            initialMessage: { messageId: `message-${commandId}`, text, attachments: [] },
          };
          const answer = yield* offline.answer(
            node,
            { _tag: "Request", id: 1, tag: launchThread, payload },
            AuthStandardClientScopes,
            "key",
          );
          return answer.type === "wait" ? yield* answer.exit : dieExit(answer.type);
        });
        const read = Effect.fn(function* (tag: string, payload: unknown) {
          const node = yield* nodes.node(environmentId).pipe(Effect.flatMap(Effect.fromOption));
          const frame = { _tag: "Request" as const, id: 1, tag, payload };
          const answer = yield* offline.answer(node, frame, AuthStandardClientScopes, "key");
          return answer.type === "exit" ? answer.exit : dieExit(answer.type);
        });
        return { nodes, ask, launch, read, store: yield* HubStore.HubStore, context };
      }).pipe(Effect.provide(context)),
    ),
  );
  return {
    ...served,
    up,
    wakes,
    boatPower,
    boatAsked,
    /** boat accepts the stop, and the machine answers until it is frozen. */
    beginStop: Effect.suspend(() => beforeStop(environmentId)),
    starts,
    file,
    start,
    stop: Effect.suspend(() => beforeStop(environmentId)).pipe(Effect.andThen(Ref.set(up, false))),
  };
});

const message = (commandId: string) => ({
  type: "message.dispatch",
  commandId,
  threadId,
  messageId: `message-${commandId}`,
  text: `do ${commandId}`,
  attachments: [],
  createdBy: "user",
  creationSource: "web",
  dispatchMode: { type: "start_immediately" },
});
const pin = (commandId: string) => ({ type: "thread.pin", commandId, threadId });

const layer = NodeServices.layer;

it.effect("answers what a new thread needs while the machine sleeps", () =>
  Effect.gen(function* () {
    const box = yield* setup({ sandbox: true });
    const { nodes, ask, read, store } = yield* box.start;
    yield* ask(message("a"));
    yield* nodes.awaitTurn(environmentId, true);
    yield* box.stop;
    yield* nodes.awaitTurn(environmentId, false);

    const search = { cwd: "/repo", query: "MAIN", refresh: true, limit: 2 };
    expect(yield* read(listRefs, search)).toMatchObject({
      _tag: "Success",
      value: { isRepo: true, refs: [{ name: "main", isDefault: true }] },
    });
    expect(yield* read(listRefs, { cwd: "/other" })).toMatchObject({
      cause: [{ defect: { name: HUB_NODE_AWAY_DEFECT } }],
    });

    const failed = { status: "error", installed: true, message: "Timed out" };
    const signedOut = { ...failed, auth: { status: "unauthenticated" } };
    const providers = [{ ...failed, auth: { status: "unknown" } }, signedOut];
    yield* store.saveRead(environmentId, MIRROR_KEYS.config, { serverTime: "", providers });
    expect(yield* read(getConfig, {})).toMatchObject({
      value: {
        providers: [{ status: "ready", installed: true, auth: { status: "unknown" } }, signedOut],
      },
    });
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("wakes a sandbox for a message and delivers everything queued, in order", () =>
  Effect.gen(function* () {
    const box = yield* setup({ sandbox: true });
    const { nodes, ask, store } = yield* box.start;

    expect((yield* ask(pin("a")))._tag).toBe("Success");
    expect(yield* Ref.get(box.wakes)).toBe(0);
    const refused = yield* ask(message("x"), [AuthOrchestrationReadScope]);
    expect(refused._tag).toBe("Failure");
    expect((yield* ask(message("b")))._tag).toBe("Success");

    yield* nodes.awaitTurn(environmentId, true);
    expect(yield* Queue.takeAll(box.commands)).toEqual(["a", "b"]);
    expect(yield* nodes.queue).toEqual([]);
    expect(yield* Ref.get(box.wakes)).toBe(1);

    yield* box.stop;
    yield* nodes.awaitTurn(environmentId, false);
    const saved = yield* store.read(environmentId, MIRROR_KEYS.shell);
    expect(Option.getOrThrow(saved).value).toMatchObject({ threads: [{ title: "After" }] });
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("keeps a machine that came up although boat says its start failed", () =>
  Effect.gen(function* () {
    const box = yield* setup({ sandbox: true, heldStarts: true });
    const { nodes, ask } = yield* box.start;
    yield* ask(message("a"));
    const start = yield* Queue.take(box.starts);
    yield* Ref.set(box.up, true);
    yield* nodes.recheck(environmentId);
    yield* nodes.awaitTurn(environmentId, true);

    yield* Deferred.fail(start.answer, new BoatSandboxError({ message: "boat timed out" }));
    yield* Fiber.await(start.waiting);
    expect(Option.getOrThrow(yield* nodes.node(environmentId))).toMatchObject({
      status: "live",
      error: null,
    });
    expect(yield* Queue.takeAll(box.commands)).toEqual(["a"]);
    expect(yield* nodes.queue).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("starts a machine again for a message sent after an earlier start was stopped", () =>
  Effect.gen(function* () {
    const box = yield* setup({ sandbox: true, heldStarts: true });
    const { nodes, ask } = yield* box.start;
    yield* ask(message("a"));
    const first = yield* Queue.take(box.starts);
    yield* box.stop;
    yield* ask(message("b"));
    const second = yield* Queue.take(box.starts);
    yield* box.stop;
    yield* ask(message("c"));
    const third = yield* Queue.take(box.starts);

    const stopped = new BoatSandboxError({ message: "stopped again" });
    const statuses = nodes.queue.pipe(Effect.map((queue) => queue.map(({ status }) => status)));
    yield* Deferred.fail(first.answer, stopped);
    yield* Fiber.await(first.waiting);
    expect(yield* statuses).toEqual(["queued", "queued", "queued"]);

    // boat has started it, and the hub has yet to reach it.
    yield* Deferred.succeed(third.answer, undefined);
    yield* Fiber.await(third.waiting);
    yield* Deferred.fail(second.answer, stopped);
    yield* Fiber.await(second.waiting);
    expect(yield* statuses).toEqual(["queued", "queued", "queued"]);

    yield* Ref.set(box.up, true);
    yield* nodes.recheck(environmentId);
    yield* nodes.awaitTurn(environmentId, true);
    expect(yield* Queue.takeAll(box.commands)).toEqual(["a", "b", "c"]);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("leaves a machine alone for as long as boat is stopping it", () =>
  Effect.gen(function* () {
    const box = yield* setup({ sandbox: true });
    const { nodes } = yield* box.start;
    const status = nodes.node(environmentId).pipe(Effect.map(Option.map((node) => node.status)));
    expect(yield* status).toEqual(Option.some("asleep"));
    yield* nodes.wake(environmentId);
    yield* nodes.awaitTurn(environmentId, true);

    yield* box.beginStop;
    yield* Ref.set(box.boatPower, "stopping");
    yield* Queue.clear(box.boatAsked);
    yield* nodes.awaitTurn(environmentId, false);
    yield* TestClock.adjust("59 seconds");
    expect(yield* Queue.size(box.boatAsked)).toBe(0);
    yield* TestClock.adjust("1 second");
    for (let check = 0; check < 12; check += 1) {
      yield* TestClock.adjust("15 seconds").pipe(Effect.forkScoped);
      expect(yield* Queue.take(box.boatAsked)).toBe("stopping");
      expect(yield* status).toEqual(Option.some("asleep"));
    }

    // boat gives up on the stop and leaves the sandbox running.
    yield* Ref.set(box.boatPower, "running");
    yield* TestClock.adjust("1 minute").pipe(Effect.forkScoped);
    yield* nodes.awaitTurn(environmentId, true);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("does not connect to a machine that boat is stopping for someone else", () =>
  Effect.gen(function* () {
    const box = yield* setup({ sandbox: true });
    yield* Ref.set(box.up, true);
    yield* Ref.set(box.boatPower, "stopping");
    const { nodes } = yield* box.start;
    expect(yield* Queue.take(box.boatAsked)).toBe("stopping");
    expect(Option.getOrThrow(yield* nodes.node(environmentId)).status).toBe("asleep");

    // Without an answer from boat, a stop it reported before still counts, also after the machine
    // missed a probe.
    yield* Ref.set(box.boatPower, "unreachable");
    yield* Ref.set(box.up, false);
    yield* TestClock.adjust("20 seconds");
    yield* Ref.set(box.up, true);
    for (let check = 0; check < 60; check += 1) {
      expect(Option.getOrThrow(yield* nodes.node(environmentId)).status).toBe("asleep");
      yield* TestClock.adjust("15 seconds").pipe(Effect.forkScoped);
      expect(yield* Queue.take(box.boatAsked)).toBe("unreachable");
    }
    yield* nodes.awaitTurn(environmentId, true);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("keeps what may run only once in memory, and takes no id twice", () =>
  Effect.gen(function* () {
    const box = yield* setup({ sandbox: false });
    const action = {
      id: "one",
      environmentId,
      kind: "command",
      tag: WS_METHODS.scheduledTasksUpsert,
      payload: { signature: { secret: "webhook-signing-key" } },
      threadId: null,
      projectId: null,
      summary: "task",
      wakes: true,
      status: "queued",
      error: null,
      createdAt: 0,
    } as const;
    yield* Effect.scoped(
      Effect.gen(function* () {
        const { store } = yield* box.start;
        expect(yield* store.enqueue(action, [])).toBe("queued");
        expect(yield* store.enqueue(action, [])).toBe("queued");
        expect(yield* store.enqueue({ ...action, payload: {} }, [])).toBe("taken");
        expect(yield* store.move("one", "failed", "queued", null)).toBe(false);
        expect(Option.getOrThrow(yield* store.claim(environmentId)).payload).toEqual(
          action.payload,
        );
        const fileSystem = yield* FileSystem.FileSystem;
        for (const file of [box.file, `${box.file}-wal`]) {
          if (!(yield* fileSystem.exists(file))) continue;
          const bytes = new TextDecoder("latin1").decode(yield* fileSystem.readFile(file));
          expect(bytes).not.toContain("webhook-signing-key");
        }
      }),
    );
    const { store } = yield* box.start;
    expect(yield* store.queue).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("holds messages for a sleeping laptop across a restart, minus the cancelled ones", () =>
  Effect.gen(function* () {
    const laptop = yield* setup({ sandbox: false });
    yield* Effect.scoped(
      Effect.gen(function* () {
        const { nodes, ask } = yield* laptop.start;
        for (const id of ["a", "b", "c"]) yield* ask(message(id));
        expect(yield* nodes.cancel("a")).toBe(true);
      }),
    );
    expect(yield* Ref.get(laptop.wakes)).toBe(0);

    yield* Ref.set(laptop.refused, "b");
    yield* Ref.set(laptop.up, true);
    const { nodes } = yield* laptop.start;
    yield* nodes.awaitTurn(environmentId, true);
    expect(yield* Queue.takeAll(laptop.commands)).toEqual(["b", "c"]);
    expect(yield* nodes.queue).toMatchObject([
      { id: "b", status: "failed", error: "No such thread.", summary: "do b" },
    ]);

    yield* Ref.set(laptop.refused, undefined);
    yield* nodes.retry("b");
    expect(yield* Queue.take(laptop.commands)).toBe("b");
    yield* nodes.queueChanges.pipe(
      Stream.filter((queue) => queue.length === 0),
      Stream.take(1),
      Stream.runDrain,
    );
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("forwards only for a session of its own, under the credential it holds itself", () =>
  Effect.gen(function* () {
    const box = yield* setup({ sandbox: true });
    const { nodes, context } = yield* box.start;
    const authContext = yield* Layer.build(layerEnvironmentAuth("t3-hub-proxy-"));
    const auth = Context.get(authContext, EnvironmentAuth.EnvironmentAuth);
    const url = yield* serve(
      HubProxy.layer.pipe(Layer.provide(Layer.succeedContext(context))),
    ).pipe(Effect.provide(authContext));
    const full = (yield* auth.issueSession({ scopes: AuthStandardClientScopes })).token;
    const reader = (yield* auth.issueSession({ scopes: [AuthOrchestrationReadScope] })).token;
    const get = Effect.fn(function* (path: string, token?: string) {
      const response = yield* HttpClient.execute(
        HttpClientRequest.get(`${url}/hub/e/${environmentId}${path}`).pipe(
          token === undefined ? (request) => request : HttpClientRequest.bearerToken(token),
        ),
      );
      return { status: response.status, cookies: response.headers["set-cookie"] };
    }, Effect.provide(FetchHttpClient.layer));

    yield* nodes.wake(environmentId);
    yield* nodes.awaitTurn(environmentId, true);
    expect((yield* get("/api/anything")).status).toBe(401);
    expect((yield* get("/mcp", full)).status).toBe(404);
    expect((yield* get("/api/auth/%62rowser-session", full)).status).toBe(404);
    expect(yield* Queue.size(box.signatures)).toBe(0);
    expect(yield* get("/api/anything", full)).toEqual({ status: 200, cookies: undefined });
    expect(yield* Queue.take(box.signatures)).toBe("Bearer token");
    yield* get("/api/assets/signed", full);
    expect(yield* Queue.take(box.signatures)).toBeUndefined();

    yield* box.stop;
    yield* nodes.awaitTurn(environmentId, false);
    expect((yield* get("/api/orchestration/shell", full)).status).toBe(200);
    expect((yield* get("/api/orchestration/shell", reader)).status).toBe(503);
    expect((yield* get("/api/orchestration/shell")).status).toBe(401);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("replaces a waiting launch when its client lost the connection and sends it again", () =>
  Effect.gen(function* () {
    const laptop = yield* setup({ sandbox: false });
    const { nodes, launch } = yield* laptop.start;
    const waits = (id: string) =>
      nodes.queueChanges.pipe(
        Stream.filter((queue) => queue.some((action) => action.id === id)),
        Stream.take(1),
        Stream.runDrain,
      );
    yield* launch("first").pipe(Effect.forkScoped);
    yield* waits("first");
    yield* launch("again").pipe(Effect.forkScoped);
    yield* waits("again");
    expect((yield* nodes.queue).map(({ id }) => id)).toEqual(["again"]);

    // On its way, it can only answer for a launch that asks for the same.
    yield* Ref.set(laptop.up, true);
    yield* nodes.recheck(environmentId);
    yield* Deferred.await(laptop.launched);
    expect((yield* launch("edited", "Hello there"))._tag).toBe("Failure");
    const same = yield* launch("same").pipe(Effect.forkScoped({ startImmediately: true }));
    yield* Deferred.succeed(laptop.answerLaunch, undefined);
    expect(yield* Fiber.join(same)).toEqual({ _tag: "Success", value: "launched" });
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it("keeps the thread list when a machine sends only repository identities", () => {
  const project = { id: "project-1", workspaceRoot: "/repo", repositoryIdentity: null };
  const snapshot = { snapshotSequence: 2, projects: [project], archivedThreads: [] };
  const listed = applyShellItem(undefined, {
    kind: "snapshot",
    snapshot: { ...snapshot, threads: [thread("Kept")] },
  });
  const repositoryIdentity = { canonicalKey: "github.com/a/b" };

  const next = applyShellItem(listed, {
    kind: "snapshot",
    resolvedRepositoryIdentityRoots: ["/repo"],
    snapshot: { ...snapshot, projects: [{ ...project, repositoryIdentity }], threads: [] },
  });

  expect(next?.threads).toEqual([thread("Kept")]);
  expect(next?.projects).toEqual([{ ...project, repositoryIdentity }]);
});
