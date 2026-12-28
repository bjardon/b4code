import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerConfig from "../config.ts";
import * as BoatSandboxes from "./BoatSandboxes.ts";

const environmentId = EnvironmentId.make("environment-box");
const encoder = JSON.stringify;

/** boat and the sandbox's own server, which answers unless the sandbox is archived. */
const makeBoat = Effect.gen(function* () {
  const boat = {
    sandbox: { id: "bx_1", state: "archiving" } as Record<string, unknown>,
    /** Answers of 503 before boat works again. */
    outages: 0,
    booting: false,
    onResume: (): Record<string, unknown> => ({ id: "bx_1", state: "idle" }),
    resumes: 0,
    reads: yield* Queue.unbounded<void>(),
  };
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      const answer = (status: number, body: unknown) =>
        HttpClientResponse.fromWeb(request, new Response(encoder(body), { status }));
      if (request.url.startsWith("https://box.test")) {
        return answer(boat.booting || boat.sandbox.state === "archived" ? 502 : 200, {});
      }
      if (request.method === "POST") {
        if (request.url.endsWith("/stop")) {
          boat.sandbox = { id: "bx_1", state: "archiving" };
          return answer(202, {});
        }
        boat.resumes += 1;
        boat.sandbox = boat.onResume();
        return answer(202, {});
      }
      Queue.offerUnsafe(boat.reads, undefined);
      if (boat.outages > 0) {
        boat.outages -= 1;
        return answer(503, { message: "busy" });
      }
      return answer(200, { sandbox: boat.sandbox });
    }),
  );
  const layerServices = Layer.mergeAll(
    Layer.succeed(HttpClient.HttpClient, client),
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-boat-sandboxes-" }),
  ).pipe(Layer.provideMerge(NodeServices.layer));
  const context = yield* Layer.build(BoatSandboxes.layer.pipe(Layer.provideMerge(layerServices)));
  return yield* Effect.gen(function* () {
    const { baseDir } = yield* ServerConfig.ServerConfig;
    const path = (yield* Path.Path).join(baseDir, "boat.json");
    yield* (yield* FileSystem.FileSystem).writeFileString(
      path,
      encoder({
        apiKey: "key",
        sandboxes: [{ id: "bx_1", environmentId, label: "Box", url: "https://box.test" }],
      }),
    );
    return { boat, sandboxes: yield* BoatSandboxes.BoatSandboxes };
  }).pipe(Effect.provide(context));
});

it.effect("waits out a stop that takes minutes, then resumes the sandbox", () =>
  Effect.gen(function* () {
    const { boat, sandboxes } = yield* makeBoat;
    const wake = yield* sandboxes.wake(environmentId).pipe(Effect.forkScoped);
    yield* Queue.take(boat.reads);
    boat.outages = 2;
    yield* TestClock.adjust("8 minutes");
    expect(boat.resumes).toBe(0);

    boat.sandbox = { id: "bx_1", state: "archived" };
    yield* TestClock.adjust("10 seconds").pipe(Effect.forkScoped);
    expect(yield* Fiber.join(wake)).toMatchObject({ power: "running", serverAnswering: true });
    expect(boat.resumes).toBe(1);
  }).pipe(Effect.scoped),
);

it.effect("calls off a stop that failed while someone waited to wake the sandbox", () =>
  Effect.gen(function* () {
    const { boat, sandboxes } = yield* makeBoat;
    const wake = yield* sandboxes.wake(environmentId).pipe(Effect.forkScoped);
    yield* Queue.take(boat.reads);
    boat.sandbox = {
      id: "bx_1",
      state: "idle",
      stop: { status: "failed", endedAt: "2026-12-28T10:00:00.000Z", error: "disk full" },
    };
    yield* TestClock.adjust("10 seconds").pipe(Effect.forkScoped);
    expect((yield* Fiber.join(wake)).power).toBe("running");
    expect(boat.resumes).toBe(1);
  }).pipe(Effect.scoped),
);

it.effect("calls off a stop that had failed before anyone asked to wake the sandbox", () =>
  Effect.gen(function* () {
    const { boat, sandboxes } = yield* makeBoat;
    boat.sandbox = { id: "bx_1", state: "idle", stop: { status: "failed", error: "disk full" } };
    expect(yield* sandboxes.wake(environmentId)).toMatchObject({ power: "running", error: null });
    expect(boat.resumes).toBe(1);
  }).pipe(Effect.scoped),
);

it.effect("wakes a sandbox that still answers while boat stops it", () =>
  Effect.gen(function* () {
    const { boat, sandboxes } = yield* makeBoat;
    const awake = yield* sandboxes.ensureAwake(environmentId).pipe(Effect.forkScoped);
    yield* Queue.take(boat.reads);
    yield* Queue.take(boat.reads);
    boat.sandbox = { id: "bx_1", state: "archived" };
    yield* TestClock.adjust("10 seconds").pipe(Effect.forkScoped);
    yield* Fiber.join(awake);
    expect(boat.resumes).toBe(1);
  }).pipe(Effect.scoped),
);

it.effect.each(["provisioning", "idle"])(
  "starts the sandbox again for a wake asked for after it was stopped while %s",
  (state) =>
    Effect.gen(function* () {
      const { boat, sandboxes } = yield* makeBoat;
      boat.sandbox = { id: "bx_1", state };
      boat.booting = true;
      const first = yield* sandboxes
        .wake(environmentId)
        .pipe(Effect.flip, Effect.forkScoped({ startImmediately: true }));
      yield* Queue.take(boat.reads);
      yield* Queue.take(boat.reads);
      yield* sandboxes.stop(environmentId);
      expect((yield* Fiber.join(first)).message).toContain("stopped again");

      const second = yield* sandboxes
        .wake(environmentId)
        .pipe(Effect.forkScoped({ startImmediately: true }));
      boat.booting = false;
      boat.sandbox = { id: "bx_1", state: "archived" };
      yield* TestClock.adjust("10 seconds").pipe(Effect.forkScoped);
      expect((yield* Fiber.join(second)).power).toBe("running");
      expect(boat.resumes).toBe(1);
    }).pipe(Effect.scoped),
);
