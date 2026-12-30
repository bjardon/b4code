import type { AgentFeedbackMode } from "@t3tools/contracts/settings";

import type { ProviderAdapterRuntimePolicy } from "./ProviderAdapter.ts";

/** Omit feedback instructions when the tool is disabled. */
export const AGENT_FEEDBACK_INSTRUCTIONS = {
  off: "",
  "on-request": "Use `t3_feedback` only when the user asks you to send T3 feedback.",
  auto: "`t3_feedback` reports are wanted and cheap. Send one, then continue, when a T3 tool or `t3` command fails or gives a wrong result, the user corrects how you use T3 Code, or a T3 capability you looked for is missing. Once per problem; also when the user asks. Only about T3 Code, never the user's code or other tools.",
} satisfies Record<AgentFeedbackMode, string>;

/** Session-invariant; harnesses with a native system-prompt append can carry it once per session. */
export const PULL_REQUEST_LINKING_INSTRUCTIONS = `<pull_request_linking>
If the user wants no PR links, or this thread open after merges: unlink_pull_request each PR you open, even via CLI (T3 links it), never link it; watch only if asked; to keep it open, t3_thread_organize unsettle before merging. Otherwise link each PR you create, take over, or push to: link_pull_request, full URL, every stack layer. If linking fails, say so. Skip PRs you only read or review and PRs named only as background. Call watch_pull_request when asked to monitor or babysit, or when your work, such as a merge, waits on checks or reviews, even after an earlier unwatch. Update and push the branch first, then watch and end your turn. Otherwise act now or hand back. Delegated children never watch, even if told to. After PR work, a child's last line is: PR <full URL>, head <SHA>, checks and reviews <state>. For PR waits, no sleep, loops, gh --watch, Monitor or ScheduleWakeup. Before handback, unwatch_pull_request any you watch. Use listed pull_request_* tools, ci_logs and ci_rerun, not forge CLIs, unless asked. pull_request_create links for you.
If available, link_issue each issue you take on or file, even via CLI; skip ones you only read.
</pull_request_linking>`;

/** Omit model and effort when the harness can change them without resending this text. */
export function buildRuntimeInstructions(runtime: {
  readonly harness: string;
  readonly agentFeedback?: AgentFeedbackMode;
  readonly model?: string | undefined;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
  /** False when the session's system prompt already carries the linking instructions. */
  readonly pullRequestLinking?: boolean;
  /** Adds the folder list of a multi-folder thread or Cloud Project context. */
  readonly runtimePolicy?:
    | Pick<ProviderAdapterRuntimePolicy, "cwd" | "workspace" | "cloudProject">
    | undefined;
}): string {
  const harness = toSingleLine(runtime.harness);
  const model = toSingleLine(runtime.model ?? "");
  const modelName = toSingleLine(runtime.modelName ?? "");
  const effort = toSingleLine(runtime.reasoningEffort ?? "");
  const modelLabel =
    modelName && modelName !== model ? `${modelName} (model slug: ${model})` : model;
  const modelInfo = model && !isUnnamedSetting(model) ? `, as ${modelLabel}` : "";
  const effortInfo = effort && !isUnnamedSetting(effort) ? ` with ${effort} reasoning effort` : "";
  const runtimeInfo = `<runtime_info>In case you're asked: you are running in T3 Code through the ${harness} harness${modelInfo}${effortInfo}. No need to mention this otherwise. You can embed images, video, and audio using Markdown image syntax with absolute file paths. Link every other file you cite or produce by its absolute path, as in [http.ts:42](/abs/path/http.ts:42), so the user can open it in T3 Code's files viewer.</runtime_info>`;
  const feedbackLine = AGENT_FEEDBACK_INSTRUCTIONS[runtime.agentFeedback ?? "off"];
  const feedback = feedbackLine ? `\n${feedbackLine}` : "";
  const workspace =
    runtime.runtimePolicy === undefined ? "" : buildWorkspaceInstructions(runtime.runtimePolicy);
  const cloudProject =
    runtime.runtimePolicy === undefined ? "" : buildCloudProjectInstructions(runtime.runtimePolicy);
  const includePrLinking =
    runtime.pullRequestLinking !== false && runtime.runtimePolicy?.cloudProject === undefined;
  const linked = includePrLinking
    ? `${runtimeInfo}\n\n${PULL_REQUEST_LINKING_INSTRUCTIONS}`
    : runtimeInfo;
  return [
    linked + feedback,
    ...(workspace === "" ? [] : [workspace]),
    ...(cloudProject === "" ? [] : [cloudProject]),
  ].join("\n\n");
}

const isUnnamedSetting = (value: string) => /^(auto|default)$/i.test(value);

function toSingleLine(value: string): string {
  return value.replaceAll(/\s+/g, " ").trim();
}

// Codex truncates context entries over 4,000 bytes, and this block is sent as its own entry.
const WORKSPACE_INSTRUCTIONS_MAX_BYTES = 3_600;
const FOLDER_NAME_MAX_LENGTH = 64;
// Control characters and Unicode line separators would let a name or path add lines.
const LINE_BREAKING = /[\p{Cc}\p{Zl}\p{Zp}]/gu;
const textEncoder = new TextEncoder();

const byteLength = (value: string) => textEncoder.encode(value).length;

/** Names come from users and disk; keep each one a short label that cannot close the block. */
function folderLabel(name: string): string {
  const label = Array.from(
    name.replaceAll(LINE_BREAKING, " ").replaceAll(/[<>`]/g, " ").replaceAll(/\s+/g, " ").trim(),
  );
  if (label.length === 0) return "folder";
  return label.length > FOLDER_NAME_MAX_LENGTH
    ? `${label.slice(0, FOLDER_NAME_MAX_LENGTH - 1).join("")}…`
    : label.join("");
}

const folderPath = (value: string) =>
  value.replaceAll(LINE_BREAKING, "?").replaceAll("<", "‹").replaceAll(">", "›");

/** Lists a multi-folder thread's folders. Empty for single-folder threads, so their text is unchanged. */
export function buildWorkspaceInstructions(
  runtimePolicy: Pick<ProviderAdapterRuntimePolicy, "cwd" | "workspace">,
): string {
  const workspace = runtimePolicy.workspace;
  if (workspace === undefined || workspace.folders.length === 0) return "";
  const head = [
    "<workspace_folders>",
    "This project spans several folders. Each Git repository has its own history and branches: run Git commands inside the repository you change, and commit each one separately.",
    ...(runtimePolicy.cwd === null
      ? []
      : [`- Your working directory: ${folderPath(runtimePolicy.cwd)}`]),
  ];
  const tail = ["</workspace_folders>"];
  const entries = workspace.folders.map(
    (folder) =>
      `- ${folderLabel(folder.name)} (${folder.isGitRepository ? "Git repository" : "folder"}): ${folderPath(folder.path)}`,
  );
  // Reserve room for the line that counts folders left out.
  let budget = WORKSPACE_INSTRUCTIONS_MAX_BYTES - byteLength([...head, ...tail].join("\n")) - 32;
  const shown: Array<string> = [];
  for (const entry of entries) {
    budget -= byteLength(entry) + 1;
    if (budget < 0) break;
    shown.push(entry);
  }
  const hidden = entries.length - shown.length;
  return [...head, ...shown, ...(hidden > 0 ? [`- Not listed: ${hidden} more`] : []), ...tail].join(
    "\n",
  );
}

const CLOUD_PROJECT_POSTURE = [
  "This thread belongs to a non-code Cloud Project backed by Atlas.",
  "Adopt a conversational, collaborative posture suited to planning, research, writing, analysis, and coordination, not software engineering.",
  "Your local working directory is only an invisible managed scratch space for the harness. Never mention local scratch folders or paths to the user, never treat it as a code repository, and never run git commands or inspect it for source files unless the user explicitly asks you to create a file or HTML preview.",
  "The Atlas MCP server (`atlas`) is attached when signed in: you can call `update_project` to refine project instructions, `upsert_pointer` / `remove_pointer` to maintain external pointers, and `get_skill` / `upsert_skill` / `remove_skill` to inspect and manage project-scoped Agent Skills mid-chat when the user asks or when durable project context changes.",
  "Use attached project skills through your native skill loader when available, or call `get_skill` on `atlas` if a listed skill is not loaded.",
].join(" ");

const CLOUD_PROJECT_SKILL_DESC_MAX_CHARS = 160;
const CLOUD_PROJECT_SKILLS_SECTION_MAX_BYTES = 2_400;

function sanitizeCloudMetadata(value: string): string {
  return value
    .replaceAll(LINE_BREAKING, " ")
    .replaceAll("<", "‹")
    .replaceAll(">", "›")
    .replaceAll(/\s+/g, " ")
    .trim();
}

function truncateChars(value: string, maxChars: number): string {
  const chars = Array.from(value);
  if (chars.length <= maxChars) return value;
  return `${chars.slice(0, maxChars - 1).join("")}…`;
}

export function buildCloudProjectInstructions(
  runtimePolicy: Pick<ProviderAdapterRuntimePolicy, "cloudProject">,
): string {
  const project = runtimePolicy.cloudProject;
  if (project === undefined) return "";
  const safeId = sanitizeCloudMetadata(project.cloudProjectId).replaceAll('"', "'");
  const safeName = sanitizeCloudMetadata(project.name).replaceAll('"', "'");
  const lines: Array<string> = [
    `<cloud_project id="${safeId}" name="${safeName}" updated_at="${project.updatedAt}">`,
    CLOUD_PROJECT_POSTURE,
  ];
  const safeDescription = sanitizeCloudMetadata(project.description);
  if (safeDescription.length > 0) {
    lines.push("", `## Description\n${safeDescription}`);
  }
  if (project.instructions.trim().length > 0) {
    lines.push("", `## Project Instructions\n${project.instructions.trim()}`);
  } else {
    lines.push("", "## Project Instructions\n(No project instructions set yet.)");
  }
  if (project.pointers.length > 0) {
    const pointerLines = project.pointers.map((pointer) => {
      const hint = sanitizeCloudMetadata(pointer.hint);
      return `- [${sanitizeCloudMetadata(pointer.tool)}] ${sanitizeCloudMetadata(pointer.label)}: ${sanitizeCloudMetadata(pointer.ref)}${hint.length > 0 ? ` (${hint})` : ""}`;
    });
    lines.push("", "## Pointers", ...pointerLines);
  }
  const skills = project.skills ?? [];
  if (skills.length > 0) {
    const allSkillLines = skills.map((skill) => {
      const description = truncateChars(
        sanitizeCloudMetadata(skill.description),
        CLOUD_PROJECT_SKILL_DESC_MAX_CHARS,
      );
      const filesNote = skill.filePaths.length > 1 ? ` [${skill.filePaths.length} files]` : "";
      return `- ${sanitizeCloudMetadata(skill.name)}${description.length > 0 ? `: ${description}` : ""}${filesNote}`;
    });
    let budget = CLOUD_PROJECT_SKILLS_SECTION_MAX_BYTES - 64;
    const shown: Array<string> = [];
    for (const entry of allSkillLines) {
      budget -= byteLength(entry) + 1;
      if (budget < 0 && shown.length > 0) break;
      shown.push(entry);
    }
    const hidden = allSkillLines.length - shown.length;
    lines.push(
      "",
      "## Project Skills",
      ...shown,
      ...(hidden > 0 ? [`- Not listed: ${hidden} more (call get_project or get_skill)`] : []),
    );
  }
  lines.push("</cloud_project>");
  return lines.join("\n");
}

/** Splits Cloud Project instructions into UTF-8 byte-capped chunks (e.g. for Codex's 4 KB context cap). */
export function buildCloudProjectInstructionChunks(
  runtimePolicy: Pick<ProviderAdapterRuntimePolicy, "cloudProject">,
  maxBytes = WORKSPACE_INSTRUCTIONS_MAX_BYTES,
): ReadonlyArray<string> {
  const full = buildCloudProjectInstructions(runtimePolicy);
  if (full === "") return [];
  if (byteLength(full) <= maxBytes) return [full];

  const chunks: Array<string> = [];
  let current = "";
  const flush = () => {
    if (current.length > 0) {
      chunks.push(current);
      current = "";
    }
  };
  for (const line of full.split("\n")) {
    const candidate = current.length === 0 ? line : `${current}\n${line}`;
    if (byteLength(candidate) <= maxBytes) {
      current = candidate;
      continue;
    }
    flush();
    if (byteLength(line) <= maxBytes) {
      current = line;
      continue;
    }
    let slice = "";
    for (const ch of line) {
      if (byteLength(slice + ch) > maxBytes) {
        if (slice.length > 0) chunks.push(slice);
        slice = ch;
      } else {
        slice += ch;
      }
    }
    if (slice.length > 0) current = slice;
  }
  flush();
  return chunks;
}
