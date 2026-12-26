import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { isPullRequestWatchTask } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";

import * as ServerConfig from "../config.ts";
import * as HubAttachment from "../hub/HubAttachment.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { makeBoatApi } from "./BoatApi.ts";
import {
  BOAT_DEADLINE_MARGIN_MS,
  BOAT_MAX_DEADLINE_SECONDS,
  idleStopMinutes,
  readBoatConfig,
} from "./BoatConfig.ts";
import * as BoatSandboxes from "./BoatSandboxes.ts";

/**
 * Work that should keep the sandbox up. A run waiting on the user does not:
 * someone who walked away should not keep paying for the machine. Nor does a watched pull
 * request with `hubWatches`: the control plane reads it and wakes the sandbox for news.
 */
export function shellKeepsSandboxBusy(
  shell: Pick<
    OrchestrationV2ThreadShell,
    "activityRunStatus" | "pendingRuntimeRequest" | "pendingBackgroundTasks"
  >,
  hubWatches: boolean,
): boolean {
  switch (shell.activityRunStatus) {
    case "preparing":
    case "starting":
    case "running":
      return true;
    case "waiting":
      if (shell.pendingRuntimeRequest === null) return true;
      break;
    default:
      break;
  }
  return (shell.pendingBackgroundTasks ?? []).some(
    (task) => !hubWatches || !isPullRequestWatchTask(task),
  );
}

/**
 * On the sandbox's own server (`self` in `boat.json`), so it still stops when the
 * machine that woke it sleeps: stops the sandbox after the idle window, and keeps
 * boat's deadline just past it so clients show when that will be. A recent
 * `<home>/boat-hold` counts as work.
 */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const sandboxes = yield* BoatSandboxes.BoatSandboxes;
    const attachment = yield* HubAttachment.HubAttachment;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { baseDir } = yield* ServerConfig.ServerConfig;
    const holdPath = path.join(baseDir, "boat-hold");
    let lastActiveAt = yield* Clock.currentTimeMillis;
    let deadlineSetFor = 0;

    const busy = Effect.gen(function* () {
      const hubWatches = yield* attachment.attached;
      const index = yield* threads.listActiveShellIndex();
      for (const entry of index) {
        if (!entry.mayBeLive) continue;
        const shell = yield* threads.getThreadShell(entry.id);
        if (shell !== null && shellKeepsSandboxBusy(shell, hubWatches)) return true;
      }
      return false;
    });

    const heldSince = fileSystem.stat(holdPath).pipe(
      Effect.map((info) =>
        Option.getOrElse(
          Option.map(info.mtime, (date) => date.getTime()),
          () => 0,
        ),
      ),
      Effect.orElseSucceed(() => 0),
    );

    const activeAt = Effect.gen(function* () {
      return (yield* busy) ? yield* Clock.currentTimeMillis : yield* heldSince;
    });

    const tick = Effect.gen(function* () {
      const config = yield* readBoatConfig();
      if (Option.isNone(config) || config.value.self === undefined) return;
      const self = config.value.self;
      const api = yield* makeBoatApi(config.value);
      const now = yield* Clock.currentTimeMillis;
      lastActiveAt = Math.max(lastActiveAt, yield* activeAt);
      const idleMs = idleStopMinutes(self) * 60_000;
      const extendedStopAt = yield* sandboxes.extendedStopAt;
      const stopAt = Math.max(lastActiveAt + idleMs, extendedStopAt);
      if (now < stopAt) {
        const deadline = Math.min(
          stopAt + BOAT_DEADLINE_MARGIN_MS,
          now + BOAT_MAX_DEADLINE_SECONDS * 1000,
        );
        if (deadline !== deadlineSetFor) {
          const seconds = Math.ceil((deadline - now) / 1000);
          yield* api.extend(self.id, Math.min(seconds, BOAT_MAX_DEADLINE_SECONDS));
          deadlineSetFor = deadline;
        }
        return;
      }
      yield* Effect.logInfo("boat sandbox idle, stopping it", { sandboxId: self.id });
      // The hub answers for this machine once it is off, so let it save the last changes first.
      yield* attachment.flush;
      // Something may have started while it was saving.
      const latest = yield* activeAt;
      if (latest > lastActiveAt) {
        lastActiveAt = latest;
        return;
      }
      yield* api.stop(self.id);
      // The stop ends this process; if it does not, wait out another window first.
      lastActiveAt = now;
    }).pipe(
      Effect.catchCause((cause) => Effect.logWarning("boat idle check failed", cause)),
      Effect.withSpan("BoatIdleKeeper.tick"),
    );

    yield* tick.pipe(Effect.repeat(Schedule.spaced("1 minute")), Effect.forkScoped);
  }),
);
