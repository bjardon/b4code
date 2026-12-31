import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import { ClockIcon, MoonIcon, PowerIcon, TriangleAlertIcon, WifiOffIcon } from "lucide-react";
import { getMessages, mSource, msg, useGT, useMessages } from "gt-react";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";

import {
  readPoweredSandbox,
  usePoweredSandbox,
  useSandboxWakes,
  wakeSandbox,
} from "../../state/boatSandboxes";
import { useFleetNode, useReachedThroughHub } from "../../state/fleetHubs";
import { QueuedActions } from "../environments/QueuedActions";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

/**
 * What to say about a machine the control plane answers for: what is shown is a saved copy, and
 * what is sent waits there.
 */
export function useFleetComposerBanner(
  environmentId: EnvironmentId | null,
): ComposerBannerStackItem | null {
  const gt = useGT();
  const messages = useMessages();
  const fleetNode = useFleetNode(environmentId);
  const sandbox = usePoweredSandbox(environmentId);
  const stopping = sandbox?.status.power === "stopping";
  const throughHub = useReachedThroughHub(environmentId);
  if (environmentId === null || fleetNode === null) return null;
  const { node, queue } = fleetNode;
  // On a direct connection the machine answers for itself, whatever the control plane sees.
  const status = throughHub ? node.status : "live";
  if (status === "live" && queue.length === 0) return null;
  const error = throughHub ? node.error : null;
  const label = node.label;
  const saved =
    node.savedAt === null
      ? null
      : formatRelativeTimeLabel(DateTime.formatIso(node.savedAt), messages);
  const text = {
    live: {
      icon: <ClockIcon />,
      title: gt`Waiting to send to ${{ environment: label }}`,
      description: undefined,
    },
    waking: {
      icon: <PowerIcon />,
      title: gt`Waking ${{ environment: label }}…`,
      description: stopping
        ? gt`It has to finish stopping first, which can take a few minutes. Messages you send now go out once it's up.`
        : gt`Messages you send now go out once it's up, in about a minute.`,
    },
    asleep: {
      icon: <MoonIcon />,
      title: stopping
        ? gt`${{ environment: label }} is stopping`
        : gt`${{ environment: label }} is asleep`,
      description: !sandbox?.mayWake
        ? undefined
        : saved === null
          ? gt`Send a message to wake it.`
          : gt`Saved copy from ${{ time: saved }}. Send a message to wake it.`,
    },
    offline: {
      icon: <WifiOffIcon />,
      title: gt`${{ environment: label }} is offline`,
      description:
        saved === null
          ? gt`Messages you send now go out when it's back. Files can't wait, so send those later.`
          : gt`Saved copy from ${{ time: saved }}. Messages you send now go out when it's back. Files can't wait, so send those later.`,
    },
  }[status];
  return {
    id: `fleet-node:${environmentId}`,
    variant: error === null ? "default" : "warning",
    group: "environment",
    icon: error === null ? text.icon : <TriangleAlertIcon />,
    title: text.title,
    description: error ?? text.description,
    children:
      queue.length > 0 ? (
        <div className="min-w-0 ps-7">
          <QueuedActions fleetNode={fleetNode} />
        </div>
      ) : undefined,
    actions:
      status === "asleep" && sandbox?.mayWake ? (
        <Button size="xs" variant="ghost" onClick={() => void wakeAndReport(environmentId)}>
          {gt`Wake`}
        </Button>
      ) : undefined,
  };
}

/** Replaces the offline banner for a sandbox some connected server powers: it is off, not lost. */
export function useBoatSandboxComposerBanner(
  environmentId: EnvironmentId | null,
): ComposerBannerStackItem | null {
  const gt = useGT();
  const sandbox = usePoweredSandbox(environmentId);
  const waking = useSandboxWakes((state) =>
    environmentId === null ? false : state.waking.has(environmentId),
  );
  if (environmentId === null || sandbox === null) return null;
  const label = sandbox.status.label;
  const stopping = sandbox.status.power === "stopping";
  const starting = waking || sandbox.status.power === "starting";
  return {
    id: `boat-sandbox:${environmentId}`,
    variant: "default",
    group: "environment",
    icon: <PowerIcon />,
    title: starting
      ? gt`Waking ${{ environment: label }}…`
      : stopping
        ? gt`${{ environment: label }} is stopping`
        : gt`${{ environment: label }} is switched off`,
    description: starting
      ? stopping
        ? gt`It has to finish stopping first, which can take a few minutes. Messages you send now go out once it's up.`
        : gt`Messages you send now go out once it's up, in about a minute.`
      : sandbox.mayWake
        ? gt`Send a message to wake it, or wake it now.`
        : undefined,
    actions:
      starting || !sandbox.mayWake ? undefined : (
        <Button size="xs" variant="ghost" onClick={() => void wakeAndReport(environmentId)}>
          {gt`Wake`}
        </Button>
      ),
  };
}

async function wakeAndReport(environmentId: EnvironmentId): Promise<boolean> {
  try {
    await wakeSandbox(environmentId);
    return true;
  } catch (error) {
    const m = await getMessages();
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: m(msg("The sandbox did not wake")),
        description: error instanceof Error ? error.message : String(error),
      }),
    );
    return false;
  }
}

/**
 * A send to a switched-off sandbox wakes it and sends once this client reconnects.
 * Returns false for any other environment, so the caller shows its usual offline notice.
 */
export function wakeSandboxThenSend(environmentId: EnvironmentId, send: () => void): boolean {
  const sandbox = readPoweredSandbox(environmentId);
  if (!sandbox?.mayWake) return false;
  if (useSandboxWakes.getState().waking.has(environmentId)) {
    toastManager.add(
      stackedThreadToast({
        type: "info",
        title: mSource(msg`Still waking ${{ environment: sandbox.status.label }}`),
        description: mSource(msg("Your first message sends once it's up.")),
      }),
    );
    return true;
  }
  void wakeAndReport(environmentId).then((woke) => {
    if (woke) send();
  });
  return true;
}
