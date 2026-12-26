import type { HubNode } from "@t3tools/contracts/hub";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react";
import { useState } from "react";

import { useEnvironments } from "../../state/environments";
import { fleetHubs } from "../../state/fleetHubs";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsRow, SettingsSection } from "../settings/settingsLayout";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";

const NO_NODES: ReadonlyArray<HubNode> = [];

/** Machines this control plane lists that this device does not show, and a way to add them back. */
export function UnsavedMachines({ hub }: { hub: EnvironmentId }) {
  const gt = useGT();
  const nodes = useAtomValue(fleetHubs.hubsAtom, (hubs) => hubs.get(hub)?.nodes ?? NO_NODES);
  const { presentationById } = useEnvironments();
  const restore = useAtomCommand(fleetHubs.restoreNode);
  const [busy, setBusy] = useState<EnvironmentId | null>(null);
  const unsaved = nodes.filter(({ environmentId }) => !presentationById.has(environmentId));
  if (unsaved.length === 0) return null;

  const addBack = async ({ environmentId, label }: HubNode) => {
    setBusy(environmentId);
    const result = await restore({ hubEnvironmentId: hub, environmentId });
    setBusy(null);
    if (result._tag === "Success" && result.value) return;
    toastManager.add({ type: "error", title: gt`Could not add ${{ environment: label }}` });
  };

  return (
    <SettingsSection title={gt`Not on this device`}>
      {unsaved.map((node) => {
        const reached = node.savedAt !== null || node.status === "live";
        return (
          <SettingsRow
            key={node.environmentId}
            title={node.label}
            description={
              node.error ??
              (reached
                ? gt`You removed it here. The control plane still reaches it.`
                : gt`The control plane has not reached it yet.`)
            }
            control={
              reached ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy !== null}
                  onClick={() => void addBack(node)}
                >
                  {gt`Add back`}
                </Button>
              ) : undefined
            }
          />
        );
      })}
    </SettingsSection>
  );
}
