import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { HubWorkspaceEntry } from "@t3tools/contracts/hub";
import { describe, expect, it } from "vite-plus/test";

import { createWorkspaceSync, type WorkspaceBase } from "./workspaceSync.ts";

const environmentId = EnvironmentId.make("control-plane");

function makeHub() {
  const entries = new Map<string, HubWorkspaceEntry>();
  let revision = 0;
  const devices = new Set<() => Promise<void>>();
  return {
    entries,
    devices,
    put: (changes: ReadonlyArray<{ readonly key: string; readonly value: unknown }>) => {
      const saved = changes.map(({ key, value }) => ({ key, value, revision: ++revision }));
      for (const entry of saved) entries.set(entry.key, entry);
      return saved;
    },
    settle: async () => {
      for (let round = 0; round < 4; round++) for (const device of devices) await device();
    },
  };
}

const makeStorage = (): { base: WorkspaceBase } => ({ base: {} });

/** Two windows of one app share `storage` but not what they show. */
function makeDevice(
  hub: ReturnType<typeof makeHub>,
  initial: Record<string, unknown>,
  storage = makeStorage(),
) {
  const values = new Map(Object.entries(initial));
  const pushed: Array<string> = [];
  const tooLarge: Array<string> = [];
  let online = true;
  let keys = ["theme", "order"];
  const sync = createWorkspaceSync({
    slots: () =>
      keys.map((key) => ({
        key,
        read: () => values.get(key),
        write: async (value) => {
          await Promise.resolve();
          if (value === null) values.delete(key);
          else values.set(key, value);
        },
      })),
    loadBase: () => storage.base,
    saveBase: (_, next) => {
      storage.base = { ...next };
    },
    tooLarge: (key) => tooLarge.push(key),
    put: async (_, entries) => {
      pushed.push(...entries.map((entry) => entry.key));
      return hub.put(entries);
    },
  });
  hub.devices.add(() =>
    sync.remoteChanged(online ? { environmentId, workspace: new Map(hub.entries) } : null),
  );
  return {
    values,
    pushed,
    tooLarge,
    setKeys: (next: Array<string>) => {
      keys = next;
    },
    setOnline: (next: boolean) => {
      online = next;
    },
    edit: (key: string, value: unknown) => {
      values.set(key, value);
      return sync.localChanged();
    },
  };
}

describe("createWorkspaceSync", () => {
  it("does not let a fresh device's defaults replace what another device chose", async () => {
    const hub = makeHub();
    const phone = makeDevice(hub, {});
    await hub.settle();
    const mac = makeDevice(hub, { theme: "ember", order: ["b", "a"] });
    await hub.settle();
    expect(phone.values.get("theme")).toBe("ember");
    expect(phone.values.get("order")).toEqual(["b", "a"]);
    expect(phone.pushed).toEqual([]);
    expect(mac.pushed).toEqual(["theme", "order"]);
  });

  it("carries later edits both ways without echoing them back", async () => {
    const hub = makeHub();
    const mac = makeDevice(hub, { theme: "ember" });
    const phone = makeDevice(hub, { theme: "iris" });
    await hub.settle();
    expect(phone.values.get("theme")).toBe("ember");
    await phone.edit("theme", "ocean");
    await hub.settle();
    expect(mac.values.get("theme")).toBe("ocean");
    expect(mac.pushed).toEqual(["theme"]);
    expect(phone.pushed).toEqual(["theme"]);
  });

  it("delivers an edit made offline and keeps other keys' newer values", async () => {
    const hub = makeHub();
    const mac = makeDevice(hub, { theme: "ember", order: ["a"] });
    const phone = makeDevice(hub, {});
    await hub.settle();
    phone.setOnline(false);
    await hub.settle();
    await phone.edit("theme", "iris");
    await mac.edit("order", ["b"]);
    phone.setOnline(true);
    await hub.settle();
    expect(mac.values.get("theme")).toBe("iris");
    expect(phone.values.get("order")).toEqual(["b"]);
  });

  it("lets two windows of one app edit in turn without undoing each other", async () => {
    const hub = makeHub();
    const storage = makeStorage();
    const first = makeDevice(hub, {}, storage);
    const second = makeDevice(hub, {}, storage);
    await hub.settle();
    await first.edit("order", ["a", "b"]);
    await second.edit("theme", "iris");
    await hub.settle();
    await second.edit("order", ["b", "a"]);
    await hub.settle();
    for (const { values } of [first, second]) {
      expect(Object.fromEntries(values)).toEqual({ order: ["b", "a"], theme: "iris" });
    }
    expect(first.pushed).toEqual(["order"]);
    expect(second.pushed).toEqual(["theme", "order"]);
  });

  it("shares the rest when one value is too large, and says which one once", async () => {
    const hub = makeHub();
    const mac = makeDevice(hub, { theme: "x".repeat(600_000), order: ["a"] });
    await hub.settle();
    expect([...hub.entries.keys()]).toEqual(["order"]);
    expect(mac.tooLarge).toEqual(["theme"]);
  });

  it("takes the shared value for something removed here and added again", async () => {
    const hub = makeHub();
    const phone = makeDevice(hub, { theme: "iris" });
    await hub.settle();
    phone.setKeys(["order"]);
    await hub.settle();
    phone.values.delete("theme");
    phone.setKeys(["theme", "order"]);
    await hub.settle();
    expect(phone.values.get("theme")).toBe("iris");
    expect(phone.pushed).toEqual(["theme"]);
  });
});
