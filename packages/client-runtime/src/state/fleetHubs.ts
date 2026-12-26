import type { EnvironmentId, MessageId } from "@t3tools/contracts/baseSchemas";
import { HUB_WS_METHODS, type HubNode, type HubQueuedAction } from "@t3tools/contracts/hub";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { FleetHubs, type FleetHubsState } from "../hub/fleetHubs.ts";
import { createEnvironmentRpcCommand, createRuntimeCommand } from "./runtime.ts";

export type { FleetHub, FleetHubsState } from "../hub/fleetHubs.ts";

const NO_HUBS: FleetHubsState = new Map();

/** A machine as the control plane this device is connected to sees it. */
export interface FleetNode {
  readonly hubEnvironmentId: EnvironmentId;
  readonly node: HubNode;
  /** What waits there for the machine, oldest first. */
  readonly queue: ReadonlyArray<HubQueuedAction>;
  readonly cancelled: ReadonlySet<MessageId>;
}

/** Reading a thread leaves one of these behind. Nobody asked for it, so nobody has to see it wait. */
const isReadMark = (action: HubQueuedAction) =>
  action.kind === "command" && action.summary === "thread.visit" && action.status !== "failed";

function fleetNodes(hubs: FleetHubsState): ReadonlyMap<EnvironmentId, FleetNode> {
  const nodes = new Map<EnvironmentId, FleetNode>();
  for (const [hubEnvironmentId, hub] of hubs) {
    if (!hub.connected) continue;
    for (const node of hub.nodes) {
      if (nodes.has(node.environmentId)) continue;
      nodes.set(node.environmentId, {
        hubEnvironmentId,
        node,
        queue: hub.queue.filter(
          (action) => action.environmentId === node.environmentId && !isReadMark(action),
        ),
        cancelled: hub.cancelled,
      });
    }
  }
  return nodes;
}

export function createFleetHubAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | FleetHubs | R, E>,
) {
  const changes = runtime.atom(
    Stream.unwrap(FleetHubs.pipe(Effect.map(({ state }) => SubscriptionRef.changes(state)))),
    { initialValue: NO_HUBS },
  );
  const hubsAtom = Atom.make((get) => AsyncResult.getOrElse(get(changes), () => NO_HUBS)).pipe(
    Atom.withLabel("fleet-hubs"),
  );
  const nodesAtom = Atom.make((get) => fleetNodes(get(hubsAtom))).pipe(
    Atom.withLabel("fleet-hubs:nodes"),
  );
  const rosterAtom = Atom.make((get) => {
    const next = [...get(hubsAtom)].flatMap(([hub, { nodes }]) => [
      hub,
      ...nodes.map(({ environmentId }) => environmentId),
    ]);
    const previous = Option.getOrNull(get.self<ReadonlyArray<EnvironmentId>>());
    return previous?.length === next.length && next.every((id, index) => id === previous[index])
      ? previous
      : next;
  }).pipe(Atom.withLabel("fleet-hubs:roster"));
  return {
    hubsAtom,
    nodesAtom,
    /** Every control plane and then the machines it lists, in its order. */
    rosterAtom,
    /** Saves a machine this device removed again. False when it could not. */
    restoreNode: createRuntimeCommand(runtime, {
      label: "fleet-hubs:restore-node",
      execute: (input: {
        readonly hubEnvironmentId: EnvironmentId;
        readonly environmentId: EnvironmentId;
      }) =>
        FleetHubs.pipe(
          Effect.flatMap((hubs) => hubs.restore(input.hubEnvironmentId, input.environmentId)),
        ),
    }),
    cancelQueued: createEnvironmentRpcCommand(runtime, {
      label: "fleet-hubs:cancel-queued",
      tag: HUB_WS_METHODS.cancelQueued,
    }),
    retryQueued: createEnvironmentRpcCommand(runtime, {
      label: "fleet-hubs:retry-queued",
      tag: HUB_WS_METHODS.retryQueued,
    }),
    putWorkspace: createEnvironmentRpcCommand(runtime, {
      label: "fleet-hubs:put-workspace",
      tag: HUB_WS_METHODS.putWorkspace,
    }),
  };
}
