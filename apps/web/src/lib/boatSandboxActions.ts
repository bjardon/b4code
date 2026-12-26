import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ContextMenuItem } from "@t3tools/contracts/ipc";
import { getMessages, mSource, msg } from "gt-react";

import type { MessageResolver } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { boatSandboxEnvironment, poweredSandboxesAtom } from "../state/boatSandboxes";
import { readFleetNodes } from "../state/fleetHubs";
import { toastManager } from "../components/ui/toast";

const MOVE_PREFIX = "boat-move:";
const SETUP_PREFIX = "boat-setup:";

export type BoatMoveMenuId = `${typeof MOVE_PREFIX}${string}`;
export type BoatSetupMenuId = `${typeof SETUP_PREFIX}${string}`;

interface WorkTarget {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  /** The server that copies the work: a control plane, or the source when it powers the target. */
  readonly through: EnvironmentId;
}

/** Machines that can take work from `source`. */
function workTargets(source: EnvironmentId): ReadonlyArray<WorkTarget> {
  const targets = new Map<EnvironmentId, WorkTarget>();
  const nodes = readFleetNodes();
  const from = nodes.get(source);
  for (const { hubEnvironmentId, node } of nodes.values()) {
    const { environmentId, label } = node;
    const readable =
      source === hubEnvironmentId ||
      (from?.hubEnvironmentId === hubEnvironmentId && from.node.acceptsWork);
    if (environmentId === source || !readable || !node.acceptsWork || node.status === "offline") {
      continue;
    }
    targets.set(environmentId, { environmentId, label, through: hubEnvironmentId });
  }
  for (const sandbox of appAtomRegistry.get(poweredSandboxesAtom).values()) {
    const { environmentId, label } = sandbox.status;
    if (sandbox.controllerEnvironmentId !== source || targets.has(environmentId)) continue;
    targets.set(environmentId, { environmentId, label, through: source });
  }
  return [...targets.values()];
}

const sourceOf = (source: EnvironmentId, target: WorkTarget | undefined) =>
  target === undefined || target.through === source ? {} : { sourceEnvironmentId: source };

export function boatMoveMenuItems(
  environmentId: EnvironmentId,
): ReadonlyArray<ContextMenuItem<BoatMoveMenuId>> {
  return workTargets(environmentId).map((target, index) => ({
    id: `${MOVE_PREFIX}${target.environmentId}`,
    label: mSource(msg`Move to ${{ sandbox: target.label }}`),
    icon: "git-branch",
    ...(index === 0 ? { separatorBefore: true } : {}),
  }));
}

/**
 * "Set up on <machine>" for each machine that can take work from a member and holds
 * no member of this project yet, and the member each one copies from.
 */
export function boatSetupMenu(
  members: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly projectId: ProjectId }>,
) {
  const sources = new Map<EnvironmentId, (typeof members)[number]>();
  const items: Array<ContextMenuItem<BoatSetupMenuId>> = [];
  for (const member of members) {
    for (const { environmentId: target, label } of workTargets(member.environmentId)) {
      if (sources.has(target) || members.some((other) => other.environmentId === target)) continue;
      sources.set(target, member);
      items.push({
        id: `${SETUP_PREFIX}${target}`,
        label: mSource(msg`Set up on ${{ sandbox: label }}`),
        icon: "folder-plus",
      });
    }
  }
  return {
    items,
    /** Runs a `boat-setup:` pick. Returns false for any other pick. */
    run: (action: string) => {
      const source = action.startsWith(SETUP_PREFIX)
        ? sources.get(action.slice(SETUP_PREFIX.length) as EnvironmentId)
        : undefined;
      return source !== undefined && runBoatSetupAction(action, source);
    },
  };
}

const labelOf = (environmentId: EnvironmentId) =>
  readFleetNodes().get(environmentId)?.node.label ??
  appAtomRegistry.get(poweredSandboxesAtom).get(environmentId)?.status.label ??
  environmentId;

const workTarget = (source: EnvironmentId, target: EnvironmentId) =>
  workTargets(source).find(({ environmentId }) => environmentId === target);

function failed(
  title: string,
  result: Parameters<typeof squashAtomCommandFailure>[0],
  m: MessageResolver,
) {
  toastManager.add({
    type: "error",
    title,
    description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? undefined,
  });
}

/**
 * Runs a `boat-move:` menu pick and opens the new thread. Returns false for
 * any other pick. Takes minutes: it may wake the sandbox and install there.
 */
export function runBoatMoveAction(
  action: string,
  thread: ScopedThreadRef,
  open: (ref: { environmentId: EnvironmentId; threadId: ThreadId }) => void,
): boolean {
  if (!action.startsWith(MOVE_PREFIX)) return false;
  const target = action.slice(MOVE_PREFIX.length) as EnvironmentId;
  const label = labelOf(target);
  const through = workTarget(thread.environmentId, target);
  const progress = toastManager.add({
    type: "loading",
    title: mSource(msg`Moving to ${{ sandbox: label }}…`),
    description: mSource(
      msg("Copying the branch and changes, then setting up. This can take a few minutes."),
    ),
    timeout: 0,
  });
  void runAtomCommand(appAtomRegistry, boatSandboxEnvironment.moveThread, {
    environmentId: through?.through ?? thread.environmentId,
    input: {
      threadId: thread.threadId,
      environmentId: target,
      ...sourceOf(thread.environmentId, through),
    },
  }).then(async (result) => {
    const m = await getMessages();
    toastManager.close(progress);
    if (result._tag === "Failure") {
      failed(m(msg`Could not move to ${{ sandbox: label }}`), result, m);
      return;
    }
    toastManager.add({
      type: "success",
      title: m(msg`Moved to ${{ sandbox: label }}`),
      description: m(msg("This thread's checkout is unchanged.")),
    });
    open({ environmentId: result.value.environmentId, threadId: result.value.threadId });
  });
  return true;
}

function runBoatSetupAction(
  action: string,
  project: { readonly environmentId: EnvironmentId; readonly projectId: ProjectId },
): boolean {
  if (!action.startsWith(SETUP_PREFIX)) return false;
  const target = action.slice(SETUP_PREFIX.length) as EnvironmentId;
  const label = labelOf(target);
  const through = workTarget(project.environmentId, target);
  const progress = toastManager.add({
    type: "loading",
    title: mSource(msg`Setting up on ${{ sandbox: label }}…`),
    timeout: 0,
  });
  void runAtomCommand(appAtomRegistry, boatSandboxEnvironment.setupProject, {
    environmentId: through?.through ?? project.environmentId,
    input: {
      projectId: project.projectId,
      environmentId: target,
      ...sourceOf(project.environmentId, through),
    },
  }).then(async (result) => {
    const m = await getMessages();
    toastManager.close(progress);
    if (result._tag === "Failure") {
      failed(m(msg`Could not set up on ${{ sandbox: label }}`), result, m);
      return;
    }
    const { cloned, copiedFiles, setupCommand } = result.value;
    toastManager.add({
      type: "success",
      title: cloned
        ? m(msg`Set up on ${{ sandbox: label }}`)
        : m(msg`Already on ${{ sandbox: label }}`),
      description: [
        copiedFiles.length > 0 ? m(msg`Copied ${{ files: copiedFiles.join(", ") }}.`) : null,
        setupCommand ? m(msg`Ran ${{ command: setupCommand }}.`) : null,
      ]
        .filter((line): line is string => line !== null)
        .join(" "),
    });
  });
  return true;
}
