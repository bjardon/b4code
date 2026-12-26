import {
  DEFAULT_SERVER_SETTINGS,
  ServerSettings,
  ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { mergeShared } from "./HubSettings.ts";

const encode = Schema.encodeSync(Schema.toCodecJson(ServerSettings));
const decodePatch = Schema.decodeUnknownSync(Schema.toCodecJson(ServerSettingsPatch));
const settings = (patch: Partial<typeof DEFAULT_SERVER_SETTINGS>) =>
  Object.fromEntries(Object.entries(Object(encode({ ...DEFAULT_SERVER_SETTINGS, ...patch }))));

describe("shared settings", () => {
  it("adopts what a machine had before the first sync, then lets the hub win", () => {
    const hub = settings({});
    const node = settings({ branchNamePrefix: "me/", workflowsEnabled: true });
    const first = mergeShared(hub, node);
    expect(first.toHub).toMatchObject({ branchNamePrefix: "me/" });
    expect(first.toNode).toEqual({});

    const second = mergeShared(settings({ branchNamePrefix: "hub/" }), node, first.agreed);
    expect(second.toNode).toMatchObject({ branchNamePrefix: "hub/" });
    expect(second.toHub).not.toHaveProperty("branchNamePrefix");
    // What is sent has to be a patch the other side accepts.
    expect(() => decodePatch(second.toNode)).not.toThrow();
  });
});
