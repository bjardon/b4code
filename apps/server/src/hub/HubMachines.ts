import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { HubError } from "@t3tools/contracts/hub";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as BoatSandboxes from "../boat/BoatSandboxes.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProcessRunner from "../processRunner.ts";
import { readHubConfig } from "./HubConfig.ts";

const SSH_OPTIONS = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=15"];
const DEFAULT_WORKTREES_DIR = "~/.b4-code/worktrees";

/** A machine this server can run shell scripts on. */
export interface MachineHost {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  /** Absent for this machine itself. */
  readonly ssh?: string;
  readonly worktreesDir: string;
}

type LongTimeout = "20 minutes";

/** Shell access to the machines work moves between, this one included. */
export class HubMachines extends Context.Service<
  HubMachines,
  {
    /** None when neither `boat.json` nor `hub.json` says how to reach it. */
    readonly host: (environmentId: EnvironmentId) => Effect.Effect<Option.Option<MachineHost>>;
    /** Runs a bash script there and returns what it printed. */
    readonly script: (
      host: MachineHost,
      what: string,
      script: string,
      args: ReadonlyArray<string>,
      timeout?: LongTimeout,
    ) => Effect.Effect<string, HubError>;
    /** Runs `producer` on one machine and `consumer` on another, reading its output. */
    readonly pipe: (
      what: string,
      producer: {
        readonly host: MachineHost;
        readonly script: string;
        readonly args: ReadonlyArray<string>;
      },
      consumer: {
        readonly host: MachineHost;
        readonly script: string;
        readonly args: ReadonlyArray<string>;
      },
    ) => Effect.Effect<string, HubError>;
  }
>()("t3/hub/HubMachines") {}

export const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/** One shell command that runs `script` on `host` with its own standard input left free. */
export const commandLine = (
  host: Pick<MachineHost, "ssh">,
  script: string,
  args: ReadonlyArray<string>,
) => {
  const command = ["bash", "-lc", script, "bash", ...args].map(shellQuote).join(" ");
  return host.ssh === undefined
    ? command
    : ["ssh", ...SSH_OPTIONS, host.ssh, command].map(shellQuote).join(" ");
};

const make = Effect.gen(function* () {
  const sandboxes = yield* BoatSandboxes.BoatSandboxes;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const runner = yield* ProcessRunner.ProcessRunner;
  const context = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | ServerConfig.ServerConfig
  >();

  const run = Effect.fn("HubMachines.run")(function* (
    what: string,
    command: string,
    args: ReadonlyArray<string>,
    options: { readonly stdin?: string; readonly timeout?: LongTimeout },
  ) {
    const output = yield* runner
      .run({
        command,
        args,
        ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
        timeout: options.timeout ?? "2 minutes",
        outputMode: "truncate",
      })
      .pipe(
        Effect.mapError((cause) => new HubError({ message: `${what} failed: ${cause.message}` })),
      );
    if (output.code === 0) {
      if (output.stdoutTruncated !== true) return output.stdout;
      return yield* new HubError({ message: `${what} failed: the answer was too long.` });
    }
    // Standard output can hold file contents or codes, so only the error stream is quoted.
    const detail = output.stderr.trim().split("\n").slice(-8).join("\n");
    return yield* new HubError({
      message: `${what} failed (exit ${output.code ?? "signal"}): ${detail}`,
    });
  });

  return HubMachines.of({
    host: Effect.fn("HubMachines.host")(function* (environmentId) {
      const self = yield* environment.getDescriptor;
      if (self.environmentId === environmentId) {
        return Option.some<MachineHost>({
          environmentId,
          label: self.label,
          worktreesDir: DEFAULT_WORKTREES_DIR,
        });
      }
      const sandbox = Option.getOrUndefined(
        yield* sandboxes.sandboxFor(environmentId).pipe(Effect.orElseSucceed(Option.none)),
      );
      if (sandbox?.ssh !== undefined) {
        return Option.some<MachineHost>({
          environmentId,
          label: sandbox.label,
          ssh: sandbox.ssh,
          worktreesDir: sandbox.worktreesDir ?? DEFAULT_WORKTREES_DIR,
        });
      }
      const config = yield* readHubConfig().pipe(Effect.provideContext(context));
      const machine = Option.getOrUndefined(config)?.machines?.find(
        (candidate) => candidate.environmentId === environmentId,
      );
      return machine === undefined
        ? Option.none<MachineHost>()
        : Option.some<MachineHost>({
            environmentId,
            label: machine.label ?? machine.ssh,
            ssh: machine.ssh,
            worktreesDir: machine.worktreesDir ?? DEFAULT_WORKTREES_DIR,
          });
    }),
    script: Effect.fn("HubMachines.script")((host, what, script, args, timeout) =>
      host.ssh === undefined
        ? run(what, "bash", ["-l", "-s", "--", ...args], {
            stdin: script,
            ...(timeout === undefined ? {} : { timeout }),
          })
        : run(
            what,
            "ssh",
            [...SSH_OPTIONS, host.ssh, `bash -l -s -- ${args.map(shellQuote).join(" ")}`],
            { stdin: script, ...(timeout === undefined ? {} : { timeout }) },
          ),
    ),
    pipe: Effect.fn("HubMachines.pipe")((what, producer, consumer) =>
      run(
        what,
        "bash",
        [
          "-c",
          `set -o pipefail; ${commandLine(producer.host, producer.script, producer.args)} | ${commandLine(consumer.host, consumer.script, consumer.args)}`,
        ],
        { timeout: "20 minutes" },
      ),
    ),
  });
});

export const layer = Layer.effect(HubMachines, make);
