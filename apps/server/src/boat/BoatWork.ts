import { type EnvironmentId, ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  BoatSandboxError,
  type BoatSandboxMoveThreadInput,
  type BoatSandboxMoveThreadResult,
  type BoatSandboxSetupProjectInput,
  type BoatSandboxSetupProjectResult,
} from "@t3tools/contracts/boatSandbox";
import type { HubNodeResponse } from "@t3tools/contracts/hub";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  OrchestratorMcpCapabilitiesInput,
  OrchestratorMcpCapabilitiesResult,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import {
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";

import * as HubAttachment from "../hub/HubAttachment.ts";
import * as HubMachines from "../hub/HubMachines.ts";
import { type MachineHost, shellQuote } from "../hub/HubMachines.ts";
import * as HubNodes from "../hub/HubNodes.ts";
import { exitMessage } from "../hub/HubWire.ts";
import { ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as BoatSandboxes from "./BoatSandboxes.ts";

/** The names upstream's Add project dialog copies by default: env files people need on a new machine. */
const COPIED_FILE = /(^|\/)(?:\.env(?:\..+)?|\.envrc|\.dev\.vars)$/;
const TRANSCRIPT_MAX_CHARS = 60_000;
const SETUP_TIMEOUT = "20 minutes";

const SourceProject = Schema.Struct({
  id: ProjectId,
  title: Schema.String,
  workspaceRoot: Schema.String,
});
type SourceProject = typeof SourceProject.Type;
const decodeSourceProject = Schema.decodeUnknownOption(Schema.toCodecJson(SourceProject));
const { fields } = OrchestrationV2ThreadShell;
const decodeSourceThread = Schema.decodeUnknownOption(
  Schema.toCodecJson(
    Schema.Struct({
      title: fields.title,
      projectId: fields.projectId,
      worktreePath: fields.worktreePath,
      modelSelection: fields.modelSelection,
      runtimeMode: fields.runtimeMode,
      interactionMode: fields.interactionMode,
      activityRunStatus: fields.activityRunStatus,
    }),
  ),
);
const decodeSourceMessages = Schema.decodeUnknownOption(
  Schema.Struct({
    messages: Schema.Array(Schema.Struct({ role: Schema.String, text: Schema.String })),
  }),
);

interface Limits {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}

/**
 * Moves work between machines this server reaches, itself included. Git and files go over SSH
 * through this server, never through `origin`; T3 records go through the environment links.
 * A server that cannot reach the target itself hands the job to the hub attached to it.
 */
export class BoatWork extends Context.Service<
  BoatWork,
  {
    readonly setupProject: (
      input: BoatSandboxSetupProjectInput,
    ) => Effect.Effect<BoatSandboxSetupProjectResult, BoatSandboxError>;
    /** `fromOwnTurn`: the thread's own agent asked, so its running turn is the one moving it. */
    readonly moveThread: (
      input: BoatSandboxMoveThreadInput,
      options?: { readonly fromOwnTurn?: boolean },
    ) => Effect.Effect<BoatSandboxMoveThreadResult, BoatSandboxError>;
    /** Where work can go from here, directly or through the attached hub. */
    readonly targets: Effect.Effect<
      ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly label: string }>
    >;
  }
>()("t3/boat/BoatWork") {}

const fail = (message: string) => new BoatSandboxError({ message });

const CapabilitiesTool = Tool.make("orchestrator_capabilities", {
  parameters: OrchestratorMcpCapabilitiesInput,
  success: OrchestratorMcpCapabilitiesResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
});

const peerTools = [
  ProjectToolkit.tools.t3_project_list,
  ProjectToolkit.tools.t3_project_create,
  ProjectToolkit.tools.t3_thread_launch,
  CapabilitiesTool,
] as const;
const toolEncoders = new Map<
  string,
  (params: unknown) => Effect.Effect<unknown, Schema.SchemaError>
>(
  peerTools.map((tool) => [
    tool.name,
    Schema.encodeUnknownEffect(tool.parametersSchema as unknown as Schema.Encoder<unknown>),
  ]),
);
const encodeToolParams = (tool: Tool.Any, params: unknown) =>
  toolEncoders.get(tool.name)?.(params) ?? Effect.die(`BoatWork has no encoder for ${tool.name}.`);

/**
 * SSH and HTTPS remotes of one GitHub repository clone the same; synora signs in over HTTPS. A
 * token in the address stays behind: git would save it in the clone.
 */
export function cloneUrl(remote: string): string {
  const scp = /^git@github\.com:(.+?)(?:\.git)?$/.exec(remote);
  if (scp) return `https://github.com/${scp[1]}.git`;
  const ssh = /^ssh:\/\/git@github\.com\/(.+?)(?:\.git)?$/.exec(remote);
  if (ssh) return `https://github.com/${ssh[1]}.git`;
  return remote.replace(/^(https?:\/\/)[^/]*@/, "$1");
}

/**
 * The model the moved thread runs there: the same instance and model when the
 * sandbox has them, else the same instance's first model, else the first
 * provider there that can run a task.
 */
export function sandboxModelSelection(
  current: ModelSelection,
  providers: OrchestratorMcpCapabilitiesResult["providers"],
): ModelSelection | null {
  const same = providers.find((provider) => provider.providerInstanceId === current.instanceId);
  if (same !== undefined) {
    if (same.models.some((model) => model.id === current.model)) return current;
    const first = same.models[0];
    if (first !== undefined) return { instanceId: same.providerInstanceId, model: first.id };
  }
  for (const provider of providers) {
    const first = provider.models[0];
    if (provider.canRunChildTask && first !== undefined) {
      return { instanceId: provider.providerInstanceId, model: first.id };
    }
  }
  return null;
}

function repositoryName(remote: string): string {
  const last = remote.replace(/\/+$/, "").split(/[/:]/).at(-1) ?? "project";
  return last.replace(/\.git$/, "") || "project";
}

function branchSlug(branch: string): string {
  return branch.replaceAll(/[^A-Za-z0-9._-]+/g, "-").replaceAll(/^-+|-+$/g, "") || "moved";
}

/**
 * The first message of the moved thread: what happened, then the conversation,
 * newest kept when it is too long.
 */
export function movedThreadPrompt(input: {
  readonly title: string;
  readonly fromLabel: string;
  readonly branch: string;
  readonly setupNote: string | null;
  readonly messages: ReadonlyArray<{ readonly role: string; readonly text: string }>;
}): string {
  const turns = input.messages
    .filter((message) => message.role === "user" || message.role === "assistant")
    .map(
      (message) =>
        `### ${message.role === "user" ? "User" : "Assistant"}\n\n${message.text.trim()}`,
    );
  const kept: Array<string> = [];
  let size = 0;
  for (const turn of turns.toReversed()) {
    if (size + turn.length > TRANSCRIPT_MAX_CHARS && kept.length > 0) break;
    kept.unshift(
      turn.length > TRANSCRIPT_MAX_CHARS ? `${turn.slice(0, TRANSCRIPT_MAX_CHARS)}…` : turn,
    );
    size += turn.length;
  }
  const dropped = turns.length - kept.length;
  return [
    `This thread continues "${input.title}", moved here from ${input.fromLabel}.`,
    `This worktree is on \`${input.branch}\` with that checkout's uncommitted changes, still uncommitted.`,
    input.setupNote,
    "",
    `## Conversation so far${dropped > 0 ? ` (the ${dropped} earliest messages left out)` : ""}`,
    "",
    kept.join("\n\n"),
    "",
    "## Now",
    "",
    "Check `git status`, then continue the work from where the conversation stops. Don't redo finished steps.",
  ]
    .filter((line): line is string => line !== null)
    .join("\n");
}

/** Counts as work on a sandbox that stops itself when idle, see `BoatIdleKeeper`. */
const HOLD_SCRIPT = 'touch "${B4_HOME:-$HOME/.b4-code}/boat-hold"';
const HOLD_INTERVAL = "2 minutes";

const ORIGIN_SCRIPT = 'git -C "$1" remote get-url origin';

/**
 * Prefers a checkout among the project roots it is given. The origin decides: a project's own
 * identity names the upstream repository, which a private fork shares with the public one.
 * Another repository of the same name stays as it is, and the clone goes beside it.
 */
export const FIND_OR_CLONE_SCRIPT = `set -euo pipefail
url=$1 name=$2
shift 2
repository() { printf %s "$1" | sed -E 's#^[a-z+]+://##; s#^[^@/]*@##; s#^([^/:]+):([0-9]+/)?#\\1/#; s#/+$##; s#[.]git$##' | tr '[:upper:]' '[:lower:]'; }
origin() { git -C "$1" remote get-url origin 2>/dev/null || true; }
wanted=$(repository "$url")
for root in "$@"; do
  if [ -e "$root/.git" ] && [ "$(repository "$(origin "$root")")" = "$wanted" ]; then
    echo existing
    echo "$root"
    exit 0
  fi
done
dest="$HOME/projects/$name" number=1
while [ -e "$dest" ]; do
  if [ "$(repository "$(origin "$dest")")" = "$wanted" ]; then
    echo existing
    echo "$dest"
    exit 0
  fi
  number=$((number + 1))
  dest="$HOME/projects/$name-$number"
done
mkdir -p "$HOME/projects"
git clone --quiet "$url" "$dest"
echo cloned
echo "$dest"
`;

const SETUP_SCRIPT = `set -eo pipefail
export T3CODE_PROJECT_ROOT=$1 T3CODE_WORKTREE_PATH=$2 command=$3
cd "$2"
if [ -z "$command" ]; then
  if [ -f pnpm-lock.yaml ]; then command="pnpm install"
  elif [ -f bun.lock ] || [ -f bun.lockb ]; then command="bun install"
  elif [ -f yarn.lock ]; then command="yarn install"
  elif [ -f package-lock.json ]; then command="npm install"
  fi
fi
[ -n "$command" ] || exit 0
echo "B4_SETUP:$command"
eval "$command"
`;

/** Branch and worktree from refs pushed under refs/b4/move/<id>; staged changes land staged. */
export const WORKTREE_SCRIPT = `set -euo pipefail
root=$1 wt=$2 branch=$3 id=$4
cd "$root"
head=$(git rev-parse "refs/b4/move/$id/head")
wip=$(git rev-parse "refs/b4/move/$id/wip")
if git show-ref --verify --quiet "refs/heads/$branch"; then
  if git merge-base --is-ancestor "refs/heads/$branch" "$head" && ! git worktree list --porcelain | grep -qx "branch refs/heads/$branch"; then
    git branch -f "$branch" "$head"
  else
    branch="$branch-moved-$id"
    git branch "$branch" "$head"
  fi
else
  git branch "$branch" "$head"
fi
mkdir -p "$(dirname "$wt")"
git worktree add --quiet "$wt" "$branch"
cd "$wt"
git read-tree -m -u "$head" "$wip"
git read-tree "$wip^"
git update-index -q --refresh || true
git -C "$root" update-ref -d "refs/b4/move/$id/head"
git -C "$root" update-ref -d "refs/b4/move/$id/wip"
echo "$branch"
`;

/**
 * Snapshots a checkout and prints the commits that hold it, then its branch: one commit for what
 * is staged and one on top for the files as they are. A copy of the index keeps the checkout's
 * own as it was. The refs go away with `BUNDLE_SCRIPT`.
 */
export const RECORD_SCRIPT = `set -euo pipefail
cd "$1"
head=$(git rev-parse HEAD)
copy=$(mktemp -d)
trap 'rm -rf "$copy"' EXIT
index=$(git rev-parse --git-path index)
if [ -f "$index" ]; then cp "$index" "$copy/index"; else GIT_INDEX_FILE="$copy/index" git read-tree HEAD; fi
export GIT_INDEX_FILE="$copy/index"
commit() { git -c user.name=b4-code -c user.email=b4-code@localhost commit-tree "$1" -p "$2" -m "b4: moved changes"; }
# An unfinished merge has no staged tree; its files still move as they are.
staged=$(git write-tree 2>/dev/null || git rev-parse "HEAD^{tree}")
staged=$(commit "$staged" "$head")
git add -A
wip=$(commit "$(git write-tree)" "$staged")
git update-ref "refs/b4/move/$(printf %.10s "$wip")/wip" "$wip"
echo "$head"
echo "$wip"
git branch --show-current
`;

/** Commits a clone holds from its remote, so a bundle can leave them out. */
export const HAVES_SCRIPT = `set -euo pipefail
cd "$1"
git for-each-ref --format='%(objectname)' refs/remotes refs/heads | sort -u | head -500
`;

/** Writes the recorded changes to standard output as a bundle, without what the target has. */
export const BUNDLE_SCRIPT = `set -euo pipefail
cd "$1"; ref=refs/b4/move/$2/wip; shift 2
trap 'git update-ref -d "$ref"' EXIT
not=()
for commit in "$@"; do
  if git cat-file -e "$commit^{commit}" 2>/dev/null; then not+=("^$commit"); fi
done
git bundle create --quiet - "$ref" \${not[@]+"\${not[@]}"}
`;

/** Reads that bundle into the refs `WORKTREE_SCRIPT` starts from. */
export const RECEIVE_SCRIPT = `set -euo pipefail
cd "$1"; id=$2
file=$(mktemp)
trap 'rm -f "$file"' EXIT
cat > "$file"
git fetch --quiet --no-tags "$file" "refs/b4/move/$id/wip:refs/b4/move/$id/wip"
git update-ref "refs/b4/move/$id/head" "refs/b4/move/$id/wip~2"
`;

/** Ignored env files as "path base64" lines, both encoded. One over 1 MiB fails the copy. */
export const ENV_FILES_SCRIPT = `set -euo pipefail
cd "$1"
git ls-files --others --ignored --exclude-standard -z -- ':(glob)**/.env' ':(glob)**/.env.*' ':(glob)**/.envrc' ':(glob)**/.dev.vars' |
while IFS= read -r -d '' file; do
  if [ -f "$file" ] && [ ! -L "$file" ]; then
    if [ "$(wc -c < "$file")" -gt 1048576 ]; then echo "$file is over 1 MiB" >&2; exit 1; fi
    printf '%s %s\\n' "$(printf %s "$file" | base64 | tr -d '\\n')" "$(base64 < "$file" | tr -d '\\n')"
  fi
done
`;

/** Writes each file under the root unless it already exists there, and prints the written paths. */
export function writeMissingFilesScript(
  files: ReadonlyArray<{ readonly path: string; readonly base64: string }>,
): string {
  return [
    "set -euo pipefail",
    "root=$1",
    ...files.map(({ path, base64 }) => {
      const target = `"$root"/${shellQuote(path)}`;
      return `if [ ! -e ${target} ]; then mkdir -p "$(dirname ${target})"; printf %s ${shellQuote(base64)} | (umask 077 && base64 -d > ${target}); echo ${shellQuote(path)}; fi`;
    }),
    "",
  ].join("\n");
}

const make = Effect.gen(function* () {
  const sandboxes = yield* BoatSandboxes.BoatSandboxes;
  const peers = yield* PeerMcpClient.PeerMcpClient;
  const machines = yield* HubMachines.HubMachines;
  const attachment = yield* HubAttachment.HubAttachment;
  const hubNodes = yield* Effect.serviceOption(HubNodes.HubNodes);
  const projects = yield* ProjectService.ProjectService;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const environment = yield* ServerEnvironment.ServerEnvironment;

  const remote = (
    what: string,
    host: MachineHost,
    script: string,
    args: ReadonlyArray<string>,
    timeout?: "20 minutes",
  ) =>
    machines
      .script(host, what, script, args, timeout)
      .pipe(Effect.mapError((cause) => fail(cause.message)));

  const peerCall = Effect.fn("BoatWork.peerCall")(function* <T extends Tool.Any>(
    environmentId: EnvironmentId,
    tool: T,
    params: Omit<Tool.Parameters<T>, "environmentId">,
    limits: Limits,
  ) {
    const encoded = (yield* encodeToolParams(tool, params).pipe(
      Effect.mapError((cause) => fail(cause.message)),
    )) as Record<string, unknown>;
    return (yield* peers
      .call({
        environmentId,
        tool: tool.name,
        arguments: encoded,
        limits,
        success: tool.successSchema as unknown as Schema.Decoder<Tool.Success<T>>,
      })
      .pipe(
        Effect.mapError((cause: OrchestratorMcpFailure) =>
          fail(`${tool.name} there failed: ${cause.message}`),
        ),
      )) as Tool.Success<T>;
  });

  /** Keeps a sandbox up until the scope closes: copying and installing are no agent turn. */
  const hold = Effect.fn("BoatWork.hold")(function* (host: MachineHost) {
    if (Option.isNone(yield* sandboxes.sandboxFor(host.environmentId))) return;
    const touch = remote(`Holding ${host.label}`, host, HOLD_SCRIPT, []);
    yield* touch;
    yield* touch.pipe(
      Effect.ignore({ log: true }),
      Effect.delay(HOLD_INTERVAL),
      Effect.forever,
      Effect.forkScoped,
    );
  });

  /** The machine, awake and held, so the source stays up while the target starts. */
  const requireHost = Effect.fn("BoatWork.requireHost")(function* (environmentId: EnvironmentId) {
    const host = yield* machines.host(environmentId);
    if (Option.isNone(host)) {
      return yield* fail(
        `This server has no SSH target for environment ${environmentId}. Add it with \`node fork/b4.ts boat configure\` or \`hub add\`.`,
      );
    }
    yield* sandboxes.ensureAwake(environmentId);
    yield* hold(host.value);
    return host.value;
  });

  /** Asks a linked machine through the hub's connection, once it is up. */
  const ask = Effect.fn("BoatWork.ask")(function* <A>(
    environmentId: EnvironmentId,
    tag: string,
    payload: unknown,
    decode: (value: unknown) => Option.Option<A>,
  ) {
    if (Option.isNone(hubNodes)) {
      return yield* fail("Only the control plane can move work from another machine.");
    }
    const nodes = hubNodes.value;
    yield* nodes.awaitTurn(environmentId, true).pipe(
      Effect.timeoutOrElse({
        duration: "2 minutes",
        orElse: () => Effect.fail(fail("The machine the work is on did not answer.")),
      }),
    );
    const exit = yield* nodes
      .request(environmentId, tag, payload)
      .pipe(Effect.mapError((cause) => fail(cause.message)));
    if (exit._tag === "Failure") return yield* fail(exitMessage(exit));
    const decoded = decode(exit.value);
    return Option.isSome(decoded)
      ? decoded.value
      : yield* fail("The machine the work is on answered in a form this version cannot read.");
  });

  const shellOf = (environmentId: EnvironmentId) =>
    hubNodes._tag === "None"
      ? Effect.fail(fail("Only the control plane can move work from another machine."))
      : hubNodes.value.recheck(environmentId).pipe(
          // One that just woke answers before the hub has read its projects again.
          Effect.andThen(hubNodes.value.awaitTurn(environmentId, true)),
          Effect.timeoutOption("2 minutes"),
          Effect.andThen(hubNodes.value.shell(environmentId)),
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.fail(fail("The machine the work is on did not answer.")),
              onSome: Effect.succeed,
            }),
          ),
        );

  const readProject = Effect.fn("BoatWork.readProject")(function* (
    source: MachineHost,
    projectId: ProjectId,
  ) {
    if (source.ssh === undefined) {
      const project = yield* projects
        .getById(projectId)
        .pipe(Effect.mapError((cause) => fail(cause.message)));
      if (Option.isNone(project)) return yield* fail("The project was not found.");
      return project.value;
    }
    const row = (yield* shellOf(source.environmentId)).projects.find(({ id }) => id === projectId);
    if (row === undefined) return yield* fail("The project was not found.");
    const project = decodeSourceProject(row);
    if (Option.isNone(project)) return yield* fail("The project could not be read.");
    return project.value;
  });

  const readThread = Effect.fn("BoatWork.readThread")(function* (
    source: MachineHost,
    threadId: ThreadId,
  ) {
    if (source.ssh === undefined) {
      const shell = yield* threads
        .getThreadShell(threadId)
        .pipe(Effect.mapError((cause) => fail(cause.message)));
      return shell ?? (yield* fail("The thread was not found."));
    }
    const row = (yield* shellOf(source.environmentId)).threads.find(({ id }) => id === threadId);
    if (row === undefined) return yield* fail("The thread was not found.");
    const thread = decodeSourceThread(row);
    return Option.isSome(thread) ? thread.value : yield* fail("The thread could not be read.");
  });

  const readMessages = Effect.fn("BoatWork.readMessages")(function* (
    source: MachineHost,
    threadId: ThreadId,
  ) {
    if (source.ssh === undefined) {
      const { messages } = yield* threads
        .getThreadRecords(threadId, ["messages"])
        .pipe(Effect.mapError((cause) => fail(cause.message)));
      return messages;
    }
    const { messages } = yield* ask(
      source.environmentId,
      ORCHESTRATION_V2_WS_METHODS.getThreadProjection,
      { threadId, fields: ["messages"] },
      decodeSourceMessages,
    );
    return messages;
  });

  const copyEnvFiles = Effect.fn("BoatWork.copyEnvFiles")(function* (
    source: MachineHost,
    target: MachineHost,
    from: string,
    to: string,
  ) {
    const listed = yield* remote("Reading env files", source, ENV_FILES_SCRIPT, [from]);
    const files = listed.split("\n").flatMap((line) => {
      const [name, base64] = line.split(" ");
      if (name === undefined || base64 === undefined) return [];
      const path = Result.getOrUndefined(Base64.decodeString(name));
      return path !== undefined && COPIED_FILE.test(path) ? [{ path, base64 }] : [];
    });
    if (files.length === 0) return [];
    const written = yield* remote(
      `Copying env files to ${target.label}`,
      target,
      writeMissingFilesScript(files),
      [to],
    );
    return written.split("\n").filter((line) => line.length > 0);
  });

  /** The setup that ran, or null; a failure is reported, not thrown, so the work still moves. */
  const runSetup = Effect.fn("BoatWork.runSetup")(function* (
    sandbox: MachineHost,
    projectRoot: string,
    directory: string,
    command: string,
  ) {
    return yield* remote(
      `Setup on ${sandbox.label}`,
      sandbox,
      SETUP_SCRIPT,
      [projectRoot, directory, command],
      SETUP_TIMEOUT,
    ).pipe(
      Effect.map((out) => ({
        command: /^B4_SETUP:(.*)$/m.exec(out)?.[1] ?? null,
        error: null as string | null,
      })),
      Effect.catch((error) => Effect.succeed({ command: command || null, error: error.message })),
    );
  });

  const listRemoteProjects = Effect.fn("BoatWork.listRemoteProjects")(function* (
    environmentId: EnvironmentId,
    limits: Limits,
  ) {
    const found: Array<
      Tool.Success<typeof ProjectToolkit.tools.t3_project_list>["projects"][number]
    > = [];
    let cursor: number | undefined;
    do {
      const page = yield* peerCall(
        environmentId,
        ProjectToolkit.tools.t3_project_list,
        { limit: 100, ...(cursor === undefined ? {} : { cursor }) },
        limits,
      );
      found.push(...page.projects);
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    return found;
  });

  const ensureProject = Effect.fn("BoatWork.ensureProject")(function* (
    source: MachineHost,
    sandbox: MachineHost,
    local: SourceProject,
    limits: Limits,
  ) {
    const origin = (yield* remote("Reading origin", source, ORIGIN_SCRIPT, [
      local.workspaceRoot,
    ])).trim();
    const known = (yield* listRemoteProjects(sandbox.environmentId, limits)).filter(
      (project) => project.deletedAt === null,
    );
    const [state = "", workspaceRoot = ""] = (yield* remote(
      `Cloning on ${sandbox.label}`,
      sandbox,
      FIND_OR_CLONE_SCRIPT,
      [
        cloneUrl(origin),
        repositoryName(origin),
        ...known.map(({ workspaceRoot }) => workspaceRoot),
      ],
      SETUP_TIMEOUT,
    ))
      .trim()
      .split("\n");
    const existing = known.find((project) => project.workspaceRoot === workspaceRoot);
    if (existing !== undefined) return { project: existing, cloned: false };
    const created = yield* peerCall(
      sandbox.environmentId,
      ProjectToolkit.tools.t3_project_create,
      { title: local.title, workspaceRoot },
      limits,
    );
    return { project: created, cloned: state === "cloned" };
  });

  /** The source and the target, or the answer of the hub that did the job instead. */
  const endpoints = Effect.fn("BoatWork.endpoints")(function* (input: {
    readonly sourceEnvironmentId?: EnvironmentId;
    readonly environmentId: EnvironmentId;
  }) {
    const self = yield* environment.getEnvironmentId;
    const from = input.sourceEnvironmentId ?? self;
    if (from === input.environmentId) return yield* fail("The work is already on that machine.");
    if (input.environmentId === self) {
      return yield* fail("Work moves to the control plane's machines, not to itself.");
    }
    return { source: yield* requireHost(from), target: yield* requireHost(input.environmentId) };
  });

  /** Whether the hub has to do it: it reaches machines this server does not. */
  const viaHub = Effect.fn("BoatWork.viaHub")(function* (input: {
    readonly sourceEnvironmentId?: EnvironmentId;
    readonly environmentId: EnvironmentId;
  }) {
    if (input.sourceEnvironmentId !== undefined || Option.isSome(hubNodes)) return false;
    if (Option.isSome(yield* machines.host(input.environmentId))) return false;
    return yield* attachment.attached;
  });
  const unexpected = fail("The control plane answered something else than it was asked.");

  const setupBetween = Effect.fn("BoatWork.setupBetween")(function* (
    source: MachineHost,
    target: MachineHost,
    input: BoatSandboxSetupProjectInput,
  ) {
    const local = yield* readProject(source, input.projectId);
    const limits: Limits = { runtimeMode: "full-access", interactionMode: "default" };
    const { project, cloned } = yield* ensureProject(source, target, local, limits);
    const copiedFiles = yield* copyEnvFiles(
      source,
      target,
      local.workspaceRoot,
      project.workspaceRoot,
    );
    const setup = cloned
      ? yield* runSetup(target, project.workspaceRoot, project.workspaceRoot, "")
      : { command: null, error: null };
    if (setup.error !== null) return yield* fail(`The project is there, but ${setup.error}`);
    return {
      environmentId: target.environmentId,
      projectId: project.id,
      workspaceRoot: project.workspaceRoot,
      cloned,
      copiedFiles,
      setupCommand: setup.command,
    };
  });

  const setupProject: BoatWork["Service"]["setupProject"] = Effect.fn("BoatWork.setupProject")(
    function* (input) {
      if (yield* viaHub(input)) {
        const sourceEnvironmentId = yield* environment.getEnvironmentId;
        const answer = yield* attachment
          .request({ type: "setup-project", input: { ...input, sourceEnvironmentId } })
          .pipe(Effect.mapError((cause) => fail(cause.message)));
        if (answer.type === "failed") return yield* fail(answer.message);
        return answer.type === "setup-project" ? answer.result : yield* unexpected;
      }
      const { source, target } = yield* endpoints(input);
      return yield* setupBetween(source, target, input);
    },
    Effect.scoped,
  );

  const moveBetween = Effect.fn("BoatWork.moveBetween")(function* (
    source: MachineHost,
    target: MachineHost,
    input: BoatSandboxMoveThreadInput,
    fromOwnTurn: boolean,
  ) {
    const shell = yield* readThread(source, input.threadId);
    if (
      !fromOwnTurn &&
      (shell.activityRunStatus === "running" || shell.activityRunStatus === "starting")
    ) {
      return yield* fail("The thread is running. Stop or wait for its turn, then move it.");
    }
    const local = yield* readProject(source, shell.projectId);
    const limits: Limits = {
      runtimeMode: shell.runtimeMode,
      interactionMode: shell.interactionMode,
    };
    const cwd = shell.worktreePath ?? local.workspaceRoot;
    const { project } = yield* ensureProject(source, target, local, limits);
    const { providers } = yield* peerCall(target.environmentId, CapabilitiesTool, {}, limits);
    const modelSelection = sandboxModelSelection(shell.modelSelection, providers);
    if (modelSelection === null) {
      return yield* fail(`${target.label} has no provider signed in that can run the thread.`);
    }

    const [head = "", wip = "", current = ""] = (yield* remote(
      "Snapshotting changes",
      source,
      RECORD_SCRIPT,
      [cwd],
    )).split("\n");
    const branch = current || `b4/moved-${head.slice(0, 8)}`;
    const id = wip.slice(0, 10);
    const haves = (yield* remote("Reading its commits", target, HAVES_SCRIPT, [
      project.workspaceRoot,
    ]))
      .split("\n")
      .filter((line) => line.length > 0);
    yield* machines
      .pipe(
        `Copying the branch to ${target.label}`,
        { host: source, script: BUNDLE_SCRIPT, args: [cwd, id, ...haves] },
        { host: target, script: RECEIVE_SCRIPT, args: [project.workspaceRoot, id] },
      )
      .pipe(Effect.mapError((cause) => fail(cause.message)));

    const worktreeBase = target.worktreesDir.startsWith("~/")
      ? (yield* remote("Reading its home", target, 'echo "$HOME"', [])).trim() +
        target.worktreesDir.slice(1)
      : target.worktreesDir;
    const worktreePath = `${worktreeBase}/${repositoryName(project.workspaceRoot)}/${branchSlug(branch)}-${id.slice(0, 6)}`;
    const remoteBranch = (yield* remote(
      `Creating the worktree on ${target.label}`,
      target,
      WORKTREE_SCRIPT,
      [project.workspaceRoot, worktreePath, branch, id],
    )).trim();

    yield* copyEnvFiles(source, target, cwd, worktreePath);
    const setupCommand = (project.scripts ?? [])
      .filter((script) => script.runOnWorktreeCreate)
      .map((script) => script.command)
      .join(" && ");
    const setup = yield* runSetup(target, project.workspaceRoot, worktreePath, setupCommand);

    const messages = yield* readMessages(source, input.threadId);
    const launched = yield* peerCall(
      target.environmentId,
      ProjectToolkit.tools.t3_thread_launch,
      {
        projectId: project.id,
        modelSelection,
        title: shell.title,
        runtimeMode: shell.runtimeMode,
        interactionMode: shell.interactionMode,
        workspaceStrategy: { type: "existing_worktree", worktreePath, branch: remoteBranch },
        message: movedThreadPrompt({
          title: shell.title,
          fromLabel: source.label,
          branch: remoteBranch,
          setupNote:
            setup.error !== null
              ? `Setup (\`${setup.command ?? "install"}\`) failed there, so run it before building: ${setup.error}`
              : null,
          messages,
        }),
        clientRequestId: `b4-move-${id}`,
      },
      limits,
    );
    return {
      environmentId: target.environmentId,
      threadId: launched.threadId,
      projectId: project.id,
      worktreePath,
      branch: remoteBranch,
    };
  });

  const moveThread: BoatWork["Service"]["moveThread"] = Effect.fn("BoatWork.moveThread")(function* (
    input,
    options,
  ) {
    const fromOwnTurn = options?.fromOwnTurn === true;
    if (yield* viaHub(input)) {
      const sourceEnvironmentId = yield* environment.getEnvironmentId;
      const answer = yield* attachment
        .request({ type: "move-thread", input: { ...input, sourceEnvironmentId }, fromOwnTurn })
        .pipe(Effect.mapError((cause) => fail(cause.message)));
      if (answer.type === "failed") return yield* fail(answer.message);
      return answer.type === "move-thread" ? answer.result : yield* unexpected;
    }
    const { source, target } = yield* endpoints(input);
    return yield* moveBetween(source, target, input, fromOwnTurn);
  }, Effect.scoped);

  if (Option.isSome(hubNodes)) {
    const answer = <A extends HubNodeResponse>(work: Effect.Effect<A, BoatSandboxError>) =>
      work.pipe(
        Effect.catch((error) =>
          Effect.succeed<HubNodeResponse>({ type: "failed", message: error.message }),
        ),
      );
    // The machine that asks is the source, whatever it says.
    yield* hubNodes.value.handleRequests((sourceEnvironmentId, request) =>
      request.type === "move-thread"
        ? answer(
            moveThread(
              { ...request.input, sourceEnvironmentId },
              { fromOwnTurn: request.fromOwnTurn },
            ).pipe(Effect.map((result) => ({ type: "move-thread" as const, result }))),
          )
        : answer(
            setupProject({ ...request.input, sourceEnvironmentId }).pipe(
              Effect.map((result) => ({ type: "setup-project" as const, result })),
            ),
          ),
    );
  }

  const targets = Effect.gen(function* () {
    const self = yield* environment.getEnvironmentId;
    const forwarded = Option.isSome(hubNodes)
      ? (yield* hubNodes.value.nodes).filter((node) => node.acceptsWork)
      : yield* attachment.machines;
    const { sandboxes: powered } = yield* sandboxes.list.pipe(
      Effect.orElseSucceed(() => ({ sandboxes: [] })),
    );
    const all = new Map<EnvironmentId, string>(
      [...powered, ...forwarded].map(({ environmentId, label }) => [environmentId, label]),
    );
    all.delete(self);
    return [...all].map(([environmentId, label]) => ({ environmentId, label }));
  }).pipe(Effect.withSpan("BoatWork.targets"));

  return BoatWork.of({ setupProject, moveThread, targets });
});

export const layer = Layer.effect(BoatWork, make);
