import {
  AuthAccessTokenResult,
  AuthAccessTokenType,
  AuthSessionState,
  AuthWebSocketTicketResult,
  AuthWebSocketTicketUse,
} from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { HUB_ROUTE_PREFIX, type HubNode } from "@t3tools/contracts/hub";
import {
  SOCKET_FRAME_PARTS_QUERY_PARAM,
  splitLargeSocketFrames,
} from "@t3tools/shared/socketFrameParts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpMethod from "effect/http/HttpMethod";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerRespondable from "effect/http/HttpServerRespondable";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Socket from "effect/socket/Socket";

import { checkRequestDpopProof } from "../auth/dpop.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { failEnvironmentAuthInvalid, failEnvironmentInternal } from "../auth/http.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import { upstreamWebSocketConstructor } from "../device/DeviceHubProxy.ts";
import { requestUrl } from "../requestUrl.ts";
import { withSocketHeartbeat } from "../socketHeartbeat.ts";
import { MIRROR_KEYS } from "./HubMirror.ts";
import * as HubNodes from "./HubNodes.ts";
import * as HubOffline from "./HubOffline.ts";
import * as HubStore from "./HubStore.ts";
import * as HubUpstream from "./HubUpstream.ts";
import { encodeFrame, parseClientFrames, parseServerFrames, type ServerFrame } from "./HubWire.ts";

const DROPPED_REQUEST_HEADERS = new Set([
  "host",
  "connection",
  "upgrade",
  "cookie",
  "authorization",
  "dpop",
  "origin",
  "content-length",
  "transfer-encoding",
  "accept-encoding",
  "x-forwarded-proto",
  "x-forwarded-for",
  "x-forwarded-host",
]);
/** A cookie, or a wipe of storage, would land on the hub's own origin. */
const DROPPED_RESPONSE_HEADERS = new Set([
  "connection",
  "content-encoding",
  "transfer-encoding",
  "keep-alive",
  "set-cookie",
  "clear-site-data",
]);

const DESCRIPTOR_PATH = "/.well-known/t3/environment";
const TICKET_PATH = /^\/api\/auth\/websocket-ticket(?:\/([a-z]+))?$/;
/** Signed by the machine itself, so they carry their own permission. */
const SIGNED_PATHS = /^\/api\/(?:assets|attachments\/upload|hooks)\//;
/** The machine's own sign-in, agents and guests have no business on the hub's address. */
const REFUSED_PATHS = /^\/api\/(?:auth\/browser-session|guest)(?:\/|$)/;
const UPLOAD_WAIT = "3 minutes";
const FLUSH_GRACE = "1 second";

const isUpgrade = (request: HttpServerRequest.HttpServerRequest) =>
  request.headers.upgrade?.toLowerCase() === "websocket";

const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);
const decodeTicketUse = Schema.decodeUnknownOption(AuthWebSocketTicketUse);
const encodeSessionState = Schema.encodeSync(Schema.toCodecJson(AuthSessionState));
const encodeTicket = Schema.encodeSync(Schema.toCodecJson(AuthWebSocketTicketResult));
const encodeAccessToken = Schema.encodeSync(Schema.toCodecJson(AuthAccessTokenResult));

/** Splits `/hub/e/<id>/<path>`; the path keeps its leading slash. */
function parseHubPath(pathname: string) {
  const rest = pathname.slice(HUB_ROUTE_PREFIX.length + 1);
  const slash = rest.indexOf("/");
  if (slash <= 0) return Option.none();
  try {
    return decodeEnvironmentId(decodeURIComponent(rest.slice(0, slash))).pipe(
      Option.map((environmentId) => ({ environmentId, path: rest.slice(slash) })),
    );
  } catch {
    return Option.none();
  }
}

/** As the machine's router reads it, so an escaped letter does not slip past a check. */
const decodedPath = (path: string) => {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
};

const credentialJson = (body: unknown) =>
  HttpServerResponse.jsonUnsafe(body, {
    headers: { "cache-control": "no-store", pragma: "no-cache" },
  });

const unavailable = (node: HubNode) =>
  HttpServerResponse.jsonUnsafe(
    { code: "hub_node_asleep", message: HubOffline.offlineMessage(node) },
    { status: 503, headers: { "cache-control": "no-store" } },
  );

const authFailures = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, (error) =>
      failEnvironmentAuthInvalid(
        EnvironmentAuth.serverAuthCredentialReason(error),
        EnvironmentAuth.serverAuthDpopFailureReason(error),
        EnvironmentAuth.serverAuthCredentialFailureReason(error),
      ),
    ),
    Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
      failEnvironmentInternal("internal_error", error),
    ),
  );

/** Forwards an access token's renewal to nobody: the token is the hub's own. */
const renewToken = Effect.fn("HubProxy.renewToken")(function* (
  request: HttpServerRequest.HttpServerRequest,
) {
  const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
  const form = yield* request.urlParamsBody.pipe(Effect.option);
  const params = new Map(
    [...Option.getOrElse(form, () => [])].flatMap(([name, value]) =>
      typeof value === "string" ? [[name, value] as const] : [],
    ),
  );
  const subject = params.get("subject_token");
  if (subject === undefined || params.get("subject_token_type") !== AuthAccessTokenType) {
    return HttpServerResponse.text("Pair with the hub itself.", { status: 400 });
  }
  const proof = yield* authFailures(checkRequestDpopProof({ request }));
  if (proof === undefined) return yield* failEnvironmentAuthInvalid("invalid_credential");
  return credentialJson(
    encodeAccessToken(
      yield* authFailures(serverAuth.renewAccessToken(subject, proof.thumbprint, proof.consume)),
    ),
  );
});

type Session = EnvironmentAuth.AuthenticatedSession;

const make = Effect.gen(function* () {
  const nodes = yield* HubNodes.HubNodes;
  const upstream = yield* HubUpstream.HubUpstream;
  const store = yield* HubStore.HubStore;
  const offline = yield* HubOffline.make;
  const httpClient = HttpClient.withScope(yield* HttpClient.HttpClient);
  const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
  const sessions = yield* SessionStore.SessionStore;
  let socketCount = 0;

  /** Runs `use` for as long as the hub's own session is good, and shows it as connected. */
  const whileSignedIn = <E, R>(
    session: Session,
    use: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
  ) =>
    Effect.acquireUseRelease(
      sessions.markConnected(session.sessionId),
      () =>
        Effect.raceFirst(
          use,
          sessions.awaitInvalidation(session.sessionId, session.proofKeyThumbprint).pipe(
            Effect.as(HttpServerResponse.empty()),
            Effect.catch((error) => failEnvironmentInternal("internal_error", error)),
          ),
        ),
      () => sessions.markDisconnected(session.sessionId),
    );

  const liveSocket = Effect.fn("HubProxy.liveSocket")(function* (
    request: HttpServerRequest.HttpServerRequest,
    node: HubNode,
    origin: string,
    path: string,
    search: URLSearchParams,
    session: Session,
  ) {
    const { environmentId } = node;
    const splitFrames = search.has(SOCKET_FRAME_PARTS_QUERY_PARAM);
    const query = new URLSearchParams(search);
    for (const name of ["wsTicket", "dpop", SOCKET_FRAME_PARTS_QUERY_PARAM]) query.delete(name);
    const token = yield* upstream.token(environmentId, session.scopes);
    const target = `${origin.replace(/^http/, "ws")}${path}?${query}`;
    const machine = yield* Socket.makeWebSocket(target, {
      openTimeout: "10 seconds",
      headers: {
        authorization: `Bearer ${token}`,
        ...(request.headers["user-agent"] === undefined
          ? {}
          : { "user-agent": request.headers["user-agent"] }),
      },
    }).pipe(Effect.provide(upstreamWebSocketConstructor));
    // Dialled before the client's upgrade is accepted, so a dead machine is a refusal it can read.
    const fromMachine = yield* machine.reader.pipe(
      Effect.tapError(() =>
        Effect.andThen(
          upstream.verify(environmentId, session.scopes, token),
          nodes.recheck(environmentId),
        ),
      ),
    );
    const toMachine = yield* machine.writer;
    const accepted = yield* request.upgrade;
    const client = splitFrames ? splitLargeSocketFrames(accepted) : accepted;
    const fromClient = yield* client.reader;
    const toClient = yield* client.writer;
    const reads = new Map<string, string>();
    const saves = path === "/ws" && HubOffline.mayReadSaved(session.scopes);

    const noteRequests = (data: string | Uint8Array) => {
      if (typeof data !== "string" || !data.includes('"Request"')) return;
      for (const frame of parseClientFrames(data)) {
        if (frame._tag === "Request" && HubOffline.SAVED_READS.has(frame.tag)) {
          reads.set(String(frame.id), MIRROR_KEYS.rpc(frame.tag, frame.payload));
        }
      }
    };
    const saveAnswers = Effect.fnUntraced(function* (data: string | Uint8Array) {
      if (reads.size === 0 || typeof data !== "string" || !data.includes('"Exit"')) return;
      for (const frame of parseServerFrames(data)) {
        if (frame._tag !== "Exit") continue;
        const key = reads.get(String(frame.requestId));
        reads.delete(String(frame.requestId));
        if (key === undefined || frame.exit._tag === "Failure") continue;
        yield* store.saveRead(environmentId, key, frame.exit.value);
      }
    });

    const up = Effect.gen(function* () {
      for (;;) {
        const batch = yield* fromClient.pull;
        if (saves) for (const data of batch) noteRequests(data);
        yield* toMachine.writeAll(batch);
      }
    });
    const down = Effect.gen(function* () {
      for (;;) {
        const batch = yield* fromMachine.pull;
        yield* toClient.writeAll(batch);
        if (saves) yield* Effect.forEach(batch, saveAnswers, { discard: true });
      }
    });
    yield* Effect.raceAllFirst([up, down, nodes.awaitTurn(environmentId, false)]).pipe(
      Effect.ignoreCause,
    );
    return HttpServerResponse.empty();
  }, Effect.scoped);

  /** The machine's side of the protocol, from what the hub saved. Ends once the machine is back. */
  const offlineSocket = Effect.fn("HubProxy.offlineSocket")(function* (
    request: HttpServerRequest.HttpServerRequest,
    node: HubNode,
    search: URLSearchParams,
    session: Session,
  ) {
    const { environmentId } = node;
    const socketKey = `${session.sessionId}-${yield* Clock.currentTimeMillis}-${(socketCount += 1)}`;
    const accepted = yield* request.upgrade;
    const client = withSocketHeartbeat(
      search.has(SOCKET_FRAME_PARTS_QUERY_PARAM) ? splitLargeSocketFrames(accepted) : accepted,
    );
    const { pull } = yield* client.reader;
    const writer = yield* client.writer;
    const running = yield* FiberMap.make<string, void, never>();
    const write = (frame: ServerFrame) => writer.write(encodeFrame(frame));

    const serve = Effect.gen(function* () {
      for (;;) {
        for (const data of yield* pull) {
          for (const frame of parseClientFrames(data)) {
            if (frame._tag === "Ping") yield* write({ _tag: "Pong" });
            else if (frame._tag === "Interrupt") {
              yield* FiberMap.remove(running, String(frame.requestId));
            } else if (frame._tag === "Request") {
              const { id } = frame;
              const respond = Effect.gen(function* () {
                const current = Option.getOrElse(yield* nodes.node(environmentId), () => node);
                const answer = yield* offline.answer(
                  current,
                  frame,
                  session.scopes,
                  `${socketKey}-${id}`,
                );
                if (answer.type === "stream") {
                  if (answer.values.length > 0) {
                    yield* write({ _tag: "Chunk", requestId: id, values: answer.values });
                  }
                  return;
                }
                const exit = answer.type === "exit" ? answer.exit : yield* answer.exit;
                yield* write({ _tag: "Exit", requestId: id, exit });
              });
              yield* FiberMap.run(running, String(id), Effect.ignore(respond));
            }
          }
        }
      }
    });
    // Held requests answer just before the machine goes live, so let those answers out first.
    const back = nodes
      .awaitTurn(environmentId, true)
      .pipe(Effect.andThen(FiberMap.awaitEmpty(running).pipe(Effect.timeoutOption(FLUSH_GRACE))));
    yield* Effect.raceFirst(serve, back).pipe(Effect.ignoreCause);
    return HttpServerResponse.empty();
  }, Effect.scoped);

  const liveHttp = Effect.fn("HubProxy.liveHttp")(function* (
    request: HttpServerRequest.HttpServerRequest,
    node: HubNode,
    origin: string,
    path: string,
    search: URLSearchParams,
    session: Session | undefined,
  ) {
    const { method } = request;
    if (!HttpMethod.isHttpMethod(method)) {
      return HttpServerResponse.text("Method Not Allowed", { status: 405 });
    }
    const query = new URLSearchParams(search);
    if (session !== undefined) for (const name of ["wsTicket", "dpop"]) query.delete(name);
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(request.headers)) {
      if (value !== undefined && !DROPPED_REQUEST_HEADERS.has(name)) headers[name] = value;
    }
    const token =
      session === undefined ? undefined : yield* upstream.token(node.environmentId, session.scopes);
    if (token !== undefined) headers.authorization = `Bearer ${token}`;
    const response = yield* httpClient
      .execute(
        HttpClientRequest.make(method)(`${origin}${path}${query.size > 0 ? `?${query}` : ""}`).pipe(
          HttpClientRequest.setHeaders(headers),
          method === "GET" || method === "HEAD"
            ? (self) => self
            : HttpClientRequest.bodyStream(request.stream, {
                contentType: request.headers["content-type"],
              }),
        ),
      )
      .pipe(Effect.tapError(() => nodes.recheck(node.environmentId)));
    if (response.status === 401 && token !== undefined && session !== undefined) {
      yield* upstream.verify(node.environmentId, session.scopes, token);
      // Passed on as it is, a 401 would tell the client that its own session here ended.
      return unavailable(node);
    }
    const kept = Object.entries(response.headers).flatMap(([name, value]) =>
      value === undefined ||
      DROPPED_RESPONSE_HEADERS.has(name) ||
      (name === "content-length" && response.headers["content-encoding"] !== undefined)
        ? []
        : [[name, value] as const],
    );
    return HttpServerResponse.stream(
      session === undefined
        ? response.stream
        : response.stream.pipe(
            Stream.interruptWhen(
              sessions
                .awaitInvalidation(session.sessionId, session.proofKeyThumbprint)
                .pipe(Effect.ignore),
            ),
          ),
      {
        status: response.status,
        headers: { ...Object.fromEntries(kept), "x-content-type-options": "nosniff" },
        ...(response.headers["content-type"] === undefined
          ? {}
          : { contentType: response.headers["content-type"] }),
      },
    );
  });

  const offlineHttp = Effect.fn("HubProxy.offlineHttp")(function* (
    node: HubNode,
    method: string,
    path: string,
    search: URLSearchParams,
    session: Session,
  ) {
    const { environmentId } = node;
    if (method !== "GET" || !HubOffline.mayReadSaved(session.scopes)) return unavailable(node);
    const answer = (value: Option.Option<unknown>) =>
      Option.match(value, {
        onNone: () => unavailable(node),
        onSome: (body) =>
          HttpServerResponse.jsonUnsafe(body, { headers: { "cache-control": "no-store" } }),
      });
    if (path === "/api/orchestration/shell") return answer(yield* offline.readShell(environmentId));
    const thread = /^\/api\/orchestration\/threads\/([^/]+)(\/bounded|\/history)?$/.exec(path);
    if (thread?.[1] === undefined) return unavailable(node);
    const threadId = decodeURIComponent(thread[1]);
    if (thread[2] !== "/history") return answer(yield* offline.readThread(environmentId, threadId));
    // The other views page by cursors of their own.
    if (search.has("view")) return unavailable(node);
    return answer(
      yield* offline.saved(
        environmentId,
        MIRROR_KEYS.history(threadId, search.get("cursor") ?? ""),
      ),
    );
  });

  return Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = Option.getOrUndefined(requestUrl(request));
    const parsed = url === undefined ? Option.none() : parseHubPath(url.pathname);
    if (url === undefined || Option.isNone(parsed)) {
      return HttpServerResponse.text("Not Found", { status: 404 });
    }
    const { environmentId, path } = parsed.value;
    const search = url.searchParams;
    const found = yield* nodes.node(environmentId);
    if (Option.isNone(found)) return HttpServerResponse.text("Not Found", { status: 404 });
    const node = found.value;
    const origin = yield* nodes.origin(environmentId);

    if (isUpgrade(request)) {
      if (path !== "/ws" && !path.startsWith("/api/")) {
        return HttpServerResponse.text("Not Found", { status: 404 });
      }
      const session = yield* authFailures(
        serverAuth.authenticateWebSocketUpgrade(request, path === "/ws" ? "rpc" : "media"),
      );
      if (Option.isSome(origin)) {
        return yield* whileSignedIn(
          session,
          liveSocket(request, node, origin.value, path, search, session),
        ).pipe(
          Effect.catchTags({
            HubError: () => Effect.succeed(unavailable(node)),
            SocketError: () => Effect.succeed(unavailable(node)),
          }),
        );
      }
      return path === "/ws" && HubOffline.mayReadSaved(session.scopes)
        ? yield* whileSignedIn(session, offlineSocket(request, node, search, session))
        : unavailable(node);
    }

    if (path === "/oauth/token" && request.method === "POST") return yield* renewToken(request);
    if (path === "/api/auth/session" && request.method === "GET") {
      return credentialJson(
        encodeSessionState(yield* authFailures(serverAuth.getSessionState(request))),
      );
    }
    const ticket = TICKET_PATH.exec(path);
    if (ticket !== null && request.method === "POST") {
      const session = yield* authFailures(serverAuth.authenticateHttpRequest(request));
      const use = decodeTicketUse(ticket[1]);
      return credentialJson(
        encodeTicket(
          yield* authFailures(
            serverAuth.issueWebSocketTicket(session, Option.isSome(use) ? { use: use.value } : {}),
          ),
        ),
      );
    }

    if (path === DESCRIPTOR_PATH) {
      if (Option.isSome(origin)) {
        const live = yield* liveHttp(request, node, origin.value, path, search, undefined).pipe(
          Effect.option,
        );
        if (Option.isSome(live)) return live.value;
      }
      return Option.match(yield* offline.saved(environmentId, MIRROR_KEYS.descriptor), {
        onNone: () => unavailable(node),
        onSome: (body) =>
          HttpServerResponse.jsonUnsafe(body, { headers: { "cache-control": "no-store" } }),
      });
    }
    if (!path.startsWith("/api/") || REFUSED_PATHS.test(decodedPath(path))) {
      return HttpServerResponse.text("Not Found", { status: 404 });
    }
    const session = SIGNED_PATHS.test(path)
      ? undefined
      : yield* authFailures(
          search.has("wsTicket")
            ? serverAuth.authenticateWebSocketUpgrade(request, "media")
            : serverAuth.authenticateHttpRequest(request),
        );
    let address = origin;
    // The upload's own URL came from the machine a moment ago, so it is on its way up.
    if (Option.isNone(address) && node.status === "waking" && request.method !== "GET") {
      yield* nodes.awaitTurn(environmentId, true).pipe(Effect.timeoutOption(UPLOAD_WAIT));
      address = yield* nodes.origin(environmentId);
    }
    if (Option.isNone(address)) {
      return session === undefined
        ? unavailable(node)
        : yield* offlineHttp(node, request.method, path, search, session);
    }
    return yield* liveHttp(request, node, address.value, path, search, session).pipe(
      Effect.catchTags({
        HubError: () => Effect.succeed(unavailable(node)),
        HttpClientError: () => Effect.succeed(unavailable(node)),
      }),
    );
  }).pipe(
    Effect.catchTags({
      EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
      EnvironmentInternalError: HttpServerRespondable.toResponse,
    }),
  );
});

/** Forwards `/hub/e/<environment>/…` to that machine, under the caller's own session on this one. */
export const layer = Layer.unwrap(
  Effect.map(make, (handler) => HttpRouter.add("*", `${HUB_ROUTE_PREFIX}/*`, handler)),
);
