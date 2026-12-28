import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { pullRequestWatchTaskId } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { shellKeepsSandboxBusy } from "./BoatIdleKeeper.ts";
import {
  makeBoatApi,
  sandboxError,
  sandboxLastActiveAt,
  sandboxPower,
  sandboxStoppedAt,
} from "./BoatApi.ts";

describe("BoatApi.stop", () => {
  it.effect("asks boat for an exact stop", () =>
    Effect.gen(function* () {
      const requests: Array<{ url: string; body: string }> = [];
      const client = HttpClient.make((request) =>
        Effect.sync(() => {
          requests.push({
            url: request.url,
            body:
              request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "",
          });
          return HttpClientResponse.fromWeb(request, new Response("{}", { status: 200 }));
        }),
      );
      const api = yield* makeBoatApi({ apiKey: "key" }).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      );
      yield* api.stop("bx_1");
      expect(requests).toEqual([
        { url: "https://boat.dev/api/v1/sandboxes/bx_1/stop", body: '{"exact":true}' },
      ]);
    }),
  );
});

describe("sandboxPower", () => {
  it.each([
    [{ state: "archived" }, "stopped"],
    [{ state: "stopped" }, "stopped"],
    [{ state: "provisioning" }, "starting"],
    [{ state: "cloning" }, "starting"],
    [{ state: "ready" }, "running"],
    [{ state: "idle" }, "running"],
    [{ state: "ready", stop: { status: "pending" } }, "stopping"],
    [{ state: "ready", stop: { status: "completed" } }, "running"],
    [{ state: "archiving" }, "stopping"],
    [{ state: "stopping" }, "stopping"],
    [{ state: "ready", stop: { status: "failing" } }, "stopping"],
    [{ state: "ready", stop: { status: "failed" } }, "running"],
    [{ state: "error" }, "failed"],
  ] as const)("%j is %s", (sandbox, power) => {
    expect(sandboxPower({ id: "bx_1", ...sandbox })).toBe(power);
  });
});

describe("sandboxError", () => {
  const failed = { status: "failed", endedAt: "2026-12-28T10:00:00.000Z", error: "disk full" };
  const before = "2026-12-28T09:00:00.000Z";
  const after = "2026-12-28T11:00:00.000Z";
  it.each([
    ["a failed stop it is still up from", { state: "idle", awakeSince: before, stop: failed }],
    [
      "a failed stop, although a later background save went through",
      { state: "idle", awakeSince: before, snapshotCompletedAt: after, stop: failed },
    ],
    ["a failed stop, with no start time to compare", { state: "idle", stop: failed }],
    [
      "a stop boat is retrying",
      { state: "ready", stop: { status: "failing", error: "disk full" } },
    ],
    ["a failed sandbox", { state: "error", error: "disk full", stop: failed }],
  ])("reports %s", (_name, sandbox) => {
    expect(sandboxError({ id: "bx_1", ...sandbox })).toBe("disk full");
  });

  it.each([
    ["it started again", { state: "idle", awakeSince: after, stop: failed }],
    ["a later stop succeeded", { state: "archived", stoppedAt: after, stop: failed }],
    ["a later stop is running", { state: "archiving", awakeSince: before, stop: failed }],
    ["it is starting", { state: "provisioning", stop: failed }],
    ["a later save succeeded", { state: "idle", snapshotCompletedAt: after, stop: failed }],
    ["it runs with an older error of its own", { state: "idle", error: "old" }],
    ["the stop was called off", { state: "idle", stop: { ...failed, status: "superseded" } }],
  ])("drops a failed stop once %s", (_name, sandbox) => {
    expect(sandboxError({ id: "bx_1", ...sandbox })).toBeNull();
  });
});

describe("shellKeepsSandboxBusy", () => {
  const watch = pullRequestWatchTaskId({ host: "github.com", repository: "a/b", number: 1 });
  const request = { id: "r", kind: "approval", createdAt: null } as never;
  it.each([
    [{ activityRunStatus: "running" }, true],
    [{ activityRunStatus: "starting" }, true],
    [{ activityRunStatus: "waiting", pendingRuntimeRequest: null }, true],
    [{ activityRunStatus: "waiting", pendingRuntimeRequest: request }, false],
    [{ activityRunStatus: null }, false],
    [{ activityRunStatus: null, pendingBackgroundTasks: [{ taskId: "build" }] }, true],
    [{ activityRunStatus: null, pendingBackgroundTasks: [{ taskId: watch }] }, false],
  ] as const)("%j keeps it up: %s", (shell, busy) => {
    expect(
      shellKeepsSandboxBusy(
        {
          pendingRuntimeRequest: null,
          pendingBackgroundTasks: [],
          ...shell,
        } as Parameters<typeof shellKeepsSandboxBusy>[0],
        true,
      ),
    ).toBe(busy);
  });
});

describe("sandbox timestamps", () => {
  it("reads stoppedAt from top-level field or completed stop metadata", () => {
    const direct = sandboxStoppedAt({
      id: "bx_1",
      state: "archived",
      stoppedAt: "2026-12-17T05:44:26.085Z",
      stop: { status: "completed", endedAt: "2026-12-17T05:40:00.000Z" },
    });
    expect(direct && DateTime.formatIso(direct)).toBe("2026-12-17T05:44:26.085Z");

    const fromStop = sandboxStoppedAt({
      id: "bx_1",
      state: "idle",
      stoppedAt: null,
      stop: { status: "completed", endedAt: "2026-12-18T02:58:25.884Z" },
    });
    expect(fromStop && DateTime.formatIso(fromStop)).toBe("2026-12-18T02:58:25.884Z");
  });

  it("derives running lastActiveAt from archiveAfter minus ttlSeconds, and leaves stopped null", () => {
    const running = sandboxLastActiveAt({
      id: "bx_1",
      state: "idle",
      archiveAfter: "2026-12-18T18:36:14.000Z",
      ttlSeconds: 1920,
    });
    expect(running && DateTime.formatIso(running)).toBe("2026-12-18T18:04:14.000Z");

    expect(
      sandboxLastActiveAt({
        id: "bx_1",
        state: "archived",
        stoppedAt: "2026-12-17T05:44:26.085Z",
        updatedAt: "2026-12-17T05:44:26.085Z",
      }),
    ).toBeNull();
  });
});
