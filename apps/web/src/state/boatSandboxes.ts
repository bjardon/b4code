import { useAtomValue } from "@effect/atom-react";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { BOAT_SANDBOX_WS_METHODS, type BoatSandboxStatus } from "@t3tools/contracts/boatSandbox";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { getMessages, mSource, msg } from "gt-react";
import { create } from "zustand";

import { environmentCatalog, heldConnectionEnvironmentIdsAtom } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { holdsSandboxConnection } from "./boatSandboxes.logic";
import { fleetHubs, readFleetNodes } from "./fleetHubs";
import { environmentPresentations } from "./presentation";

const list = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:boat-sandboxes:list",
  tag: BOAT_SANDBOX_WS_METHODS.list,
  staleTimeMs: 10_000,
  refreshIntervalMs: 30_000,
});

const refreshList = (environmentId: EnvironmentId) =>
  Effect.sync(() => appAtomRegistry.refresh(list({ environmentId, input: {} })));

export const boatSandboxEnvironment = {
  list,
  wake: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:boat-sandboxes:wake",
    tag: BOAT_SANDBOX_WS_METHODS.wake,
    onSuccess: ({ environmentId }) => refreshList(environmentId),
  }),
  stop: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:boat-sandboxes:stop",
    tag: BOAT_SANDBOX_WS_METHODS.stop,
    onSuccess: ({ environmentId }) => refreshList(environmentId),
  }),
};

/** A sandbox environment and the connected environment that powers it. */
export interface PoweredSandbox {
  readonly controllerEnvironmentId: EnvironmentId;
  readonly status: BoatSandboxStatus;
  readonly mayWake: boolean;
  readonly mayStop: boolean;
}

/**
 * Every sandbox some connected environment powers, keyed by the sandbox's own
 * environment. Only b4-code servers with `boat.json` answer with any.
 */
export const poweredSandboxesAtom = Atom.make((get) => {
  const sandboxes = new Map<EnvironmentId, PoweredSandbox>();
  const hubs = get(fleetHubs.hubsAtom);
  for (const [environmentId, presentation] of get(environmentPresentations.presentationsAtom)) {
    if (presentation.connection.phase !== "connected") continue;
    const result = get(list({ environmentId, input: {} }));
    for (const status of AsyncResult.getOrElse(result, () => ({ sandboxes: [] })).sandboxes) {
      const known = sandboxes.get(status.environmentId);
      // The control plane is up when the other controllers are not, and it saves before it stops.
      if (known !== undefined && hubs.has(known.controllerEnvironmentId)) continue;
      sandboxes.set(status.environmentId, {
        controllerEnvironmentId: environmentId,
        status,
        mayWake: get(boatSandboxEnvironment.wake.permissionAtom(environmentId)),
        mayStop: get(boatSandboxEnvironment.stop.permissionAtom(environmentId)),
      });
    }
  }
  return sandboxes as ReadonlyMap<EnvironmentId, PoweredSandbox>;
}).pipe(Atom.withLabel("boat-sandboxes:powered"));

export function usePoweredSandbox(environmentId: EnvironmentId | null): PoweredSandbox | null {
  const sandboxes = useAtomValue(poweredSandboxesAtom);
  return environmentId === null ? null : (sandboxes.get(environmentId) ?? null);
}

export function readPoweredSandbox(environmentId: EnvironmentId): PoweredSandbox | null {
  return appAtomRegistry.get(poweredSandboxesAtom).get(environmentId) ?? null;
}

/** Wakes in flight, by sandbox environment, so every surface shows the same "Waking…". */
export const useSandboxWakes = create<{ readonly waking: ReadonlySet<EnvironmentId> }>(() => ({
  waking: new Set(),
}));

/** Woken sandboxes whose controller still lists them as they were before. */
const awaitingWakeRefresh = new Map<EnvironmentId, () => void>();
/** Wakes in flight whose sandbox already answers its controller again. */
const answeredWakes = new Set<EnvironmentId>();
let appliedHeld = new Set<EnvironmentId>();

function clearAwaitingWakeRefresh(environmentId: EnvironmentId) {
  const unsubscribe = awaitingWakeRefresh.get(environmentId);
  if (unsubscribe === undefined) return;
  awaitingWakeRefresh.delete(environmentId);
  unsubscribe();
}

function syncHeldSandboxConnections() {
  const sandboxes = appAtomRegistry.get(poweredSandboxesAtom);
  const waking = useSandboxWakes.getState().waking;
  const nextHeld = new Set<EnvironmentId>();
  const forwarded = readFleetNodes();
  for (const [environmentId, { status }] of sandboxes) {
    const wake =
      answeredWakes.has(environmentId) || awaitingWakeRefresh.has(environmentId)
        ? "answered"
        : waking.has(environmentId)
          ? "requested"
          : "none";
    // The control plane answers for it while it is off.
    if (!forwarded.has(environmentId) && holdsSandboxConnection(status.power, wake)) {
      nextHeld.add(environmentId);
    }
  }
  let changed = false;
  for (const environmentId of nextHeld) {
    if (appliedHeld.has(environmentId)) continue;
    changed = true;
    void runAtomCommand(appAtomRegistry, environmentCatalog.setConnectionHeld, {
      environmentId,
      held: true,
    });
  }
  for (const environmentId of appliedHeld) {
    if (nextHeld.has(environmentId)) continue;
    changed = true;
    void runAtomCommand(appAtomRegistry, environmentCatalog.setConnectionHeld, {
      environmentId,
      held: false,
    });
  }
  if (changed) {
    appliedHeld = nextHeld;
    appAtomRegistry.set(heldConnectionEnvironmentIdsAtom, nextHeld);
  }
}

/**
 * Holds connections to sandboxes whose controller reports them `stopped` or
 * `stopping`, releasing them on a wake (after the stop, if one is under way) or once power is something else or unknown.
 */
export function startBoatSandboxConnectionHold(): () => void {
  const unsubscribe = appAtomRegistry.subscribe(poweredSandboxesAtom, syncHeldSandboxConnections, {
    immediate: true,
  });
  const unsubscribeFleet = appAtomRegistry.subscribe(
    fleetHubs.nodesAtom,
    syncHeldSandboxConnections,
  );
  return () => {
    unsubscribe();
    unsubscribeFleet();
    for (const environmentId of awaitingWakeRefresh.keys()) {
      clearAwaitingWakeRefresh(environmentId);
    }
  };
}

function setWaking(environmentId: EnvironmentId, waking: boolean) {
  useSandboxWakes.setState(({ waking: current }) => {
    const next = new Set(current);
    if (waking) next.add(environmentId);
    else next.delete(environmentId);
    return { waking: next };
  });
  syncHeldSandboxConnections();
}

const RECONNECT_TIMEOUT_MS = 60_000;

/** Resolves once this client holds a live connection to `environmentId`, or rejects after a minute. */
function waitForConnection(environmentId: EnvironmentId): Promise<void> {
  return new Promise((resolve, reject) => {
    let unsubscribe: (() => void) | null = null;
    let settled = false;
    const finish = (error: Error | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(retry);
      unsubscribe?.();
      if (error === null) resolve();
      else reject(error);
    };
    const check = () => {
      const phase = appAtomRegistry
        .get(environmentPresentations.presentationsAtom)
        .get(environmentId)?.connection.phase;
      if (phase === "connected") finish(null);
    };
    const kick = () =>
      void runAtomCommand(appAtomRegistry, environmentCatalog.retryNow, environmentId);
    // The supervisor may be in a long backoff from while the sandbox was down.
    const retry = setInterval(kick, 5_000);
    const timer = setTimeout(
      () =>
        finish(
          new Error(mSource(msg("The sandbox woke, but this app could not reconnect to it."))),
        ),
      RECONNECT_TIMEOUT_MS,
    );
    unsubscribe = appAtomRegistry.subscribe(environmentPresentations.presentationsAtom, check);
    kick();
    check();
  });
}

const wakesInFlight = new Map<EnvironmentId, Promise<void>>();

/**
 * Wakes a powered sandbox through its controller and waits until this client
 * reconnects to it. Concurrent callers share one wake.
 */
export function wakeSandbox(environmentId: EnvironmentId): Promise<void> {
  const existing = wakesInFlight.get(environmentId);
  if (existing) return existing;
  const sandbox = readPoweredSandbox(environmentId);
  if (sandbox === null) {
    return Promise.reject(new Error(mSource(msg("No connected server powers this sandbox."))));
  }
  const listAtom = list({ environmentId: sandbox.controllerEnvironmentId, input: {} });
  clearAwaitingWakeRefresh(environmentId);
  setWaking(environmentId, true);
  let woke = false;
  const wake = (async () => {
    const result = await runAtomCommand(appAtomRegistry, boatSandboxEnvironment.wake, {
      environmentId: sandbox.controllerEnvironmentId,
      input: { environmentId },
    });
    if (result._tag === "Failure") {
      const m = await getMessages();
      throw new Error(
        thrownErrorMessage(squashAtomCommandFailure(result), m) ??
          m(msg("The sandbox did not wake.")),
      );
    }
    woke = true;
    answeredWakes.add(environmentId);
    syncHeldSandboxConnections();
    await waitForConnection(environmentId);
  })().finally(() => {
    // Keep the hold off until the wake-triggered list refresh settles so a fast
    // reconnect does not immediately re-hold on the pre-wake "stopped" snapshot.
    if (woke && appAtomRegistry.get(listAtom).waiting) {
      const unsubscribe = appAtomRegistry.subscribe(listAtom, (result) => {
        if (result.waiting) return;
        clearAwaitingWakeRefresh(environmentId);
        syncHeldSandboxConnections();
      });
      awaitingWakeRefresh.set(environmentId, unsubscribe);
    }
    wakesInFlight.delete(environmentId);
    answeredWakes.delete(environmentId);
    setWaking(environmentId, false);
  });
  wakesInFlight.set(environmentId, wake);
  return wake;
}

/** Stops in flight, by sandbox environment, so every surface shows the same "Stopping…". */
export const useSandboxStops = create<{ readonly stopping: ReadonlySet<EnvironmentId> }>(() => ({
  stopping: new Set(),
}));

function setStopping(environmentId: EnvironmentId, stopping: boolean) {
  useSandboxStops.setState(({ stopping: current }) => {
    const next = new Set(current);
    if (stopping) next.add(environmentId);
    else next.delete(environmentId);
    return { stopping: next };
  });
}

/** Stops a powered sandbox through its controller. Resolves to the failure message, or null. */
export async function stopSandbox(environmentId: EnvironmentId): Promise<string | null> {
  const sandbox = readPoweredSandbox(environmentId);
  if (sandbox === null) {
    const m = await getMessages();
    return m(msg("No connected server powers this sandbox."));
  }
  setStopping(environmentId, true);
  const result = await runAtomCommand(appAtomRegistry, boatSandboxEnvironment.stop, {
    environmentId: sandbox.controllerEnvironmentId,
    input: { environmentId },
  }).finally(() => setStopping(environmentId, false));
  if (result._tag === "Failure") {
    const m = await getMessages();
    return (
      thrownErrorMessage(squashAtomCommandFailure(result), m) ?? m(msg("The sandbox did not stop."))
    );
  }
  return null;
}
