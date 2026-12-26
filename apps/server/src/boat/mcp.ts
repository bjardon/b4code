import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  BoatSandboxListResult,
  BoatSandboxMoveThreadResult,
  BoatSandboxSetupProjectResult,
  type BoatSandboxError,
} from "@t3tools/contracts/boatSandbox";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { readBoatConfig } from "./BoatConfig.ts";
import * as BoatSandboxes from "./BoatSandboxes.ts";
import * as BoatWork from "./BoatWork.ts";

const SandboxEnvironmentId = EnvironmentId.annotate({
  description: "The sandbox's environment. Omit when this server powers one sandbox.",
});
const TargetEnvironmentId = EnvironmentId.annotate({
  description: "The target machine's environment. Omit when there is one; the error lists them.",
});

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    BoatSandboxes.BoatSandboxes,
    BoatWork.BoatWork,
    ThreadManagement.ThreadManagementService,
  ],
};

const SandboxPowerTool = Tool.make("t3_sandbox_power", {
  ...shared,
  description:
    "Power the boat.dev sandboxes this server runs, such as boatbox. `status` lists them. `wake` resumes one and returns once its server answers, 1-2 min. `stop` ends all work running there. Linked-environment tools aimed at a stopped sandbox wake it on their own.",
  parameters: Schema.Struct({
    action: Schema.Literals(["status", "wake", "stop"]),
    environmentId: Schema.optional(SandboxEnvironmentId),
  }),
  success: BoatSandboxListResult,
})
  .annotate(Tool.Title, "Power a boat sandbox")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const SandboxMoveThreadTool = Tool.make("t3_sandbox_move_thread", {
  ...shared,
  description:
    "Continue THIS thread on another of the user's machines, such as a boat sandbox, waking it if needed. Copies its branch and uncommitted changes there over SSH (never via origin), runs setup, and starts a thread there that carries this conversation and keeps working. This checkout is left as is. Call last in your turn, then give the user the new thread's id.",
  parameters: Schema.Struct({ environmentId: Schema.optional(TargetEnvironmentId) }),
  success: BoatSandboxMoveThreadResult,
})
  .annotate(Tool.Title, "Move this thread to another machine")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const SandboxSetupProjectTool = Tool.make("t3_sandbox_setup_project", {
  ...shared,
  description:
    "Put a project on another of the user's machines, such as a boat sandbox: clone it into ~/projects, register it there, copy its ignored env files, and install dependencies on a fresh clone. Omit `projectId` for this thread's project.",
  parameters: Schema.Struct({
    environmentId: Schema.optional(TargetEnvironmentId),
    projectId: Schema.optional(ProjectId),
  }),
  success: BoatSandboxSetupProjectResult,
})
  .annotate(Tool.Title, "Set up a project on another machine")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const BoatPowerToolkit = Toolkit.make(SandboxPowerTool);
export const BoatWorkToolkit = Toolkit.make(SandboxMoveThreadTool, SandboxSetupProjectTool);

const failed = (error: BoatSandboxError) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });

const pickMachine = Effect.fn("BoatMcp.pickMachine")(function* (
  environmentId: EnvironmentId | undefined,
  choices: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly label: string }>,
  none: string,
) {
  if (environmentId !== undefined) return environmentId;
  const [only, ...rest] = choices;
  if (only === undefined || rest.length > 0)
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        only === undefined
          ? none
          : `Pass environmentId: ${choices.map((choice) => `${choice.label} (${choice.environmentId})`).join(", ")}.`,
    });
  return only.environmentId;
});

const pickTarget = Effect.fn("BoatMcp.pickTarget")(function* (
  environmentId: EnvironmentId | undefined,
) {
  const targets = yield* (yield* BoatWork.BoatWork).targets;
  return yield* pickMachine(
    environmentId,
    targets,
    "This server powers no sandboxes, and no control plane is connected to it now.",
  );
});

const callerThread = McpInvocationContext.McpInvocationContext.pipe(
  Effect.flatMap((scope) =>
    scope.thread === undefined
      ? Effect.fail(
          new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Call this from a thread.",
          }),
        )
      : Effect.succeed(scope.thread.threadId),
  ),
);

export const BoatPowerHandlers = McpToolAccess.toLayer(BoatPowerToolkit, {
  t3_sandbox_power: McpToolAccess.writes(({ action, environmentId }) =>
    Effect.gen(function* () {
      const sandboxes = yield* BoatSandboxes.BoatSandboxes;
      if (action !== "status") {
        const powered = yield* sandboxes.list.pipe(Effect.mapError(failed));
        const target = yield* pickMachine(
          environmentId,
          powered.sandboxes,
          "This server powers no boat sandboxes.",
        );
        yield* (action === "wake" ? sandboxes.wake(target) : sandboxes.stop(target)).pipe(
          Effect.mapError(failed),
        );
      }
      return yield* sandboxes.list.pipe(Effect.mapError(failed));
    }),
  ),
});

export const BoatWorkHandlers = McpToolAccess.toLayer(BoatWorkToolkit, {
  t3_sandbox_move_thread: McpToolAccess.actsAsCaller(({ environmentId }) =>
    Effect.gen(function* () {
      const threadId = yield* callerThread;
      const target = yield* pickTarget(environmentId);
      return yield* (yield* BoatWork.BoatWork)
        .moveThread({ threadId, environmentId: target }, { fromOwnTurn: true })
        .pipe(Effect.mapError(failed));
    }),
  ),
  t3_sandbox_setup_project: McpToolAccess.writes(({ environmentId, projectId }) =>
    Effect.gen(function* () {
      const target = yield* pickTarget(environmentId);
      let resolvedProjectId = projectId;
      if (resolvedProjectId === undefined) {
        const threadId = yield* callerThread;
        const shell = yield* (yield* ThreadManagement.ThreadManagementService)
          .getThreadShell(threadId)
          .pipe(
            Effect.mapError(
              (cause) =>
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: cause.message,
                }),
            ),
          );
        if (shell === null) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Pass projectId.",
          });
        }
        resolvedProjectId = shell.projectId;
      }
      return yield* (yield* BoatWork.BoatWork)
        .setupProject({ projectId: resolvedProjectId, environmentId: target })
        .pipe(Effect.mapError(failed));
    }),
  ),
});

/**
 * Power belongs where `boat.json` names sandboxes. Moving work also belongs on a sandbox itself,
 * whose `boat.json` only says when to stop, because its control plane does the copying. Read once
 * at startup.
 */
export const whenConfigured = <A, E, R, A2, E2, R2>(tools: {
  readonly power: Layer.Layer<A, E, R>;
  readonly work: Layer.Layer<A2, E2, R2>;
}) =>
  Layer.unwrap(
    readBoatConfig().pipe(
      Effect.map((config) =>
        Option.match(config, {
          onNone: () => Layer.empty,
          onSome: ({ sandboxes = [] }) =>
            sandboxes.length > 0 ? Layer.mergeAll(tools.power, tools.work) : tools.work,
        }),
      ),
      Effect.orElseSucceed(() => Layer.empty),
    ),
  );
