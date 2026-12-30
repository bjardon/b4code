import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  buildCloudProjectInstructionChunks,
  buildCloudProjectInstructions,
  buildRuntimeInstructions,
} from "@t3tools/provider-core/server/runtimeInstructions";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as AtlasAuth from "./AtlasAuth.ts";
import * as AtlasMcpClient from "./AtlasMcpClient.ts";
import * as CloudProjectRuntime from "./CloudProjectRuntime.ts";
import * as CloudProjectStore from "./CloudProjectStore.ts";

const MCP_URL = "https://atlas.example.test/mcp";
const ISSUER = "https://clerk.example.test";
const AUTH_ENDPOINT = `${ISSUER}/oauth/authorize`;
const TOKEN_ENDPOINT = `${ISSUER}/oauth/token`;
const REGISTER_ENDPOINT = `${ISSUER}/oauth/register`;

function makeMockHttpClient(
  handler: (request: {
    readonly method: string;
    readonly url: string;
    readonly headers: Record<string, string>;
    readonly bodyText: string;
  }) => {
    readonly status: number;
    readonly headers?: Record<string, string>;
    readonly body: string;
  },
) {
  return Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        let bodyText = "";
        if (request.body._tag === "Uint8Array") {
          bodyText = new TextDecoder().decode(request.body.body);
        }
        const headers: Record<string, string> = {};
        for (const [key, value] of Object.entries(request.headers)) {
          if (typeof value === "string") headers[key.toLowerCase()] = value;
        }
        const res = handler({
          method: request.method,
          url: request.url,
          headers,
          bodyText,
        });
        return HttpClientResponse.fromWeb(
          request,
          new Response(res.body, {
            status: res.status,
            headers: { "content-type": "application/json", ...res.headers },
          }),
        );
      }),
    ),
  );
}

function makeTestLayers(httpLayer: Layer.Layer<HttpClient.HttpClient>) {
  return Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "b4-cloud-projects-test-" });
      const dbFile = path.join(baseDir, "cloud-projects.sqlite");
      const configLayer = ServerConfig.layerTest(baseDir, { prefix: "b4-cloud-test" }).pipe(
        Layer.provide(NodeServices.layer),
      );
      const envLayer = Layer.succeed(HostProcess.Environment, {});
      const storeLayer = CloudProjectStore.layer(dbFile).pipe(Layer.provide(envLayer));
      const secretLayer = ServerSecretStore.layer.pipe(
        Layer.provide(Layer.mergeAll(configLayer, NodeServices.layer, NodeCrypto.layer)),
      );
      const authLayer = AtlasAuth.layer.pipe(
        Layer.provide(
          Layer.mergeAll(storeLayer, secretLayer, httpLayer, NodeServices.layer, NodeCrypto.layer),
        ),
      );
      const clientLayer = AtlasMcpClient.layer.pipe(
        Layer.provide(Layer.mergeAll(storeLayer, authLayer, httpLayer)),
      );
      const runtimeLayer = CloudProjectRuntime.layer.pipe(
        Layer.provide(
          Layer.mergeAll(configLayer, storeLayer, authLayer, clientLayer, NodeServices.layer),
        ),
      );
      return Layer.mergeAll(
        configLayer,
        storeLayer,
        secretLayer,
        authLayer,
        clientLayer,
        runtimeLayer,
        NodeServices.layer,
      );
    }),
  ).pipe(Layer.provide(NodeServices.layer));
}

describe("AtlasAuth (OAuth 2.1 without DCR)", () => {
  it.effect(
    "refuses sign-in without DCR when clientId is unconfigured, and completes PKCE S256 with static or CIMD clientId",
    () => {
      let dcrCalled = false;
      let tokenBody = "";
      const httpLayer = makeMockHttpClient(({ method, url, bodyText }) => {
        if (url === REGISTER_ENDPOINT) {
          dcrCalled = true;
          return { status: 500, body: JSON.stringify({ error: "dcr_deprecated" }) };
        }
        if (url === "https://atlas.example.test/.well-known/oauth-protected-resource/mcp") {
          return {
            status: 200,
            body: JSON.stringify({
              resource: MCP_URL,
              authorization_servers: [ISSUER],
              scopes_supported: ["profile", "email"],
            }),
          };
        }
        if (url === `${ISSUER}/.well-known/oauth-authorization-server`) {
          return {
            status: 200,
            body: JSON.stringify({
              issuer: ISSUER,
              authorization_endpoint: AUTH_ENDPOINT,
              token_endpoint: TOKEN_ENDPOINT,
              registration_endpoint: REGISTER_ENDPOINT,
              code_challenge_methods_supported: ["S256"],
              client_id_metadata_document_supported: true,
            }),
          };
        }
        if (method === "POST" && url === TOKEN_ENDPOINT) {
          tokenBody = bodyText;
          return {
            status: 200,
            body: JSON.stringify({
              access_token: "atlas_access_1",
              refresh_token: "atlas_refresh_1",
              expires_in: 3600,
            }),
          };
        }
        return { status: 404, body: "{}" };
      });

      return Effect.gen(function* () {
        const store = yield* CloudProjectStore.CloudProjectStore;
        const auth = yield* AtlasAuth.AtlasAuth;

        yield* store.saveConfig({ mcpUrl: MCP_URL, clientId: null });
        const unconfigured = yield* auth.start().pipe(Effect.result);
        expect(unconfigured._tag).toBe("Failure");
        if (unconfigured._tag === "Failure") {
          expect(unconfigured.failure.code).toBe("UNCONFIGURED");
        }
        expect(dcrCalled).toBe(false);

        const cimdClientId = "https://devbox.example.test/.well-known/b4-atlas-client.json";
        yield* store.saveConfig({
          mcpUrl: MCP_URL,
          clientId: cimdClientId,
          redirectUri: "https://devbox.example.test/api/cloud-projects/oauth/callback",
        });

        const started = yield* auth.start();
        const authUrl = new URL(started.authorizationUrl);
        expect(authUrl.origin + authUrl.pathname).toBe(AUTH_ENDPOINT);
        expect(authUrl.searchParams.get("client_id")).toBe(cimdClientId);
        expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
        expect(authUrl.searchParams.get("scope")).toBe("profile email");
        expect(authUrl.searchParams.get("resource")).toBe(MCP_URL);
        expect(started.usesServerCallback).toBe(true);
        expect(dcrCalled).toBe(false);

        const state = authUrl.searchParams.get("state")!;
        yield* auth.completeCallback({
          code: "auth_code_123",
          state,
          error: null,
          errorDescription: null,
        });

        expect(yield* auth.authState).toBe("signed_in");
        expect(yield* auth.accessToken()).toBe("atlas_access_1");
        expect(tokenBody).toContain("grant_type=authorization_code");
        expect(tokenBody).toContain("code=auth_code_123");
        expect(tokenBody).toContain("code_verifier=");
        expect(dcrCalled).toBe(false);
      }).pipe(Effect.provide(makeTestLayers(httpLayer)), Effect.scoped);
    },
  );
});

describe("AtlasMcpClient & CloudProjectRuntime", () => {
  it.effect(
    "uses cheap list_projects updatedAt staleness check before runs and refreshes only when changed",
    () => {
      let getProjectCalls = 0;
      let remoteUpdatedAt = 1000;
      let remoteInstructions = "Initial instructions";

      const httpLayer = makeMockHttpClient(({ method, url, headers, bodyText }) => {
        if (url === "https://atlas.example.test/.well-known/oauth-protected-resource/mcp") {
          return {
            status: 200,
            body: JSON.stringify({
              resource: MCP_URL,
              authorization_servers: [ISSUER],
              scopes_supported: ["profile", "email"],
            }),
          };
        }
        if (url === `${ISSUER}/.well-known/oauth-authorization-server`) {
          return {
            status: 200,
            body: JSON.stringify({
              issuer: ISSUER,
              authorization_endpoint: AUTH_ENDPOINT,
              token_endpoint: TOKEN_ENDPOINT,
              client_id_metadata_document_supported: true,
            }),
          };
        }
        if (method === "POST" && url === TOKEN_ENDPOINT) {
          return {
            status: 200,
            body: JSON.stringify({
              access_token: "atlas_tok_ok",
              refresh_token: "atlas_ref_ok",
              expires_in: 3600,
            }),
          };
        }
        if (method === "POST" && url === MCP_URL) {
          expect(headers.authorization).toBe("Bearer atlas_tok_ok");
          expect(headers.accept).toContain("text/event-stream");
          const rpc = JSON.parse(bodyText) as {
            id: number;
            params: { name: string; arguments: Record<string, unknown> };
          };
          if (rpc.params.name === "list_projects") {
            return {
              status: 200,
              headers: { "content-type": "text/event-stream" },
              body: `event: message\ndata: ${JSON.stringify({
                jsonrpc: "2.0",
                id: rpc.id,
                result: {
                  structuredContent: {
                    projects: [
                      {
                        id: "atlas_proj_1",
                        name: "Home Renovation",
                        description: "Kitchen planning",
                        role: "owner",
                        pointerCount: 1,
                        memberCount: 1,
                        createdAt: 900,
                        updatedAt: remoteUpdatedAt,
                      },
                    ],
                  },
                },
              })}\n\n`,
            };
          }
          if (rpc.params.name === "get_project") {
            getProjectCalls += 1;
            return {
              status: 200,
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: rpc.id,
                result: {
                  structuredContent: {
                    id: "atlas_proj_1",
                    name: "Home Renovation",
                    description: "Kitchen planning",
                    instructions: remoteInstructions,
                    role: "owner",
                    createdBy: "user_1",
                    createdAt: 900,
                    updatedAt: remoteUpdatedAt,
                    pointers: [
                      {
                        id: "ptr_1",
                        projectId: "atlas_proj_1",
                        tool: "notion",
                        label: "Master Hub",
                        ref: "https://notion.so/master",
                        hint: "Read first",
                        sortOrder: 0,
                        createdAt: 900,
                        updatedAt: remoteUpdatedAt,
                      },
                    ],
                    members: [
                      {
                        userId: "user_1",
                        role: "owner",
                        addedBy: "user_1",
                        addedAt: 900,
                        email: "bruno@example.com",
                        name: "Bruno",
                      },
                    ],
                  },
                },
              }),
            };
          }
        }
        return { status: 404, body: "{}" };
      });

      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const store = yield* CloudProjectStore.CloudProjectStore;
        const auth = yield* AtlasAuth.AtlasAuth;
        const runtime = yield* CloudProjectRuntime.CloudProjectRuntime;

        yield* store.saveConfig({
          mcpUrl: MCP_URL,
          clientId: "clerk_public_client_1",
        });
        const started = yield* auth.start();
        const state = new URL(started.authorizationUrl).searchParams.get("state")!;
        yield* auth.completeCallback({ code: "c1", state, error: null, errorDescription: null });

        const localProjectId = ProjectId.make("project:cloud-local-1");
        yield* store.upsertSummary({
          summary: {
            id: "atlas_proj_1",
            name: "Home Renovation",
            description: "Kitchen planning",
            role: "owner",
            pointerCount: 1,
            memberCount: 1,
            createdAt: 900,
            updatedAt: 1000,
          },
          localProjectId,
          workspaceRoot: runtime.scratchDirectoryFor("atlas_proj_1"),
        });

        const first = yield* runtime.resolveRunContext(localProjectId);
        expect(Option.isSome(first)).toBe(true);
        expect(Option.getOrThrow(first).instructions).toBe("Initial instructions");
        expect(getProjectCalls).toBe(1);
        expect(yield* fs.exists(runtime.scratchDirectoryFor("atlas_proj_1"))).toBe(true);

        const second = yield* runtime.resolveRunContext(localProjectId);
        expect(Option.isSome(second)).toBe(true);
        expect(getProjectCalls).toBe(1);

        remoteUpdatedAt = 2000;
        remoteInstructions = "Updated instructions from Atlas";
        const third = yield* runtime.resolveRunContext(localProjectId);
        expect(Option.isSome(third)).toBe(true);
        expect(Option.getOrThrow(third).instructions).toBe("Updated instructions from Atlas");
        expect(getProjectCalls).toBe(2);

        const atlasServer = yield* runtime.atlasMcpServerForProject(localProjectId);
        expect(Option.isSome(atlasServer)).toBe(true);
        expect(Option.getOrThrow(atlasServer).name).toBe("atlas");
        const noneServer = yield* runtime.atlasMcpServerForProject(
          ProjectId.make("project:code-1"),
        );
        expect(Option.isNone(noneServer)).toBe(true);
      }).pipe(Effect.provide(makeTestLayers(httpLayer)), Effect.scoped);
    },
  );
});

describe("Cloud Project runtime instructions", () => {
  it("injects non-coding conversational posture, omits PR linking, and chunks cleanly for Codex", () => {
    const cloudProject = {
      cloudProjectId: "atlas_proj_99",
      name: "Family Trip",
      description: "Summer itinerary",
      instructions: "Plan carefully with budget and transit constraints.\n".repeat(120),
      pointers: [
        {
          id: "p1",
          tool: "notion",
          label: "Itinerary Doc",
          ref: "https://notion.so/trip",
          hint: "Source of truth",
        },
      ],
      updatedAt: 1735450000000,
    };

    const block = buildCloudProjectInstructions({ cloudProject });
    expect(block).toContain('name="Family Trip"');
    expect(block).toContain("non-code Cloud Project backed by Atlas");
    expect(block).toContain("never run git commands");
    expect(block).toContain("[notion] Itinerary Doc: https://notion.so/trip (Source of truth)");

    const full = buildRuntimeInstructions({
      harness: "Claude Code",
      runtimePolicy: { cwd: "/hidden/cloud-projects/atlas_proj_99", cloudProject },
    });
    expect(full).toContain("<cloud_project ");
    expect(full).not.toContain("<pull_request_linking>");

    const chunks = buildCloudProjectInstructionChunks({ cloudProject }, 1200);
    expect(chunks.length).toBeGreaterThan(2);
    const encoder = new TextEncoder();
    for (const chunk of chunks) {
      expect(encoder.encode(chunk).length).toBeLessThanOrEqual(1200);
    }
    expect(chunks.join("\n")).toContain("[notion] Itinerary Doc");
  });
});
