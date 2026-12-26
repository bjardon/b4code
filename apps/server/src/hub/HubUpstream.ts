import {
  AuthAccessTokenResult,
  AuthAccessTokenType,
  type AuthEnvironmentScope,
  AuthEnvironmentBootstrapTokenType,
  AuthPairingCredentialResult,
  AuthStandardClientScopes,
  AuthTokenExchangeGrantType,
} from "@t3tools/contracts/auth";
import { AuthSessionId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import { HubError } from "@t3tools/contracts/hub";
import { encodeOAuthScope } from "@t3tools/shared/oauthScope";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PeerClientPairing from "../peer/PeerClientPairing.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";

const PROBE_TIMEOUT = "4 seconds";
const REQUEST_TIMEOUT = "15 seconds";
/** Labels the pairing only: the hub asks for itself, not for one of its clients. */
const HUB_SESSION_ID = AuthSessionId.make("hub");

const StoredSession = Schema.Struct({
  token: Schema.String,
  issuedAt: Schema.Number,
  expiresAt: Schema.Number,
});
type StoredSession = typeof StoredSession.Type;
const StoredSessionJson = Schema.fromJsonString(StoredSession);
const SessionAnswer = Schema.Struct({ authenticated: Schema.Boolean });
const decodeStored = Schema.decodeUnknownOption(StoredSessionJson);
const encodeStored = Schema.encodeSync(StoredSessionJson);

export interface HubRoute {
  readonly url: string;
  readonly descriptor: ExecutionEnvironmentDescriptor;
}

/**
 * How the hub signs in to a linked machine as a client. The link itself is an agent's credential,
 * so it pairs a client session for each set of scopes its own clients hold, and never lends one
 * client more than it has here.
 */
export class HubUpstream extends Context.Service<
  HubUpstream,
  {
    /** The first of the link's addresses that answers as this machine. */
    readonly route: (environmentId: EnvironmentId) => Effect.Effect<Option.Option<HubRoute>>;
    readonly token: (
      environmentId: EnvironmentId,
      scopes: Iterable<AuthEnvironmentScope>,
    ) => Effect.Effect<string, HubError>;
    /** Whether the machine turned the link itself down when last asked to sign the hub in. */
    readonly linkRefused: (environmentId: EnvironmentId) => Effect.Effect<boolean>;
    /** Drops the token if the machine no longer accepts it, so the next request pairs again. */
    readonly verify: (
      environmentId: EnvironmentId,
      scopes: Iterable<AuthEnvironmentScope>,
      token: string,
    ) => Effect.Effect<void>;
    /** A new code to link the machine with, from the hub's client session there: works after the link itself ended. */
    readonly linkCode: (environmentId: EnvironmentId) => Effect.Effect<string, HubError>;
  }
>()("t3/hub/HubUpstream") {}

/** What a client holding `scopes` here may use on a linked machine. */
const forwardedScopes = (
  scopes: Iterable<AuthEnvironmentScope>,
): ReadonlyArray<AuthEnvironmentScope> => {
  const held = new Set(scopes);
  return AuthStandardClientScopes.filter((scope) => held.has(scope));
};

const make = Effect.gen(function* () {
  const links = yield* PeerLinks.PeerLinks;
  const pairing = yield* PeerClientPairing.PeerClientPairing;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const digest = yield* Digest.Digest;
  const locks = yield* KeyedLock.make<string>();
  const cached = new Map<string, StoredSession>();
  const refusals = new Set<EnvironmentId>();
  // A redirect could carry a credential to another host.
  const httpClient = HttpClient.transform(yield* HttpClient.HttpClient, (response) =>
    Effect.provideService(response, FetchHttpClient.RequestInit, { redirect: "manual" }),
  );

  const probe = Effect.fn("HubUpstream.probe")(function* (
    url: string,
    environmentId: EnvironmentId,
  ) {
    const descriptor = yield* httpClient
      .execute(HttpClientRequest.get(`${url}/.well-known/t3/environment`))
      .pipe(
        Effect.flatMap(HttpClientResponse.schemaBodyJson(ExecutionEnvironmentDescriptor)),
        Effect.timeout(PROBE_TIMEOUT),
        Effect.option,
      );
    return yield* Effect.fromOption(
      Option.filter(descriptor, (peer) => peer.environmentId === environmentId),
    ).pipe(Effect.map((peer): HubRoute => ({ url, descriptor: peer })));
  });

  const route: HubUpstream["Service"]["route"] = Effect.fn("HubUpstream.route")(
    function* (environmentId) {
      const link = yield* links.get(environmentId).pipe(Effect.orElseSucceed(Option.none));
      if (Option.isNone(link) || link.value.urls.length === 0) return Option.none();
      return yield* Effect.raceAll(link.value.urls.map((url) => probe(url, environmentId))).pipe(
        Effect.option,
      );
    },
  );

  const requireRoute = Effect.fn("HubUpstream.requireRoute")(function* (
    environmentId: EnvironmentId,
  ) {
    const found = yield* route(environmentId);
    if (Option.isNone(found))
      return yield* new HubError({ message: "The machine did not answer." });
    return found.value;
  });

  const secretName = Effect.fn("HubUpstream.secretName")(function* (
    environmentId: EnvironmentId,
    scopes: ReadonlyArray<AuthEnvironmentScope>,
  ) {
    const key = new TextEncoder().encode(`${environmentId}\n${scopes.join(" ")}`);
    const hash = yield* digest.digestHex(Digest.sha256, key).pipe(Effect.orDie);
    return `hub-session-${hash.slice(0, 40)}`;
  });

  const pair = Effect.fn("HubUpstream.pair")(function* (
    environmentId: EnvironmentId,
    scopes: ReadonlyArray<AuthEnvironmentScope>,
  ) {
    const asked = yield* pairing
      .request({ environmentId }, { sessionId: HUB_SESSION_ID, scopes })
      .pipe(Effect.mapError((error) => new HubError({ message: error.message })));
    if (asked.type === "unsupported" && asked.reason === "refused") refusals.add(environmentId);
    else refusals.delete(environmentId);
    if (asked.type === "unsupported") {
      return yield* new HubError({
        message:
          asked.reason === "link_access"
            ? `The link to ${asked.label} is not full access, so clients cannot be forwarded over it.`
            : `${asked.label} did not let the hub sign in (${asked.reason}).`,
      });
    }
    const { url } = yield* requireRoute(environmentId);
    const { label } = yield* environment.getDescriptor;
    const issuedAt = yield* Clock.currentTimeMillis;
    const issued = yield* httpClient
      .execute(
        HttpClientRequest.post(`${url}/oauth/token`).pipe(
          HttpClientRequest.bodyUrlParams({
            grant_type: AuthTokenExchangeGrantType,
            subject_token: asked.credential,
            subject_token_type: AuthEnvironmentBootstrapTokenType,
            requested_token_type: AuthAccessTokenType,
            scope: encodeOAuthScope(scopes),
            client_label: `${label} (hub)`,
          }),
        ),
      )
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap(HttpClientResponse.schemaBodyJson(AuthAccessTokenResult)),
        Effect.timeout(REQUEST_TIMEOUT),
        // Only the kind of failure: a response this version cannot read may hold the credential.
        Effect.mapError(
          (error) =>
            new HubError({ message: `${asked.label} refused the hub's sign-in (${error._tag}).` }),
        ),
      );
    return {
      token: issued.access_token,
      issuedAt,
      expiresAt: issuedAt + issued.expires_in * 1000,
    } satisfies StoredSession;
  });

  const token: HubUpstream["Service"]["token"] = Effect.fn("HubUpstream.token")(
    function* (environmentId, held) {
      const scopes = forwardedScopes(held);
      const name = yield* secretName(environmentId, scopes);
      return yield* locks.withLock(
        name,
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          let session = cached.get(name);
          if (session === undefined) {
            const stored = yield* secrets.get(name).pipe(Effect.orElseSucceed(Option.none));
            session = Option.getOrUndefined(
              Option.flatMap(stored, (bytes) => decodeStored(new TextDecoder().decode(bytes))),
            );
          }
          // Sessions there do not renew, so replace one at half its life while the link still works.
          const usable = session !== undefined && session.expiresAt > now + 60_000;
          if (session !== undefined && now < (session.issuedAt + session.expiresAt) / 2) {
            cached.set(name, session);
            return session.token;
          }
          const renewed = yield* pair(environmentId, scopes).pipe(
            Effect.catch((error) =>
              usable && session !== undefined ? Effect.succeed(session) : Effect.fail(error),
            ),
          );
          cached.set(name, renewed);
          yield* secrets
            .set(name, new TextEncoder().encode(encodeStored(renewed)))
            .pipe(Effect.ignoreCause({ log: true }));
          return renewed.token;
        }),
      );
    },
  );

  const forget = Effect.fn("HubUpstream.forget")(function* (
    environmentId: EnvironmentId,
    held: Iterable<AuthEnvironmentScope>,
    refused: string,
  ) {
    const name = yield* secretName(environmentId, forwardedScopes(held));
    yield* locks.withLock(
      name,
      Effect.gen(function* () {
        const session = cached.get(name);
        if (session !== undefined && session.token !== refused) return;
        cached.delete(name);
        yield* secrets.remove(name).pipe(Effect.ignore);
      }),
    );
  });

  const verify: HubUpstream["Service"]["verify"] = Effect.fn("HubUpstream.verify")(
    function* (environmentId, held, used) {
      const { url } = yield* requireRoute(environmentId);
      const session = yield* httpClient
        .execute(
          HttpClientRequest.get(`${url}/api/auth/session`).pipe(
            HttpClientRequest.bearerToken(used),
          ),
        )
        .pipe(
          Effect.flatMap(HttpClientResponse.filterStatusOk),
          Effect.flatMap(HttpClientResponse.schemaBodyJson(SessionAnswer)),
          Effect.timeout(REQUEST_TIMEOUT),
        );
      if (!session.authenticated) yield* forget(environmentId, held, used);
    },
    (effect) => Effect.ignore(effect),
  );

  const linkCode: HubUpstream["Service"]["linkCode"] = Effect.fn("HubUpstream.linkCode")(
    function* (environmentId) {
      const { url, descriptor } = yield* requireRoute(environmentId);
      const bearer = yield* token(environmentId, AuthStandardClientScopes);
      const response = yield* httpClient
        .execute(
          HttpClientRequest.post(`${url}/api/auth/pairing-token`).pipe(
            HttpClientRequest.bearerToken(bearer),
            HttpClientRequest.bodyJsonUnsafe({ access: "full-access", purpose: "peer-link" }),
          ),
        )
        .pipe(
          Effect.timeout(REQUEST_TIMEOUT),
          Effect.mapError(
            (error) =>
              new HubError({ message: `${descriptor.label} did not answer (${error._tag}).` }),
          ),
        );
      if (response.status === 401) yield* forget(environmentId, AuthStandardClientScopes, bearer);
      return yield* HttpClientResponse.filterStatusOk(response).pipe(
        Effect.flatMap(HttpClientResponse.schemaBodyJson(AuthPairingCredentialResult)),
        Effect.map((issued) => issued.credential),
        Effect.mapError(
          (error) =>
            new HubError({
              message: `${descriptor.label} refused to issue a link code (${error._tag}).`,
            }),
        ),
      );
    },
  );

  const linkRefused: HubUpstream["Service"]["linkRefused"] = Effect.fn("HubUpstream.linkRefused")(
    (environmentId) => Effect.sync(() => refusals.has(environmentId)),
  );

  return HubUpstream.of({ route, token, linkRefused, verify, linkCode });
});

export const layer = Layer.effect(HubUpstream, make);
