// OAuth 2.1 client for Atlas (Clerk). Discovers endpoints via RFC 9728 and RFC 8414, uses
// PKCE S256 with a static public Clerk client_id or a CIMD client metadata URL, and never calls
// deprecated Dynamic Client Registration (DCR).
import {
  ATLAS_LOOPBACK_CALLBACK_URI,
  ATLAS_OAUTH_CALLBACK_PATH,
  CloudProjectsError,
  type CloudProjectsAuthStartResult,
  type CloudProjectsAuthState,
  type CloudProjectsConfig,
} from "@t3tools/contracts/cloudProjects";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as FiberMap from "effect/FiberMap";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { parseCredentialDestination } from "../mcp/mcpUpstreamDestination.ts";
import * as CloudProjectStore from "./CloudProjectStore.ts";

const SECRET_KEY = "b4-atlas-oauth";
const REFRESH_MARGIN_MS = 5 * 60_000;
const BACKGROUND_RETRY_MS = 60_000;
const PENDING_TTL_MS = 10 * 60_000;
const DISCOVERY_TTL_MS = 10 * 60_000;
const MAX_RESPONSE_BYTES = 256 * 1024;
const REQUEST_TIMEOUT = "15 seconds";
const DEFAULT_SCOPES = ["profile", "email"] as const;

const OAUTH_ERROR_CODES: ReadonlySet<string> = new Set([
  "invalid_request",
  "invalid_client",
  "invalid_grant",
  "unauthorized_client",
  "unsupported_grant_type",
  "invalid_scope",
  "access_denied",
  "server_error",
  "temporarily_unavailable",
]);
const TERMINAL_OAUTH_ERRORS: ReadonlySet<string> = new Set(["invalid_grant"]);

const StoredAtlasToken = Schema.fromJsonString(
  Schema.Struct({
    accessToken: Schema.String,
    refreshToken: Schema.optional(Schema.String),
    expiresAt: Schema.optional(Schema.Number),
    tokenEndpoint: Schema.String,
    clientId: Schema.String,
    issuer: Schema.String,
    resource: Schema.String,
    url: Schema.String,
  }),
);
type StoredAtlasToken = typeof StoredAtlasToken.Type;

const decodeStored = Schema.decodeUnknownOption(StoredAtlasToken);
const encodeStored = Schema.encodeEffect(StoredAtlasToken);
const JsonObject = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeJsonObject = Schema.decodeUnknownOption(JsonObject);

interface AtlasDiscovery {
  readonly issuer: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly scopes: ReadonlyArray<string>;
  readonly cimdSupported: boolean;
}

interface PendingAtlasSignIn {
  readonly startedAt: number;
  readonly state: string;
  readonly verifier: string;
  readonly redirectUri: string;
  readonly usesServerCallback: boolean;
  readonly clientId: string;
  readonly discovery: AtlasDiscovery;
  readonly url: string;
}

const stringOf = (value: unknown) => (typeof value === "string" ? value : undefined);
const sameIdentifier = (left: string, right: string) =>
  left.replace(/\/$/, "") === right.replace(/\/$/, "");

function parsePasted(text: string): URL | undefined {
  for (const candidate of [text.trim(), `http://${text.trim()}`]) {
    if (URL.canParse(candidate)) return new URL(candidate);
  }
  return undefined;
}

const readCapped = <E>(body: Stream.Stream<Uint8Array, E>) =>
  Effect.suspend(() => {
    const chunks: Array<Uint8Array> = [];
    let size = 0;
    let over = false;
    return body.pipe(
      Stream.takeWhile((chunk) => {
        size += chunk.byteLength;
        over = size > MAX_RESPONSE_BYTES;
        if (!over) chunks.push(chunk);
        return !over;
      }),
      Stream.runDrain,
      Effect.map(() => {
        if (over) return undefined;
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return new TextDecoder().decode(bytes);
      }),
    );
  });

function discoveryFrom(
  issuer: string,
  protectedResource: Readonly<Record<string, unknown>> | undefined,
  authServer: Readonly<Record<string, unknown>> | undefined,
  overrides: Pick<CloudProjectsConfig, "issuer" | "tokenEndpoint">,
): AtlasDiscovery | null {
  const named = stringOf(authServer?.issuer);
  if (named === undefined || !sameIdentifier(named, issuer)) return null;
  const endpoint = (value: unknown) => {
    const text = stringOf(value);
    return text === undefined ? undefined : parseCredentialDestination(text)?.toString();
  };
  const authorizationEndpoint = endpoint(authServer?.authorization_endpoint);
  const discoveredToken = endpoint(authServer?.token_endpoint);
  const tokenEndpoint =
    overrides.tokenEndpoint !== null ? endpoint(overrides.tokenEndpoint) : discoveredToken;
  if (authorizationEndpoint === undefined || tokenEndpoint === undefined) return null;
  if (overrides.issuer !== null && !sameIdentifier(overrides.issuer, issuer)) return null;
  const rawScopes = protectedResource?.scopes_supported;
  const baseScopes = Array.isArray(rawScopes)
    ? rawScopes.filter((scope): scope is string => typeof scope === "string")
    : [...DEFAULT_SCOPES];
  const authServerScopes = Array.isArray(authServer?.scopes_supported)
    ? authServer.scopes_supported.filter((scope): scope is string => typeof scope === "string")
    : [];
  const scopes = baseScopes.length > 0 ? [...baseScopes] : [...DEFAULT_SCOPES];
  if (authServerScopes.includes("offline_access") && !scopes.includes("offline_access")) {
    scopes.push("offline_access");
  }
  return {
    issuer,
    authorizationEndpoint,
    tokenEndpoint,
    scopes,
    cimdSupported: authServer?.client_id_metadata_document_supported === true,
  };
}

function grantMatchesConfig(config: CloudProjectsConfig, token: StoredAtlasToken): boolean {
  if (config.clientId === null || config.clientId !== token.clientId) return false;
  if (!sameIdentifier(config.mcpUrl, token.url)) return false;
  if (config.issuer !== null && !sameIdentifier(config.issuer, token.issuer)) return false;
  if (config.tokenEndpoint !== null && URL.canParse(config.tokenEndpoint)) {
    if (new URL(config.tokenEndpoint).href !== token.tokenEndpoint) return false;
  }
  return true;
}

export class AtlasAuth extends Context.Service<
  AtlasAuth,
  {
    readonly authState: Effect.Effect<CloudProjectsAuthState>;
    readonly holdsToken: Effect.Effect<boolean>;
    readonly accessToken: (refused?: string) => Effect.Effect<string | undefined>;
    readonly start: (input?: {
      readonly redirectUri?: string | undefined;
    }) => Effect.Effect<CloudProjectsAuthStartResult, CloudProjectsError>;
    readonly complete: (callbackUrl: string) => Effect.Effect<void, CloudProjectsError>;
    readonly completeCallback: (params: {
      readonly code: string | null;
      readonly state: string | null;
      readonly error: string | null;
      readonly errorDescription: string | null;
    }) => Effect.Effect<void, CloudProjectsError>;
    readonly signOut: Effect.Effect<void, CloudProjectsError>;
    readonly changes: Stream.Stream<void>;
  }
>()("t3/cloudProjects/AtlasAuth") {}

const make = Effect.gen(function* () {
  const secretStore = yield* ServerSecretStore.ServerSecretStore;
  const projectStore = yield* CloudProjectStore.CloudProjectStore;
  const http = yield* HttpClient.HttpClient;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;

  const refreshLock = yield* KeyedLock.make<string>();
  const backgroundRefreshes = yield* FiberMap.make<string>();
  const changeBus = yield* PubSub.unbounded<void>();

  let pending: PendingAtlasSignIn | undefined;
  let unsavedToken: StoredAtlasToken | undefined;
  let signOutGeneration = 0;
  let backgroundExpiresAt: number | undefined;
  const discovered = new Map<
    string,
    { readonly at: number; readonly value: AtlasDiscovery | null }
  >();

  const randomText = (bytes: number) =>
    random.randomBytes(bytes).pipe(Effect.map(Base64Url.encode));

  const send = (request: HttpClientRequest.HttpClientRequest) =>
    http.execute(HttpClientRequest.acceptJson(request)).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.flatMap((response) =>
        readCapped(response.stream).pipe(
          Effect.map((text) => ({
            status: response.status,
            body: text === undefined ? undefined : Option.getOrUndefined(decodeJsonObject(text)),
          })),
        ),
      ),
      Effect.timeout(REQUEST_TIMEOUT),
    );

  const metadata = (url: string) =>
    send(HttpClientRequest.get(url)).pipe(
      Effect.map((response) => (response.status === 200 ? response.body : undefined)),
      Effect.orElseSucceed(() => undefined),
    );

  const challengedMetadata = (resource: URL) =>
    http.execute(HttpClientRequest.get(resource.toString())).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.timeout(REQUEST_TIMEOUT),
      Effect.map((response) => {
        const challenge = response.headers["www-authenticate"] ?? "";
        const named = /resource_metadata="([^"]+)"/i.exec(challenge)?.[1];
        const url = named === undefined ? undefined : parseCredentialDestination(named);
        return response.status === 401 && url?.origin === resource.origin ? url : undefined;
      }),
      Effect.orElseSucceed(() => undefined),
      Effect.flatMap((url) => (url === undefined ? Effect.undefined : metadata(url.toString()))),
    );

  const discover = Effect.fn("AtlasAuth.discover")(function* (config: CloudProjectsConfig) {
    const cacheKey = `${config.mcpUrl}\0${config.issuer ?? ""}\0${config.tokenEndpoint ?? ""}`;
    const now = yield* Clock.currentTimeMillis;
    const cached = discovered.get(cacheKey);
    if (cached !== undefined && now - cached.at < DISCOVERY_TTL_MS) return cached.value;

    const resource = parseCredentialDestination(config.mcpUrl);
    if (resource === undefined) return null;
    const resourcePath = resource.pathname === "/" ? "" : resource.pathname;
    const protectedResource =
      (yield* metadata(`${resource.origin}/.well-known/oauth-protected-resource${resourcePath}`)) ??
      (yield* metadata(`${resource.origin}/.well-known/oauth-protected-resource`)) ??
      (yield* challengedMetadata(resource));

    const namedResource = stringOf(protectedResource?.resource);
    if (namedResource !== undefined && !sameIdentifier(namedResource, config.mcpUrl)) {
      discovered.set(cacheKey, { at: now, value: null });
      return null;
    }

    const servers = protectedResource?.authorization_servers;
    const issuerText =
      config.issuer ??
      (Array.isArray(servers) && typeof servers[0] === "string" ? servers[0] : resource.origin);
    const issuer = parseCredentialDestination(issuerText);
    if (issuer === undefined) return null;

    const issuerPath = issuer.pathname === "/" ? "" : issuer.pathname;
    const authServer =
      (yield* metadata(`${issuer.origin}/.well-known/oauth-authorization-server${issuerPath}`)) ??
      (yield* metadata(`${issuer.origin}/.well-known/openid-configuration${issuerPath}`)) ??
      (issuerPath === ""
        ? undefined
        : yield* metadata(`${issuer.origin}${issuerPath}/.well-known/openid-configuration`)) ??
      (yield* metadata(`${resource.origin}/.well-known/oauth-authorization-server`));

    const value = discoveryFrom(issuer.toString(), protectedResource, authServer, config);
    discovered.set(cacheKey, { at: now, value });
    return value;
  });

  const readStored = Effect.fn("AtlasAuth.readStored")(function* () {
    const config = yield* projectStore.getConfig;
    const held = unsavedToken;
    const stored =
      held !== undefined
        ? Option.some(held)
        : Option.flatMap(
            yield* secretStore
              .get(SECRET_KEY)
              .pipe(Effect.orElseSucceed(() => Option.none<Uint8Array>())),
            (value) => decodeStored(new TextDecoder().decode(value)),
          );
    return stored.pipe(Option.filter((token) => grantMatchesConfig(config, token)));
  });

  const writeStored = Effect.fn("AtlasAuth.writeStored")(function* (token: StoredAtlasToken) {
    const text = yield* encodeStored(token);
    yield* secretStore.set(SECRET_KEY, new TextEncoder().encode(text));
  });

  const forget = Effect.fn("AtlasAuth.forget")(function* () {
    unsavedToken = undefined;
    backgroundExpiresAt = undefined;
    yield* secretStore.remove(SECRET_KEY).pipe(Effect.ignore);
    yield* FiberMap.remove(backgroundRefreshes, SECRET_KEY).pipe(Effect.ignore);
  });

  const tokenRequest = Effect.fn("AtlasAuth.tokenRequest")(function* (
    endpoint: string,
    form: Record<string, string>,
    clientId: string,
  ) {
    const fields: Record<string, string> = { ...form, client_id: clientId };
    const response = yield* send(
      HttpClientRequest.bodyUrlParams(HttpClientRequest.post(endpoint), fields),
    ).pipe(
      Effect.mapError(
        (cause) =>
          new CloudProjectsError({
            code: "NETWORK_ERROR",
            message: "Could not reach Atlas's OAuth token endpoint.",
            cause,
          }),
      ),
    );
    const accessToken = stringOf(response.body?.access_token);
    if (response.status === 200 && accessToken !== undefined) {
      const expiresIn = response.body?.expires_in;
      const refreshToken = stringOf(response.body?.refresh_token);
      const now = yield* Clock.currentTimeMillis;
      return {
        accessToken,
        ...(refreshToken === undefined ? {} : { refreshToken }),
        ...(typeof expiresIn === "number" ? { expiresAt: now + expiresIn * 1000 } : {}),
      };
    }
    const sent = stringOf(response.body?.error);
    const code = sent !== undefined && OAUTH_ERROR_CODES.has(sent) ? sent : "";
    const terminal =
      (response.status === 400 || response.status === 401) && TERMINAL_OAUTH_ERRORS.has(code);
    return yield* new CloudProjectsError({
      code: terminal ? "UNAUTHORIZED" : "INVALID_ARGUMENT",
      message:
        code === "invalid_client"
          ? "Atlas rejected the OAuth client ID. Verify your Clerk public client ID or CIMD URL."
          : `Atlas rejected the OAuth token request${code ? ` (${code})` : ""}.`,
    });
  });

  const keepFresh = (token: StoredAtlasToken | undefined): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (token?.refreshToken === undefined || token.expiresAt === undefined) {
        backgroundExpiresAt = undefined;
        return Effect.void;
      }
      if (backgroundExpiresAt === token.expiresAt) return Effect.void;
      const expiresAt = token.expiresAt;
      backgroundExpiresAt = expiresAt;
      return FiberMap.run(backgroundRefreshes, SECRET_KEY, refreshAhead(expiresAt)).pipe(
        Effect.asVoid,
      );
    });

  // Untraced: one span would last as long as the sign-in.
  const refreshAhead = Effect.fnUntraced(function* (expiresAt: number) {
    for (;;) {
      const due = expiresAt - REFRESH_MARGIN_MS - (yield* Clock.currentTimeMillis);
      yield* Effect.sleep(Duration.millis(Math.max(due, BACKGROUND_RETRY_MS)));
      if (backgroundExpiresAt !== expiresAt) return;
      if ((yield* freshToken())?.expiresAt !== expiresAt) return;
    }
  });

  const freshToken = (refused?: string): Effect.Effect<StoredAtlasToken | undefined> =>
    refreshLock.withLock(
      SECRET_KEY,
      Effect.gen(function* () {
        const stored = yield* readStored();
        if (Option.isNone(stored)) return undefined;
        const token = stored.value;
        if (unsavedToken !== undefined) {
          yield* writeStored(token).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                unsavedToken = undefined;
              }),
            ),
            Effect.ignore,
          );
        }
        const now = yield* Clock.currentTimeMillis;
        const rejected = refused !== undefined && refused === token.accessToken;
        if (
          !rejected &&
          (token.expiresAt === undefined || token.expiresAt - now > REFRESH_MARGIN_MS)
        ) {
          return token;
        }
        if (token.refreshToken === undefined) {
          if (!rejected && token.expiresAt !== undefined && token.expiresAt > now) return token;
          yield* forget();
          return undefined;
        }
        const refreshed = yield* tokenRequest(
          token.tokenEndpoint,
          {
            grant_type: "refresh_token",
            refresh_token: token.refreshToken,
            resource: token.resource,
          },
          token.clientId,
        ).pipe(Effect.result);
        if (refreshed._tag === "Failure") {
          const after = yield* Clock.currentTimeMillis;
          const usable =
            !rejected && token.expiresAt !== undefined && token.expiresAt > after
              ? token
              : undefined;
          if (refreshed.failure.code === "UNAUTHORIZED" && usable === undefined) {
            yield* forget();
          }
          return usable;
        }
        const { expiresAt: _previous, ...kept } = token;
        const next: StoredAtlasToken = {
          ...kept,
          ...refreshed.success,
          refreshToken: refreshed.success.refreshToken ?? token.refreshToken,
        };
        yield* writeStored(next).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              unsavedToken = undefined;
            }),
          ),
          Effect.catch(() =>
            Effect.sync(() => {
              unsavedToken = next;
            }).pipe(Effect.andThen(Effect.logWarning("atlas-oauth.save-failed"))),
          ),
        );
        return next;
      }).pipe(
        Effect.tap((token) => keepFresh(token)),
        Effect.uninterruptible,
      ),
    );

  const start: AtlasAuth["Service"]["start"] = Effect.fn("AtlasAuth.start")(function* (input) {
    const startGeneration = signOutGeneration;
    const config = yield* projectStore.getConfig;
    if (config.clientId === null) {
      return yield* new CloudProjectsError({
        code: "UNCONFIGURED",
        message:
          "Configure an Atlas OAuth client ID (a public Clerk OAuth client ID or an HTTPS CIMD metadata URL) before signing in.",
      });
    }
    const discovery = yield* discover(config);
    if (discovery === null) {
      return yield* new CloudProjectsError({
        code: "NETWORK_ERROR",
        message: "Could not discover Atlas's OAuth 2.1 metadata via RFC 9728 / RFC 8414.",
      });
    }

    const redirectUri =
      config.redirectUri ?? input?.redirectUri?.trim() ?? ATLAS_LOOPBACK_CALLBACK_URI;
    if (!URL.canParse(redirectUri)) {
      return yield* new CloudProjectsError({
        code: "INVALID_ARGUMENT",
        message: "The configured Atlas OAuth redirect URI is not a valid URL.",
      });
    }
    const parsedRedirect = new URL(redirectUri);
    const usesServerCallback = parsedRedirect.pathname.endsWith(ATLAS_OAUTH_CALLBACK_PATH);

    const verifier = yield* randomText(32);
    const state = yield* randomText(16);
    const challenge = Base64Url.encode(
      yield* digest.digest(Digest.sha256, new TextEncoder().encode(verifier)),
    );
    const authorization = new URL(discovery.authorizationEndpoint);
    const params = authorization.searchParams;
    params.set("response_type", "code");
    params.set("client_id", config.clientId);
    params.set("redirect_uri", redirectUri);
    params.set("state", state);
    params.set("code_challenge", challenge);
    params.set("code_challenge_method", "S256");
    params.set("resource", config.mcpUrl);
    params.set("scope", discovery.scopes.join(" "));

    const startedAt = yield* Clock.currentTimeMillis;
    if (signOutGeneration !== startGeneration) {
      return yield* new CloudProjectsError({
        code: "INVALID_ARGUMENT",
        message: "Sign-in was interrupted by a sign-out. Please try again.",
      });
    }
    pending = {
      startedAt,
      state,
      verifier,
      redirectUri,
      usesServerCallback,
      clientId: config.clientId,
      discovery,
      url: config.mcpUrl,
    };
    return {
      authorizationUrl: authorization.toString(),
      redirectUri,
      usesServerCallback,
    };
  });

  const finishExchange = Effect.fn("AtlasAuth.finishExchange")(function* (params: {
    readonly code: string | null;
    readonly state: string | null;
    readonly error: string | null;
    readonly errorDescription: string | null;
    readonly expectedOriginAndPath?: string;
  }) {
    const attempt = pending;
    const config = yield* projectStore.getConfig;
    const now = yield* Clock.currentTimeMillis;
    if (
      attempt === undefined ||
      now - attempt.startedAt > PENDING_TTL_MS ||
      !sameIdentifier(attempt.url, config.mcpUrl) ||
      config.clientId !== attempt.clientId
    ) {
      if (pending === attempt) pending = undefined;
      return yield* new CloudProjectsError({
        code: "INVALID_ARGUMENT",
        message: "No active Atlas sign-in attempt was found. Start sign-in again.",
      });
    }
    if (
      params.expectedOriginAndPath !== undefined &&
      params.expectedOriginAndPath !==
        `${new URL(attempt.redirectUri).origin}${new URL(attempt.redirectUri).pathname}`
    ) {
      return yield* new CloudProjectsError({
        code: "INVALID_ARGUMENT",
        message: "That callback address does not match this Atlas sign-in attempt.",
      });
    }
    if (params.state !== attempt.state) {
      return yield* new CloudProjectsError({
        code: "INVALID_ARGUMENT",
        message: "The OAuth state did not match this Atlas sign-in attempt.",
      });
    }
    if (params.code === null || params.code.length === 0) {
      const denied = params.error === "access_denied";
      return yield* new CloudProjectsError({
        code: "UNAUTHORIZED",
        message: denied
          ? "Atlas sign-in was declined."
          : params.errorDescription || "Atlas sign-in did not return an authorization code.",
      });
    }

    const granted = yield* tokenRequest(
      attempt.discovery.tokenEndpoint,
      {
        grant_type: "authorization_code",
        code: params.code,
        redirect_uri: attempt.redirectUri,
        code_verifier: attempt.verifier,
        resource: attempt.url,
      },
      attempt.clientId,
    );
    const grant: StoredAtlasToken = {
      ...granted,
      tokenEndpoint: attempt.discovery.tokenEndpoint,
      clientId: attempt.clientId,
      issuer: attempt.discovery.issuer,
      resource: attempt.url,
      url: attempt.url,
    };

    yield* refreshLock.withLock(
      SECRET_KEY,
      Effect.gen(function* () {
        if (pending !== attempt) {
          return yield* new CloudProjectsError({
            code: "INVALID_ARGUMENT",
            message: "Atlas sign-in was superseded. Start sign-in again.",
          });
        }
        yield* writeStored(grant).pipe(
          Effect.mapError(
            (cause) =>
              new CloudProjectsError({
                code: "INTERNAL_ERROR",
                message: "Could not save the Atlas sign-in token to the secret store.",
                cause,
              }),
          ),
        );
        unsavedToken = undefined;
        if (pending === attempt) pending = undefined;
        yield* keepFresh(grant);
      }).pipe(Effect.uninterruptible),
    );
    yield* PubSub.publish(changeBus, undefined);
  });

  const complete: AtlasAuth["Service"]["complete"] = Effect.fn("AtlasAuth.complete")(
    function* (callbackUrl) {
      const parsed = parsePasted(callbackUrl);
      if (parsed === undefined) {
        return yield* new CloudProjectsError({
          code: "INVALID_ARGUMENT",
          message: "Paste the full callback URL from your browser address bar.",
        });
      }
      yield* finishExchange({
        code: parsed.searchParams.get("code"),
        state: parsed.searchParams.get("state"),
        error: parsed.searchParams.get("error"),
        errorDescription: parsed.searchParams.get("error_description"),
        expectedOriginAndPath: `${parsed.origin}${parsed.pathname}`,
      });
    },
  );

  const completeCallback: AtlasAuth["Service"]["completeCallback"] = Effect.fn(
    "AtlasAuth.completeCallback",
  )(function* (params) {
    yield* finishExchange(params);
  });

  const signOut: AtlasAuth["Service"]["signOut"] = Effect.gen(function* () {
    yield* refreshLock.withLock(
      SECRET_KEY,
      Effect.gen(function* () {
        signOutGeneration += 1;
        pending = undefined;
        yield* secretStore.remove(SECRET_KEY).pipe(
          Effect.mapError(
            (cause) =>
              new CloudProjectsError({
                code: "INTERNAL_ERROR",
                message: "Could not remove the Atlas sign-in from the secret store.",
                cause,
              }),
          ),
        );
        unsavedToken = undefined;
        backgroundExpiresAt = undefined;
        yield* FiberMap.remove(backgroundRefreshes, SECRET_KEY).pipe(Effect.ignore);
      }).pipe(Effect.uninterruptible),
    );
    yield* PubSub.publish(changeBus, undefined);
  }).pipe(Effect.withSpan("AtlasAuth.signOut"));

  const holdsToken: AtlasAuth["Service"]["holdsToken"] = Effect.gen(function* () {
    const stored = yield* readStored();
    if (Option.isNone(stored)) return false;
    const { expiresAt, refreshToken } = stored.value;
    return (
      refreshToken !== undefined ||
      expiresAt === undefined ||
      expiresAt > (yield* Clock.currentTimeMillis)
    );
  }).pipe(Effect.withSpan("AtlasAuth.holdsToken"));

  const authState: AtlasAuth["Service"]["authState"] = Effect.gen(function* () {
    const config = yield* projectStore.getConfig;
    if (config.clientId === null) return "unconfigured" as const;
    return (yield* holdsToken) ? ("signed_in" as const) : ("signed_out" as const);
  }).pipe(Effect.withSpan("AtlasAuth.authState"));

  const accessToken: AtlasAuth["Service"]["accessToken"] = Effect.fn("AtlasAuth.accessToken")(
    function* (refused) {
      return (yield* freshToken(refused))?.accessToken;
    },
  );

  return AtlasAuth.of({
    authState,
    holdsToken,
    accessToken,
    start,
    complete,
    completeCallback,
    signOut,
    changes: Stream.fromPubSub(changeBus),
  });
});

export const layer = Layer.effect(AtlasAuth, make);
