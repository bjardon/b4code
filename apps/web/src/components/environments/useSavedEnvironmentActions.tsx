import { errorDisplayMessage, thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { hasCloudPublicConfig } from "~/cloud/publicConfig";
import { requestConfirmDialog } from "~/confirmDialog";
import { environmentCatalog } from "~/connection/catalog";
import type { EnvironmentPresentation } from "~/state/environments";
import { useAtomCommand } from "~/state/use-atom-command";
import { RemoveT3ConnectEnvironmentDialog } from "../clerk/RemoveT3ConnectEnvironmentDialog";
import { stackedThreadToast, toastManager } from "../ui/toast";

/**
 * Switch a saved environment on or off, or remove it from this device, as
 * Settings → Connections does. Render `dialog` once wherever this is used.
 */
export function useSavedEnvironmentActions() {
  const gt = useGT();
  const resolveMessage = useMessages();
  const removeEnvironment = useAtomCommand(environmentCatalog.remove, { reportFailure: false });
  const setEnvironmentEnabled = useAtomCommand(environmentCatalog.setEnabled, {
    reportFailure: false,
  });
  const [removingId, setRemovingId] = useState<EnvironmentId | null>(null);
  const [pendingT3ConnectRemoval, setPendingT3ConnectRemoval] =
    useState<EnvironmentPresentation | null>(null);

  const setEnabled = async (environmentId: EnvironmentId, enabled: boolean) => {
    const result = await setEnvironmentEnabled({ environmentId, enabled });
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: enabled ? gt`Could not switch backend on` : gt`Could not switch backend off`,
        description:
          error instanceof Error
            ? (errorDisplayMessage(error, resolveMessage) ?? error.message)
            : enabled
              ? gt`Failed to switch the backend on.`
              : gt`Failed to switch the backend off.`,
      }),
    );
  };

  const removeNow = async (environment: EnvironmentPresentation) => {
    setRemovingId(environment.environmentId);
    const result = await removeEnvironment(environment.environmentId);
    setRemovingId(null);
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: gt`Could not remove backend`,
        description:
          error instanceof Error
            ? (thrownErrorMessage(error, resolveMessage) ?? error.message)
            : gt`Failed to remove backend.`,
      }),
    );
  };

  const remove = async (environment: EnvironmentPresentation) => {
    // Removing a T3 Connect route keeps its account registration, which this dialog explains.
    if (environment.relayManaged && hasCloudPublicConfig()) {
      setPendingT3ConnectRemoval(environment);
      return;
    }
    const confirmed = await requestConfirmDialog(
      gt`Remove ${{ environment: environment.label }} from this device?
This forgets its pairing, credentials, and cached threads here. Switch it off instead to keep it saved.`,
      { variant: "destructive" },
    );
    if (confirmed === true) await removeNow(environment);
  };

  const dialog = hasCloudPublicConfig() ? (
    <RemoveT3ConnectEnvironmentDialog
      environmentLabel={pendingT3ConnectRemoval?.label ?? null}
      environmentId={pendingT3ConnectRemoval?.environmentId ?? null}
      onCancel={() => setPendingT3ConnectRemoval(null)}
      onConfirm={() => {
        if (!pendingT3ConnectRemoval) return;
        setPendingT3ConnectRemoval(null);
        void removeNow(pendingT3ConnectRemoval);
      }}
    />
  ) : null;

  return { removingId, setEnabled, remove, dialog };
}
