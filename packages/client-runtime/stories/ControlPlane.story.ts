import { MessageId } from "@t3tools/contracts/baseSchemas";
import {
  HUB_WS_METHODS,
  type HubNode,
  type HubQueuedAction,
  HubStreamEvent,
} from "@t3tools/contracts/hub";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { connectionRouteKind, connectionRoutes, hubOfRoute } from "../src/connection/routes.ts";
import { FleetHubs } from "../src/hub/fleetHubs.ts";
import * as Story from "../testkit/story/Story.ts";

const capabilities = {
  repositoryIdentity: true,
  connectionProbe: true,
  accessTokenRenewal: true,
  sessionKeyPairing: true,
};
const control = Story.Host.define("env-control", {
  label: "Control Plane",
  httpBaseUrl: "https://control.example.test",
  dpopEnabled: true,
  capabilities: { ...capabilities, fleetHub: true },
});
const box = Story.Host.define("env-box", {
  label: "Box",
  httpBaseUrl: "https://box.example.test",
  capabilities,
});
const mac = Story.Host.define("env-mac", {
  label: "Mac",
  httpBaseUrl: "http://127.0.0.1:3780",
  dpopEnabled: true,
  capabilities,
});

type HostRef = typeof control;

const encodeEvent = Schema.encodeSync(Schema.toCodecJson(HubStreamEvent));
const node = (ref: HostRef, override: Partial<HubNode> = {}): HubNode => ({
  environmentId: ref.environmentId,
  label: ref.options.label ?? "",
  url: null,
  status: "live",
  wakeable: false,
  acceptsWork: false,
  savedAt: DateTime.makeUnsafe(0),
  linkExpiresAt: DateTime.makeUnsafe(0),
  error: null,
  ...override,
});

const queued = (messageId: string, status: HubQueuedAction["status"]): HubQueuedAction => ({
  id: `command-${messageId}`,
  environmentId: box.environmentId,
  kind: "message",
  threadId: null,
  projectId: null,
  messageId: MessageId.make(messageId),
  summary: "Hello",
  status,
  error: null,
  createdAt: DateTime.makeUnsafe(0),
});

/** The control plane lists `refs` and forwards each one's path to it. */
const forwards = (
  refs: ReadonlyArray<HostRef>,
  overrides: Readonly<Record<string, Partial<HubNode>>> = {},
  queues: ReadonlyArray<ReadonlyArray<HubQueuedAction>> = [],
) =>
  Story.do("control plane forwards to its machines", (state) => {
    const hub = state.host(control);
    const event = encodeEvent({
      type: "snapshot",
      nodes: refs.map((ref) => node(ref, overrides[ref.environmentId])),
      queue: [],
      workspace: [],
    });
    const laterQueues = queues.map((queue) => encodeEvent({ type: "queue", queue }));
    hub.setRpcHandler(HUB_WS_METHODS.subscribe, ({ socket, request }) =>
      Effect.sync(() => socket.sendChunk(request.id, [event, ...laterQueues])),
    );
    const target = (url: URL) => {
      const [, id, path] = /^\/hub\/e\/([^/]+)(\/.*)$/.exec(url.pathname) ?? [];
      const ref = refs.find((candidate) => candidate.environmentId === id);
      return ref === undefined
        ? undefined
        : { host: state.host(ref), path: `${path}${url.search}` };
    };
    hub.setHttpPatternHandler(
      "forward",
      (path) => path.startsWith("/hub/e/"),
      ({ url, method, headers, body }) =>
        Effect.promise(() => {
          const to = target(url);
          return to === undefined
            ? Promise.resolve(new Response(null, { status: 404 }))
            : to.host.handleFetch(new URL(to.path, to.host.httpBaseUrl), { method, headers, body });
        }),
    );
    const { openSocket } = hub;
    Object.assign(hub, {
      openSocket: (url: string, headers?: Readonly<Record<string, string>>) => {
        const to = target(new URL(url));
        return to === undefined
          ? openSocket(url, headers)
          : to.host.openSocket(new URL(to.path, to.host.wsBaseUrl).toString(), headers);
      },
    });
  });

const expectRoutes = (ref: HostRef, kinds: ReadonlyArray<string>) =>
  Story.do(`expect routes of ${ref.environmentId}`, (state) =>
    Effect.gen(function* () {
      const entry = (yield* SubscriptionRef.get(state.registry().entries)).get(ref.environmentId);
      const routes = entry === undefined ? [] : connectionRoutes(entry);
      expect(routes.map(connectionRouteKind)).toEqual(kinds);
      expect(
        routes.flatMap((route) => Option.toArray(Option.fromNullOr(hubOfRoute(route)))),
      ).toEqual(kinds.includes("hub") ? [control.environmentId] : []);
    }),
  );

describe("Spec: Control plane", () => {
  it.effect("pairing with the control plane is enough to reach every machine it lists", () =>
    Story.make({ name: "control-plane-roster", hosts: [control, box] })(
      forwards([box]),
      Story.Client.pair(control, { pairingCode: "code" }),
      Story.Client.awaitConnected(box, { minGeneration: 1 }),
      expectRoutes(box, ["hub"]),
      // An unpaired control plane takes along what was only reachable through it.
      Story.Client.remove(control),
      Story.settle(12),
      expectRoutes(box, []),
      // Which is not the same as the user removing the machine.
      Story.Client.pair(control, { pairingCode: "again" }),
      Story.Client.awaitConnected(box, { minGeneration: 1 }),
      Story.Client.remove(box),
      Story.do("restart", (state) => state.restart()),
      Story.Client.awaitConnected(control, { minGeneration: 1 }),
      Story.settle(12),
      expectRoutes(box, []),
      Story.do("add the box back", (state) =>
        Effect.gen(function* () {
          const hubs = Context.get(state.runtimeContext(), FleetHubs);
          expect(yield* hubs.restore(control.environmentId, box.environmentId)).toBe(true);
        }),
      ),
      Story.Client.awaitConnected(box, { minGeneration: 1 }),
      expectRoutes(box, ["hub"]),
      Story.Host.configure(control, "is no control plane anymore", (host) => {
        host.descriptor = { ...host.descriptor, capabilities };
      }),
      Story.do("restart", (state) => state.restart()),
      Story.Client.awaitConnected(control, { minGeneration: 1 }),
      Story.settle(12),
      expectRoutes(box, []),
      Story.do("expect drafts cleared only where the user removed a machine", (state) => {
        expect(state.storage.ownedDataCleared).toEqual([control.environmentId, box.environmentId]);
      }),
    ),
  );

  it.effect("saves a sleeping machine once there is a saved copy of it to show", () =>
    Story.make({ name: "control-plane-asleep", hosts: [control, box, mac] })(
      forwards([box, mac], {
        [box.environmentId]: { status: "asleep" },
        [mac.environmentId]: { status: "offline", savedAt: null },
      }),
      Story.Client.pair(control, { pairingCode: "code" }),
      Story.Client.awaitConnected(box, { minGeneration: 1 }),
      Story.settle(12),
      expectRoutes(box, ["hub"]),
      expectRoutes(mac, []),
    ),
  );

  it.effect("tells a message called off on another device from one that was sent", () =>
    Story.make({ name: "control-plane-queue", hosts: [control, box] })(
      forwards([box], {}, [
        [queued("sent", "queued"), queued("called-off", "queued")],
        [queued("sent", "delivering"), queued("called-off", "queued")],
        [queued("called-off", "queued")],
        [],
      ]),
      Story.Client.pair(control, { pairingCode: "code" }),
      Story.Client.awaitConnected(box, { minGeneration: 1 }),
      Story.settle(12),
      Story.do("expect one cancelled message", (state) =>
        Effect.gen(function* () {
          const hubs = Context.get(state.runtimeContext(), FleetHubs);
          const hub = (yield* SubscriptionRef.get(hubs.state)).get(control.environmentId);
          expect([...(hub?.cancelled ?? [])]).toEqual(["called-off"]);
        }),
      ),
    ),
  );

  it.effect("the desktop app reaches its own machine directly, also without a control plane", () =>
    Story.make({
      name: "control-plane-loopback",
      hosts: [control, mac],
      connection: { localServerOrigin: "http://127.0.0.1:3780" },
    })(
      forwards([mac]),
      Story.Client.pair(control, { pairingCode: "code" }),
      Story.Client.awaitConnected(mac, { minGeneration: 1 }),
      Story.advance("5 seconds"),
      Story.settle(24),
      expectRoutes(mac, ["loopback", "hub"]),
      // The machine's own server needs no network.
      Story.Network.setStatus("offline"),
      Story.do("restart", (state) => state.restart()),
      Story.Client.awaitPhase(control, "offline"),
      Story.Client.awaitConnected(mac, { minGeneration: 1 }),
      Story.Network.setStatus("online"),
      Story.Client.awaitConnected(control, { minGeneration: 1 }),
      Story.Client.remove(control),
      Story.settle(12),
      expectRoutes(mac, ["loopback"]),
      Story.Client.awaitConnected(mac, { minGeneration: 1 }),
    ),
  );
});
