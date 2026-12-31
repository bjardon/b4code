import type { FleetNode } from "@t3tools/client-runtime/state/fleet-hubs";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  type AtomCommandResult,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { HubQueuedAction } from "@t3tools/contracts/hub";
import { useAtomValue } from "@effect/atom-react";
import { msg, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { useQuietThreadShellSelector } from "../../state/entities";
import { fleetHubs } from "../../state/fleetHubs";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";

const COMMAND_LABELS: Readonly<Record<string, string>> = {
  "thread.archive": msg("Archive thread"),
  "thread.settle": msg("Settle thread"),
  "thread.unsettle": msg("Un-settle thread"),
  "thread.pin": msg("Pin thread"),
  "thread.unpin": msg("Unpin thread"),
  "thread.snooze": msg("Snooze thread"),
  "thread.unsnooze": msg("Wake thread"),
  "thread.delete": msg("Delete thread"),
  "thread.mark-unread": msg("Mark unread"),
};

/** What waits on the control plane for a machine that is away, each with a way to call it off. */
export function QueuedActions({ fleetNode }: { fleetNode: FleetNode }) {
  const gt = useGT();
  return (
    <ul
      className="@container flex max-h-56 flex-col divide-y divide-border/60 overflow-y-auto"
      aria-label={gt`Waiting to send`}
    >
      {fleetNode.queue.map((action) => (
        <QueuedActionRow key={action.id} action={action} hub={fleetNode.hubEnvironmentId} />
      ))}
    </ul>
  );
}

function QueuedActionRow({
  action,
  hub,
}: {
  action: HubQueuedAction;
  hub: FleetNode["hubEnvironmentId"];
}) {
  const gt = useGT();
  const messages = useMessages();
  const canEdit = useAtomValue(fleetHubs.cancelQueued.permissionAtom(hub));
  const cancelQueued = useAtomCommand(fleetHubs.cancelQueued);
  const retryQueued = useAtomCommand(fleetHubs.retryQueued);
  const [busy, setBusy] = useState(false);
  const threadTitle = useQuietThreadShellSelector(
    action.threadId === null
      ? null
      : { environmentId: action.environmentId, threadId: action.threadId },
    (shell) => shell?.title ?? null,
  );

  const label =
    action.kind === "message"
      ? gt`Message`
      : action.kind === "launch"
        ? gt`New thread`
        : action.summary.startsWith("settings:")
          ? gt`Settings`
          : messages(COMMAND_LABELS[action.summary] ?? msg("Change"));
  const text = action.kind === "command" ? threadTitle : action.summary;

  const run = async <A, E>(pending: Promise<AtomCommandResult<A, E>>, title: string) => {
    setBusy(true);
    const result = await pending;
    setBusy(false);
    if (result._tag === "Success") return result.value;
    toastManager.add({
      type: "error",
      title,
      description: thrownErrorMessage(squashAtomCommandFailure(result), messages) ?? undefined,
    });
    return null;
  };
  const input = { environmentId: hub, input: { id: action.id } };
  const cancel = async () => {
    const result = await run(cancelQueued(input), gt`Could not cancel it`);
    if (result?.cancelled === false) {
      toastManager.add({ type: "info", title: gt`It was already on its way` });
    }
  };

  return (
    <li className="flex flex-col gap-1 py-2 text-xs first:pt-0 last:pb-0 @min-[24rem]:flex-row @min-[24rem]:items-center @min-[24rem]:gap-3">
      <div className="min-w-0 flex-1">
        <p className="line-clamp-2 wrap-anywhere">
          <span className="me-1.5 font-medium text-muted-foreground">{label}</span>
          {text}
        </p>
        {action.status === "failed" ? (
          <p className="mt-1 wrap-anywhere text-error-foreground">{action.error ?? gt`Failed`}</p>
        ) : null}
      </div>
      <div className="flex items-center justify-end gap-1">
        {action.status === "delivering" ? (
          <span className="shrink-0 text-muted-foreground">{gt`Sending…`}</span>
        ) : (
          <>
            {action.status === "failed" ? (
              <Button
                size="xs"
                variant="outline"
                disabled={!canEdit || busy}
                onClick={() => void run(retryQueued(input), gt`Could not send it again`)}
              >
                {gt`Retry`}
              </Button>
            ) : null}
            <Button
              size="xs"
              variant="ghost"
              disabled={!canEdit || busy}
              aria-label={gt`Cancel ${{ action: text ?? label }}`}
              onClick={() => void cancel()}
            >
              {gt`Cancel`}
            </Button>
          </>
        )}
      </div>
    </li>
  );
}
