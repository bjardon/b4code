import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { HubError } from "@t3tools/contracts/hub";
import { expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestClock from "effect/testing/TestClock";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import { ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import * as PeerClientPairing from "../peer/PeerClientPairing.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import {
  descriptorOf,
  layerEnvironmentAuth,
  layerLinkingEnvironment,
  linkTo,
  servePeer,
} from "../peer/PeerLinks.testkit.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as Toolkit from "effect/ai/Toolkit";
import * as HubLinkKeeper from "./HubLinkKeeper.ts";
import * as HubMachines from "./HubMachines.ts";
import * as HubUpstream from "./HubUpstream.ts";

const box = descriptorOf("environment-box", "Box", {
  linkClientPairing: true,
  linkPairingForLink: true,
});
const Projects = Toolkit.make(ProjectToolkit.tools.t3_project_list);

/** A control plane linked to a box, and the ways left to pair again once the link is gone. */
const setup = Effect.fn(function* (options: { readonly extendsOnUse: boolean }) {
  const b = yield* servePeer(
    box,
    McpHttpServer.toolkitRegistration(
      Projects,
      McpToolAccess.toLayer(Projects, {
        t3_project_list: McpToolAccess.reads(() =>
          Effect.succeed({ projects: [], nextCursor: null }),
        ),
      }),
    ),
  );
  const linking = yield* Layer.build(
    layerLinkingEnvironment(descriptorOf("environment-hub", "Hub")),
  );
  const links = Context.get(linking, PeerLinks.PeerLinks);
  yield* linkTo(links, b, "full-access");

  const recoveries = yield* Ref.make<ReadonlyArray<string>>([]);
  const sessionWorks = yield* Ref.make(true);
  const code = (way: string) =>
    Ref.update(recoveries, (ways) => [...ways, way]).pipe(
      Effect.andThen(
        b.auth.issuePairingCredential({ access: "full-access", purpose: "peer-link" }),
      ),
      Effect.map((issued) => issued.credential),
      Effect.orDie,
    );
  const keeper = yield* HubLinkKeeper.make.pipe(
    Effect.provide(
      PeerClientPairing.layer.pipe(
        Layer.provide(
          layerEnvironmentAuth("t3-hub-links-").pipe(
            Layer.flatMap((context) =>
              Layer.succeed(
                EnvironmentAuth.EnvironmentAuth,
                Context.get(context, EnvironmentAuth.EnvironmentAuth),
              ),
            ),
          ),
        ),
        Layer.provide(FetchHttpClient.layer),
        Layer.provideMerge(Layer.succeedContext(linking)),
        Layer.merge(
          options.extendsOnUse
            ? Layer.empty
            : Layer.succeed(PeerMcpClient.PeerMcpClient, {
                ...Context.get(linking, PeerMcpClient.PeerMcpClient),
                call: () => Effect.succeed({} as never),
              }),
        ),
        Layer.merge(
          Layer.succeed(HubUpstream.HubUpstream, {
            token: () => Effect.succeed("token"),
            linkRefused: () => Effect.succeed(false),
            verify: () => Effect.undefined,
            route: () => Effect.succeedSome({ url: b.url, descriptor: box }),
            linkCode: () =>
              Ref.get(sessionWorks).pipe(
                Effect.flatMap((works) =>
                  works
                    ? code("session")
                    : Effect.fail(new HubError({ message: "The session ended." })),
                ),
              ),
          }),
        ),
        Layer.merge(
          Layer.succeed(HubMachines.HubMachines, {
            pipe: () => Effect.succeed(""),
            host: () =>
              Effect.succeedSome({
                environmentId: box.environmentId,
                label: "Box",
                ssh: "me@box",
                worktreesDir: "~/worktrees",
              }),
            script: () =>
              code("ssh").pipe(
                Effect.map((credential) => `welcome\n{"credential":"${credential}"}`),
              ),
          }),
        ),
      ),
    ),
  );
  const daysLeft = Effect.gen(function* () {
    const link = yield* links.get(box.environmentId).pipe(Effect.flatMap(Effect.fromOption));
    return Math.round(
      (DateTime.toEpochMillis(link.expiresAt) - (yield* Clock.currentTimeMillis)) / 86_400_000,
    );
  });
  return { b, links, keeper, recoveries, sessionWorks, daysLeft };
});

const layer = NodeHttpServer.layerTest;

it.effect.each([
  ["using it", true],
  ["a new pairing over the old link, when using it does not extend it", false],
] as const)("keeps a link from running out by %s", ([, extendsOnUse]) =>
  Effect.gen(function* () {
    const { keeper, recoveries, daysLeft } = yield* setup({ extendsOnUse });
    for (let week = 0; week < 8; week += 1) {
      yield* TestClock.adjust("8 days");
      yield* keeper.tendAll;
    }
    expect(yield* daysLeft).toBeGreaterThan(13);
    expect(yield* Ref.get(recoveries)).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("replaces a link that ran out or was ended there, over SSH if nothing else works", () =>
  Effect.gen(function* () {
    const { b, links, keeper, recoveries, sessionWorks, daysLeft } = yield* setup({
      extendsOnUse: true,
    });
    yield* TestClock.adjust("40 days");
    expect((yield* links.list).map((link) => link.status)).toEqual(["expired"]);
    yield* keeper.tendAll;
    expect(yield* daysLeft).toBe(30);
    expect((yield* links.list).map((link) => link.status)).toEqual(["reachable"]);

    yield* Ref.set(sessionWorks, false);
    yield* TestClock.adjust("2 days");
    for (const session of yield* b.linkedSessions) yield* b.auth.revokeSession(session.sessionId);
    yield* keeper.tendAll;
    expect((yield* links.list).map((link) => link.status)).toEqual(["reachable"]);
    expect(yield* Ref.get(recoveries)).toEqual(["session", "ssh"]);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);
