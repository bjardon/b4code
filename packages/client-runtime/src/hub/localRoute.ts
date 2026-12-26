import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { ConnectionOnboarding } from "../connection/onboarding.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { connectionRouteKind, connectionRoutes, hubOfRoute } from "../connection/routes.ts";
import { fetchRemoteEnvironmentDescriptor } from "../environment/descriptor.ts";
import { executeConnectedEnvironmentHttpRequest } from "../state/environmentHttpAuth.ts";
import { FleetHubs } from "./fleetHubs.ts";

const REQUEST_TIMEOUT_MS = 8_000;

class LocalRouteNotReadyError extends Schema.TaggedError<LocalRouteNotReadyError>()(
  "LocalRouteNotReadyError",
  {},
) {}

/**
 * Pairs this device with the server on its own machine once a control plane lists that server,
 * so this machine's own work never depends on the control plane being up.
 */
const pairLocalServer = Effect.fn("clientRuntime.hub.pairLocalServer")(function* (origin: string) {
  const registry = yield* EnvironmentRegistry;
  const onboarding = yield* ConnectionOnboarding;
  const { environmentId } = yield* fetchRemoteEnvironmentDescriptor({
    httpBaseUrl: origin,
    timeoutMs: REQUEST_TIMEOUT_MS,
  });
  const entry = (yield* SubscriptionRef.get(registry.entries)).get(environmentId);
  if (entry === undefined) return yield* new LocalRouteNotReadyError();
  const routes = connectionRoutes(entry);
  if (routes.some((route) => connectionRouteKind(route) === "loopback")) return;
  if (!routes.some((route) => hubOfRoute(route) !== null)) return;
  const issued = yield* registry.run(
    environmentId,
    executeConnectedEnvironmentHttpRequest({
      group: "auth",
      method: "POST",
      url: (urls) => urls.pairingCredential(),
      timeoutMs: REQUEST_TIMEOUT_MS,
      request: ({ client, headers }) => client.pairingCredential({ headers, payload: {} }),
    }),
  );
  yield* onboarding.registerPairing({
    host: origin,
    pairingCode: issued.credential,
    expectedEnvironmentId: environmentId,
  });
});

/** Runs once per listing of machines, so a server that starts later is still picked up. */
export const keepLocalRoute = Effect.fn("clientRuntime.hub.keepLocalRoute")(function* (
  origin: string,
) {
  const hubs = yield* FleetHubs;
  yield* SubscriptionRef.changes(hubs.state).pipe(
    Stream.map((state) =>
      [...state.values()]
        .flatMap((hub) => hub.nodes)
        .filter((node) => node.status === "live")
        .map((node) => node.environmentId)
        .sort()
        .join(" "),
    ),
    Stream.changes,
    Stream.filter((live) => live !== ""),
    Stream.switchMap(() =>
      Stream.fromEffectDrain(
        pairLocalServer(origin).pipe(
          Effect.retry(Schedule.exponential("2 seconds").pipe(Schedule.upTo({ times: 4 }))),
          Effect.catch((error) =>
            Effect.logDebug("This machine's own server stays on its other route.", { error }),
          ),
        ),
      ),
    ),
    Stream.runDrain,
  );
});
