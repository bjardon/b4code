import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { shellKeepsSandboxBusy } from "./BoatIdleKeeper.ts";
import { makeBoatApi, sandboxPower } from "./BoatApi.ts";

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
    [{ state: "error" }, "failed"],
  ] as const)("%j is %s", (sandbox, power) => {
    expect(sandboxPower({ id: "bx_1", ...sandbox })).toBe(power);
  });
});

describe("shellKeepsSandboxBusy", () => {
  const request = { id: "r", kind: "approval", createdAt: null } as never;
  it.each([
    [{ activityRunStatus: "running" }, true],
    [{ activityRunStatus: "starting" }, true],
    [{ activityRunStatus: "waiting", pendingRuntimeRequest: null }, true],
    [{ activityRunStatus: "waiting", pendingRuntimeRequest: request }, false],
    [{ activityRunStatus: null }, false],
    [{ activityRunStatus: null, pendingBackgroundTasks: [{}] }, true],
  ] as const)("%j keeps it up: %s", (shell, busy) => {
    expect(
      shellKeepsSandboxBusy({
        pendingRuntimeRequest: null,
        pendingBackgroundTasks: [],
        ...shell,
      } as Parameters<typeof shellKeepsSandboxBusy>[0]),
    ).toBe(busy);
  });
});
