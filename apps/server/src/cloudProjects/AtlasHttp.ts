import {
  ATLAS_CIMD_DOCUMENT_PATH,
  ATLAS_LOOPBACK_CALLBACK_URI,
  ATLAS_OAUTH_CALLBACK_PATH,
} from "@t3tools/contracts/cloudProjects";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { requestUrl } from "../requestUrl.ts";
import * as AtlasAuth from "./AtlasAuth.ts";

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function renderCallbackPage(input: { readonly ok: boolean; readonly message: string }): string {
  const title = input.ok ? "Signed in to Atlas" : "Atlas sign-in failed";
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${escapeHtml(title)}</title>
    <style>
      body { font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0b0d10; color: #f3f5f8; }
      main { max-width: 28rem; padding: 2rem; border-radius: 1rem; background: #14181f; border: 1px solid #262d39; box-shadow: 0 12px 32px rgba(0, 0, 0, 0.35); }
      h1 { margin: 0 0 0.75rem; font-size: 1.15rem; font-weight: 600; }
      p { margin: 0; font-size: 0.925rem; line-height: 1.5; color: #a8b3c4; }
    </style>
  </head>
  <body>
    <main>
      <h1>${escapeHtml(title)}</h1>
      <p>${escapeHtml(input.message)}</p>
    </main>
    ${input.ok ? "<script>if (window.opener) { try { window.opener.postMessage({ type: 'b4-atlas-auth-complete' }, '*'); } catch {} }</script>" : ""}
  </body>
</html>`;
}

const makeCallbackHandler = Effect.gen(function* () {
  const auth = yield* AtlasAuth.AtlasAuth;
  return Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = requestUrl(request);
    const htmlResponse = (status: number, body: string) =>
      HttpServerResponse.text(body, {
        status,
        contentType: "text/html; charset=utf-8",
        headers: { "cache-control": "no-store" },
      });
    if (Option.isNone(url)) {
      return htmlResponse(
        400,
        renderCallbackPage({ ok: false, message: "Invalid callback request URL." }),
      );
    }
    const params = url.value.searchParams;
    const result = yield* auth
      .completeCallback({
        code: params.get("code"),
        state: params.get("state"),
        error: params.get("error"),
        errorDescription: params.get("error_description"),
      })
      .pipe(Effect.result);

    if (result._tag === "Failure") {
      return htmlResponse(400, renderCallbackPage({ ok: false, message: result.failure.message }));
    }
    return htmlResponse(
      200,
      renderCallbackPage({
        ok: true,
        message: "Atlas is now connected to B4 Code. You can close this tab and return to the app.",
      }),
    );
  });
});

/**
 * Serves a valid CIMD (Client ID Metadata Document) for Clerk OAuth 2.1 when this server is
 * reached over HTTPS, avoiding deprecated Dynamic Client Registration (DCR).
 */
const makeCimdHandler = Effect.succeed(
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = requestUrl(request);
    const origin = Option.isSome(url) ? url.value.origin : "http://127.0.0.1:3773";
    const document = {
      client_id: `${origin}${ATLAS_CIMD_DOCUMENT_PATH}`,
      client_name: "B4 Code",
      client_uri: origin,
      redirect_uris: [`${origin}${ATLAS_OAUTH_CALLBACK_PATH}`, ATLAS_LOOPBACK_CALLBACK_URI],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: "profile email",
    };
    return HttpServerResponse.jsonUnsafe(document, {
      status: 200,
      headers: {
        "cache-control": "public, max-age=300",
        "access-control-allow-origin": "*",
      },
    });
  }),
);

export const layer = Layer.mergeAll(
  Layer.unwrap(
    makeCallbackHandler.pipe(
      Effect.map((handler) => HttpRouter.add("GET", ATLAS_OAUTH_CALLBACK_PATH, handler)),
    ),
  ),
  Layer.unwrap(
    makeCimdHandler.pipe(
      Effect.map((handler) => HttpRouter.add("GET", ATLAS_CIMD_DOCUMENT_PATH, handler)),
    ),
  ),
);
