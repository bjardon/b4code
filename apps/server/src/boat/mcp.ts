import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { BoatSandboxListResult, type BoatSandboxError } from "@t3tools/contracts/boatSandbox";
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

const SandboxEnvironmentId = EnvironmentId.annotate({
  description: "The sandbox's environment. Omit when this server powers one sandbox.",
});

const SandboxPowerTool = Tool.make("t3_sandbox_power", {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    BoatSandboxes.BoatSandboxes,
    ThreadManagement.ThreadManagementService,
  ],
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

export const BoatPowerToolkit = Toolkit.make(SandboxPowerTool);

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

/** Power belongs only where `boat.json` names sandboxes. Read once at startup. */
export const whenConfigured = <A, E, R>(power: Layer.Layer<A, E, R>) =>
  Layer.unwrap(
    readBoatConfig().pipe(
      Effect.map((config) =>
        Option.match(config, {
          onNone: () => Layer.empty,
          onSome: ({ sandboxes = [] }) => (sandboxes.length > 0 ? power : Layer.empty),
        }),
      ),
      Effect.orElseSucceed(() => Layer.empty),
    ),
  );
