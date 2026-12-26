import type { EnvironmentId, MessageId } from "@t3tools/contracts/baseSchemas";
import {
  HUB_WS_METHODS,
  type HubNode,
  type HubQueuedAction,
  type HubStreamEvent,
  type HubWorkspaceEntry,
} from "@t3tools/contracts/hub";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import type { ConnectionCatalogEntry } from "../connection/catalog.ts";
import type { PreparedConnection } from "../connection/model.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import {
  connectionRoutes,
  credentialConnectionId,
  hubOfRoute,
  type HubAccess,
} from "../connection/routes.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { isHubBaseUrl } from "../environment/endpoint.ts";
import { subscribe } from "../rpc/client.ts";

export interface FleetHub {
  /** False while this device cannot reach the control plane; the rest is then as last heard. */
  readonly connected: boolean;
  readonly nodes: ReadonlyArray<HubNode>;
  readonly queue: ReadonlyArray<HubQueuedAction>;
  readonly workspace: ReadonlyMap<string, HubWorkspaceEntry>;
  /** Messages someone called off before the control plane sent them, while this device watched. */
  readonly cancelled: ReadonlySet<MessageId>;
  /** The same for actions of any kind, by their id. */
  readonly cancelledActions: ReadonlySet<string>;
}

export type FleetHubsState = ReadonlyMap<EnvironmentId, FleetHub>;

/**
 * Follows every connected control plane and saves a route through it for each machine it
 * forwards to, so pairing with the control plane is enough to reach them all.
 */
export class FleetHubs extends Context.Service<
  FleetHubs,
  {
    readonly state: SubscriptionRef.SubscriptionRef<FleetHubsState>;
    /** Saves a machine again that was removed on this device. */
    readonly restore: (hub: EnvironmentId, environmentId: EnvironmentId) => Effect.Effect<boolean>;
  }
>()("@t3tools/client-runtime/hub/fleetHubs") {}

/** Null when other machines cannot be reached the way this connection reaches the hub. */
function hubAccessOf(prepared: PreparedConnection): HubAccess | null {
  const { environmentId, httpBaseUrl, target, httpAuthorization } = prepared;
  if (isHubBaseUrl(httpBaseUrl)) return null;
  if (target._tag === "PrimaryConnectionTarget") {
    return httpAuthorization === null ? { environmentId, httpBaseUrl, credentialId: null } : null;
  }
  if (target._tag !== "BearerConnectionTarget") return null;
  const credentialId = credentialConnectionId(target.connectionId);
  // Learned over T3 Connect, whose sign-in the control plane does not extend to other machines.
  if (credentialId.startsWith("learned:")) return null;
  return { environmentId, httpBaseUrl, credentialId };
}

function applyHubEvent(previous: FleetHub | undefined, event: HubStreamEvent): FleetHub {
  const current: FleetHub = previous ?? {
    connected: true,
    nodes: [],
    queue: [],
    workspace: new Map(),
    cancelled: new Set(),
    cancelledActions: new Set(),
  };
  const byKey = (entries: ReadonlyArray<HubWorkspaceEntry>) =>
    entries.map((entry) => [entry.key, entry] as const);
  switch (event.type) {
    case "snapshot":
      return {
        ...current,
        connected: true,
        nodes: event.nodes,
        queue: event.queue,
        workspace: new Map(byKey(event.workspace)),
      };
    case "nodes":
      return { ...current, connected: true, nodes: event.nodes };
    case "queue": {
      const kept = new Set(event.queue.map(({ id }) => id));
      // What was sent showed as `delivering` first.
      const dropped = current.queue.filter(
        ({ id, status }) => status !== "delivering" && !kept.has(id),
      );
      const messages = dropped.flatMap(({ messageId }) => (messageId === null ? [] : [messageId]));
      return {
        ...current,
        connected: true,
        queue: event.queue,
        cancelled:
          messages.length === 0
            ? current.cancelled
            : new Set<MessageId>([...current.cancelled, ...messages]),
        cancelledActions:
          dropped.length === 0
            ? current.cancelledActions
            : new Set([...current.cancelledActions, ...dropped.map(({ id }) => id)]),
      };
    }
    case "workspace":
      return {
        ...current,
        connected: true,
        workspace: new Map([...current.workspace, ...byKey(event.workspace)]),
      };
  }
}

interface ListedNode {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  /** One the control plane never reached has nothing to show yet. */
  readonly reachable: boolean;
}

const listedNode = ({ environmentId, label, savedAt, status }: HubNode): ListedNode => ({
  environmentId,
  label,
  reachable: savedAt !== null || status === "live",
});

/** Control planes some saved route goes through that this device is no longer paired with. */
function orphanedHubs(
  entries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>,
): ReadonlySet<EnvironmentId> {
  const all = [...entries.values()];
  // The page's own server registers after the saved environments load.
  const primaryKnown = all.some((entry) => entry.target._tag === "PrimaryConnectionTarget");
  return new Set(
    all.flatMap(connectionRoutes).flatMap((route) => {
      const hub = hubOfRoute(route);
      if (hub === null || entries.has(hub)) return [];
      const profile = Option.getOrNull(route.profile);
      const byCookie =
        profile?._tag === "BearerConnectionProfile" && profile.authorization === "cookie";
      return byCookie && !primaryKnown ? [] : [hub];
    }),
  );
}

const make = Effect.gen(function* () {
  const registry = yield* EnvironmentRegistry;
  const state = yield* SubscriptionRef.make<FleetHubsState>(new Map());
  const followers = yield* FiberMap.make<EnvironmentId, void, never>();
  const accesses = new Map<EnvironmentId, HubAccess>();

  const update = (
    environmentId: EnvironmentId,
    change: (hub: FleetHub | undefined) => FleetHub | undefined,
  ) =>
    SubscriptionRef.updateSome(state, (hubs) => {
      const previous = hubs.get(environmentId);
      const next = change(previous);
      if (next === previous) return Option.none();
      const changed = new Map(hubs);
      if (next === undefined) changed.delete(environmentId);
      else changed.set(environmentId, next);
      return Option.some(changed);
    });

  const saveRoutes = Effect.fn("FleetHubs.saveRoutes")(function* (
    access: HubAccess,
    nodes: ReadonlyArray<ListedNode>,
    restore?: EnvironmentId,
  ) {
    const reachable = nodes.filter(
      (node) => node.reachable && node.environmentId !== access.environmentId,
    );
    const known = nodes.filter((node) => !reachable.includes(node));
    const entries = yield* SubscriptionRef.get(registry.entries);
    const alreadyRouted = known.filter((node) => {
      const entry = entries.get(node.environmentId);
      return (
        entry !== undefined &&
        connectionRoutes(entry).some((route) => hubOfRoute(route) === access.environmentId)
      );
    });
    return yield* registry
      .reconcileHub(
        access,
        [...reachable, ...alreadyRouted],
        restore === undefined ? undefined : { restore },
      )
      .pipe(
        Effect.as(true),
        Effect.catch((error) =>
          Effect.logWarning("Could not save routes through the control plane.", { error }).pipe(
            Effect.as(false),
          ),
        ),
      );
  });
  const forgetRoutes = (environmentId: EnvironmentId) =>
    registry
      .reconcileHub({ environmentId }, [])
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not remove routes through a control plane.", { error }),
        ),
      );

  const followSession = Stream.unwrap(
    Effect.gen(function* () {
      const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
      const environmentId = supervisor.target.environmentId;
      const access = SubscriptionRef.changes(supervisor.prepared).pipe(
        Stream.map(Option.flatMap((prepared) => Option.fromNullOr(hubAccessOf(prepared)))),
      );
      const advertised = SubscriptionRef.changes(supervisor.session).pipe(
        Stream.mapEffect(
          Option.match({
            onNone: () => Effect.succeedNone,
            onSome: (session) =>
              session.initialConfig.pipe(
                Effect.map((config) => config.environment.capabilities.fleetHub === true),
                Effect.option,
              ),
          }),
        ),
        Stream.changesWith((left, right) => Option.getOrNull(left) === Option.getOrNull(right)),
      );
      const disconnected = update(environmentId, (hub) =>
        hub?.connected === true ? { ...hub, connected: false } : hub,
      );
      // The server said so itself: it answers, and it is no control plane anymore.
      const retired = update(environmentId, () => undefined).pipe(
        Effect.andThen(forgetRoutes(environmentId)),
      );
      const events = advertised.pipe(
        Stream.switchMap((isHub) =>
          Option.getOrElse(isHub, () => false)
            ? subscribe(HUB_WS_METHODS.subscribe, {}, { retryExpectedFailureAfter: "5 seconds" })
            : Stream.fromEffectDrain(Option.isNone(isHub) ? disconnected : retired),
        ),
        Stream.tap((event) => update(environmentId, (hub) => applyHubEvent(hub, event))),
      );
      const nodes = SubscriptionRef.changes(state).pipe(
        Stream.map((hubs) => hubs.get(environmentId)?.nodes),
        Stream.changes,
        Stream.map((listed) => listed?.map(listedNode)),
        // Saving routes writes to disk, and statuses change much more often than this.
        Stream.changesWith((left, right) => JSON.stringify(left) === JSON.stringify(right)),
      );
      return Stream.merge(
        Stream.drain(events),
        Stream.zipLatest(access, nodes).pipe(
          Stream.runForEach(([current, listed]) => {
            if (Option.isNone(current) || listed === undefined) return Effect.void;
            accesses.set(environmentId, current.value);
            return saveRoutes(current.value, listed);
          }),
          Stream.fromEffectDrain,
        ),
      );
    }),
  );

  yield* SubscriptionRef.changes(registry.entries).pipe(
    Stream.runForEach(
      Effect.fnUntraced(function* (entries) {
        for (const environmentId of entries.keys()) {
          yield* FiberMap.run(
            followers,
            environmentId,
            Stream.runDrain(registry.followStream(environmentId, followSession)).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Stopped following a control plane.", { environmentId, cause }),
              ),
            ),
            { onlyIfMissing: true },
          );
        }
        for (const [environmentId] of followers) {
          if (entries.has(environmentId)) continue;
          yield* FiberMap.remove(followers, environmentId);
          yield* update(environmentId, () => undefined);
        }
        for (const environmentId of orphanedHubs(entries)) {
          yield* forgetRoutes(environmentId);
        }
      }),
    ),
    Effect.forkScoped,
  );

  return FleetHubs.of({
    state,
    restore: Effect.fn("FleetHubs.restore")(function* (hub, environmentId) {
      const access = accesses.get(hub);
      const nodes = (yield* SubscriptionRef.get(state)).get(hub)?.nodes;
      if (access === undefined || nodes === undefined) return false;
      return yield* saveRoutes(access, nodes.map(listedNode), environmentId);
    }),
  });
});

export const layer = Layer.effect(FleetHubs, make);
