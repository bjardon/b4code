import { AuthPairingCredentialResult } from "@t3tools/contracts/auth";
import { AuthSessionId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { HubError } from "@t3tools/contracts/hub";
import type { PeerLink } from "@t3tools/contracts/peerLink";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import * as PeerClientPairing from "../peer/PeerClientPairing.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as HubMachines from "./HubMachines.ts";
import * as HubUpstream from "./HubUpstream.ts";

const DAY_MS = 24 * 60 * 60_000;
/** A link lasts 30 days, and using one moves its end in steps of a day. */
const TOUCH_BELOW_MS = 29 * DAY_MS;
/** Below this, using the link evidently no longer extends it, so a new one replaces it. */
const ROTATE_BELOW_MS = 15 * DAY_MS;
const CHECK_INTERVAL = "10 minutes";
/** Labels the request on the other machine; no client asked for it. */
const HUB_SESSION_ID = AuthSessionId.make("hub");

/** Pairs over SSH, for a machine that no longer accepts anything the hub holds. */
const PAIR_SCRIPT = `set -euo pipefail
home="\${B4_HOME:-$HOME/.b4-code}"
node=$(ls -d "$home"/node/*/bin/node 2>/dev/null | tail -1)
cd "$home/src"
"\${node:-node}" apps/server/dist/bin.mjs auth pairing create --base-dir "$home" --ttl 5m --label "Control plane link" --json
`;
const decodeCredential = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({ credential: AuthPairingCredentialResult.fields.credential }),
  ),
);

/** What a link needs now, given when it ends. */
function linkCare(remainingMs: number): "none" | "touch" | "relink" {
  if (remainingMs <= 0) return "relink";
  return remainingMs < TOUCH_BELOW_MS ? "touch" : "none";
}

export const make = Effect.gen(function* () {
  const links = yield* PeerLinks.PeerLinks;
  const pairing = yield* PeerClientPairing.PeerClientPairing;
  const peers = yield* PeerMcpClient.PeerMcpClient;
  const upstream = yield* HubUpstream.HubUpstream;
  const machines = yield* HubMachines.HubMachines;

  const relink = Effect.fn("HubLinkKeeper.relink")(function* (link: PeerLink, code: string) {
    const [url, ...alternateUrls] = link.urls;
    if (url === undefined) return yield* new HubError({ message: "The link has no address." });
    yield* links
      .link({
        url,
        alternateUrls,
        pairingCode: code,
        access: link.access,
        expectedEnvironmentId: link.environmentId,
      })
      .pipe(Effect.mapError((error) => new HubError({ message: error.message })));
    yield* Effect.logInfo("The hub renewed its link", { environmentId: link.environmentId });
  });

  const codeOverLink = Effect.fn("HubLinkKeeper.codeOverLink")(function* (link: PeerLink) {
    const issued = yield* pairing
      .requestForLink(
        { environmentId: link.environmentId, access: link.access },
        { sessionId: HUB_SESSION_ID },
      )
      .pipe(Effect.mapError((error) => new HubError({ message: error.message })));
    return issued.type === "unsupported"
      ? yield* new HubError({ message: `No link code from there (${issued.reason}).` })
      : issued.credential;
  });
  const codeOverSsh = Effect.fn("HubLinkKeeper.codeOverSsh")(function* (link: PeerLink) {
    const host = yield* machines.host(link.environmentId);
    if (Option.isNone(host)) {
      return yield* new HubError({ message: "The hub has no SSH target for it." });
    }
    const output = yield* machines
      .script(host.value, "Pairing over SSH", PAIR_SCRIPT, [])
      .pipe(Effect.mapError((error) => new HubError({ message: error.message })));
    const { credential } = yield* decodeCredential(output.slice(output.indexOf("{"))).pipe(
      Effect.mapError(
        // The output holds the code, so none of it goes in the message.
        (error) =>
          new HubError({ message: `The machine's pairing output was unreadable (${error._tag}).` }),
      ),
    );
    return credential;
  });

  /** Tries what the hub still holds there, newest credential first. */
  const recover = Effect.fn("HubLinkKeeper.recover")(function* (link: PeerLink) {
    const code = yield* upstream
      .linkCode(link.environmentId)
      .pipe(Effect.catch(() => codeOverSsh(link)));
    yield* relink(link, code);
  });

  const touch = (link: PeerLink) =>
    peers
      .call({
        environmentId: link.environmentId,
        tool: "t3_project_list",
        arguments: { limit: 1 },
        limits: { runtimeMode: "approval-required", interactionMode: "default" },
        success: Schema.Unknown,
      })
      .pipe(Effect.exit);

  const readLink = (environmentId: EnvironmentId) =>
    links
      .get(environmentId)
      .pipe(Effect.mapError((error) => new HubError({ message: error.message })));

  /** Brings one machine's link up to date. Fails when the link is unusable and stays so. */
  const tend = Effect.fn("HubLinkKeeper.tend")(function* (environmentId: EnvironmentId) {
    const found = yield* readLink(environmentId);
    if (Option.isNone(found)) return;
    const now = yield* Clock.currentTimeMillis;
    const remaining = (link: PeerLink) => DateTime.toEpochMillis(link.expiresAt) - now;
    const care = linkCare(remaining(found.value));
    // A machine can also end a link long before it runs out, and says so on the next use.
    if (
      care === "none" &&
      found.value.lastError === null &&
      !(yield* upstream.linkRefused(environmentId))
    ) {
      return;
    }
    if (care === "relink") return yield* recover(found.value);
    const touched = yield* touch(found.value);
    const after = Option.getOrElse(yield* readLink(environmentId), () => found.value);
    if (touched._tag === "Success") {
      if (remaining(after) >= ROTATE_BELOW_MS) return;
      return yield* codeOverLink(after).pipe(Effect.flatMap((code) => relink(after, code)));
    }
    // Refused rather than unreachable: the machine ended the session early.
    if (after.lastError !== null && Option.isSome(yield* upstream.route(environmentId))) {
      yield* recover(after);
    }
  });

  const tendAll = links.list.pipe(
    Effect.flatMap((all) =>
      Effect.forEach(
        all,
        (link) =>
          Effect.gen(function* () {
            // An expired link is listed without asking, so ask here before anything is spent on it.
            if (Option.isNone(yield* upstream.route(link.environmentId))) return;
            yield* tend(link.environmentId);
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("The hub could not renew a link", {
                environmentId: link.environmentId,
                cause,
              }),
            ),
          ),
        { concurrency: "unbounded", discard: true },
      ),
    ),
    Effect.catchCause((cause) => Effect.logWarning("The hub could not list its links", { cause })),
  );

  return { tend, tendAll };
});

/** Keeps every link of the hub from running out for as long as its machine can be reached. */
export const layer = Layer.effectDiscard(
  Effect.flatMap(make, ({ tendAll }) =>
    tendAll.pipe(Effect.repeat(Schedule.spaced(CHECK_INTERVAL)), Effect.forkScoped),
  ),
);
