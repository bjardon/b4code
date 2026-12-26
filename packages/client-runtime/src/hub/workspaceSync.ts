import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  HUB_WORKSPACE_VALUE_MAX_BYTES,
  type HubPutWorkspaceInput,
  type HubWorkspaceEntry,
} from "@t3tools/contracts/hub";
import { stableStringify } from "@t3tools/shared/relaySigning";
import * as Schema from "effect/Schema";

/** One preference this device shares through the control plane. */
export interface WorkspaceSlot {
  readonly key: string;
  /** Undefined while it is at its default, which is not worth telling other devices. */
  readonly read: () => unknown;
  /** Applies another device's value; null puts the default back. `read` returns it afterwards. */
  readonly write: (value: unknown) => void | Promise<void>;
}

/** What this device and the control plane last agreed on, by key. */
export const WorkspaceBase = Schema.Record(
  Schema.String,
  Schema.Struct({ json: Schema.String, revision: Schema.Number }),
);
export type WorkspaceBase = typeof WorkspaceBase.Type;

export interface WorkspaceSyncPorts {
  readonly slots: () => ReadonlyArray<WorkspaceSlot>;
  readonly loadBase: (hub: EnvironmentId) => WorkspaceBase;
  readonly saveBase: (hub: EnvironmentId, base: WorkspaceBase) => void;
  /** Resolves to the entries the control plane changed, or null when it did not take them. */
  readonly put: (
    hub: EnvironmentId,
    entries: HubPutWorkspaceInput["entries"],
  ) => Promise<ReadonlyArray<HubWorkspaceEntry> | null>;
  /** A value the control plane has no room for, once for each such value. */
  readonly tooLarge: (key: string) => void;
}

/** Fewer than one request may carry, so an initial push stays small on the wire. */
const PUT_BATCH = 50;

const jsonOf = (value: unknown) => stableStringify(value ?? null);

/**
 * Keeps this device's preferences equal to the control plane's. A device that never synced a key
 * takes the shared value. After that the last edit wins, and an edit made offline counts as made
 * when it arrives.
 */
export function createWorkspaceSync(ports: WorkspaceSyncPorts) {
  let hub: EnvironmentId | null = null;
  let remote: ReadonlyMap<string, HubWorkspaceEntry> = new Map();
  let running = false;
  let dirty = false;
  // Another window saves its own copy, and may have done so for an edit this window has not seen.
  const bases = new Map<EnvironmentId, WorkspaceBase>();
  const refused = new Map<string, string>();

  const fits = (key: string, json: string) => {
    if (new TextEncoder().encode(json).length <= HUB_WORKSPACE_VALUE_MAX_BYTES) return true;
    if (refused.get(key) !== json) ports.tooLarge(key);
    refused.set(key, json);
    return false;
  };

  const pass = async (target: EnvironmentId) => {
    const known = bases.get(target) ?? ports.loadBase(target);
    bases.set(target, known);
    const base: Record<string, WorkspaceBase[string]> = { ...known };
    const save = () => {
      bases.set(target, { ...base });
      ports.saveBase(target, base);
    };
    const before = JSON.stringify(base);
    const pushes = new Map<string, { readonly value: unknown; readonly json: string }>();
    const slots = ports.slots();
    // Something added again later starts over, or its default would look like an edit.
    const present = new Set(slots.map(({ key }) => key));
    for (const key of Object.keys(base)) if (!present.has(key)) delete base[key];
    for (const slot of slots) {
      const local = slot.read();
      const json = jsonOf(local);
      const agreed = base[slot.key];
      const shared = remote.get(slot.key);
      const edited = agreed === undefined ? local !== undefined : json !== agreed.json;
      if (shared !== undefined && (agreed === undefined || shared.revision > agreed.revision)) {
        const same = jsonOf(shared.value) === json;
        if (same || agreed === undefined || !edited) {
          if (!same) await slot.write(shared.value);
          // Read back, because this version may not accept all of the value.
          base[slot.key] = { json: jsonOf(slot.read()), revision: shared.revision };
          continue;
        }
      }
      if (edited && fits(slot.key, json)) pushes.set(slot.key, { value: local ?? null, json });
    }
    if (JSON.stringify(base) !== before) save();
    const entries = [...pushes];
    for (let start = 0; start < entries.length; start += PUT_BATCH) {
      const batch = entries.slice(start, start + PUT_BATCH);
      const saved = await ports.put(
        target,
        batch.map(([key, { value }]) => ({ key, value })),
      );
      if (saved === null) return;
      const revisions = new Map(saved.map((entry) => [entry.key, entry.revision]));
      for (const [key, { json }] of batch) {
        base[key] = { json, revision: revisions.get(key) ?? base[key]?.revision ?? 0 };
      }
      save();
    }
  };

  const run = async () => {
    if (running) {
      dirty = true;
      return;
    }
    running = true;
    try {
      do {
        dirty = false;
        if (hub !== null) await pass(hub);
      } while (dirty);
    } finally {
      running = false;
    }
  };

  return {
    /** Call with what the control plane holds, or null while it cannot be reached. */
    remoteChanged: (
      next: {
        readonly environmentId: EnvironmentId;
        readonly workspace: ReadonlyMap<string, HubWorkspaceEntry>;
      } | null,
    ) => {
      hub = next?.environmentId ?? null;
      remote = next?.workspace ?? new Map();
      return run();
    },
    localChanged: run,
  };
}
