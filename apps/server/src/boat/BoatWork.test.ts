// oxlint-disable effecttsgo/node-builtin-import -- Runs the move scripts against real git repositories.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";

import {
  BUNDLE_SCRIPT,
  ENV_FILES_SCRIPT,
  FIND_OR_CLONE_SCRIPT,
  HAVES_SCRIPT,
  RECEIVE_SCRIPT,
  RECORD_SCRIPT,
  WORKTREE_SCRIPT,
  cloneUrl,
  movedThreadPrompt,
  sandboxModelSelection,
  writeMissingFilesScript,
} from "./BoatWork.ts";
import { commandLine } from "../hub/HubMachines.ts";

const sh = (cwd: string, command: string, args: ReadonlyArray<string>, input?: string) =>
  NodeChildProcess.execFileSync(command, args, {
    cwd,
    encoding: "utf8",
    ...(input === undefined ? {} : { input }),
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
    },
  }).trimEnd();

function tempDir() {
  return NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "b4-boat-"));
}

/** Runs the move as `moveThread` does, each script the way it runs on its machine. */
function move(source: string, target: string, worktree: string) {
  const run = (script: string, args: ReadonlyArray<string>) =>
    sh(NodeOS.tmpdir(), "bash", ["-s", "--", ...args], script);
  const [head = "", wip = "", branch = ""] = run(RECORD_SCRIPT, [source]).split("\n");
  const id = wip.slice(0, 10);
  const haves = run(HAVES_SCRIPT, [target]).split("\n");
  const bundle = NodePath.join(NodePath.dirname(source), "bundle");
  const send = commandLine({}, BUNDLE_SCRIPT, [source, id, ...haves]);
  const receive = commandLine({}, RECEIVE_SCRIPT, [target, id]);
  sh(NodeOS.tmpdir(), "bash", ["-c", `set -o pipefail; ${send} | tee '${bundle}' | ${receive}`]);
  return {
    branch: run(WORKTREE_SCRIPT, [target, worktree, branch, id]),
    head,
    id,
    bundleBytes: NodeFS.statSync(bundle).size,
  };
}

describe("moving a checkout", () => {
  it("lands the branch with its staged, unstaged, untracked, and deleted files as they were", () => {
    const root = tempDir();
    const local = NodePath.join(root, "local");
    const remote = NodePath.join(root, "remote");
    NodeFS.mkdirSync(local);
    sh(local, "git", ["init", "--quiet", "--initial-branch=main"]);
    NodeFS.writeFileSync(NodePath.join(local, "kept.txt"), "one\n");
    NodeFS.writeFileSync(NodePath.join(local, "gone.txt"), "bye\n");
    NodeFS.writeFileSync(NodePath.join(local, "known.bin"), NodeCrypto.randomBytes(50_000));
    sh(local, "git", ["add", "."]);
    sh(local, "git", ["commit", "--quiet", "-m", "base"]);
    sh(root, "git", ["clone", "--quiet", local, remote]);
    sh(local, "git", ["checkout", "--quiet", "-b", "feature"]);
    NodeFS.writeFileSync(NodePath.join(local, "kept.txt"), "one\nstaged\n");
    NodeFS.writeFileSync(NodePath.join(local, ".gitignore"), "ignored.txt\n");
    NodeFS.writeFileSync(NodePath.join(local, "ignored.txt"), "forced\n");
    sh(local, "git", ["add", "kept.txt"]);
    sh(local, "git", ["add", "--force", "ignored.txt"]);
    NodeFS.writeFileSync(NodePath.join(local, "kept.txt"), "one\ntwo\n");
    NodeFS.rmSync(NodePath.join(local, "gone.txt"));
    NodeFS.writeFileSync(NodePath.join(local, "new.txt"), "fresh\n");
    const statusBefore = sh(local, "git", ["status", "--porcelain"]);

    const worktree = NodePath.join(root, "worktrees", "feature");
    const { branch, bundleBytes } = move(local, remote, worktree);

    expect(branch).toBe("feature");
    expect(sh(local, "git", ["status", "--porcelain"])).toBe(statusBefore);
    expect(sh(worktree, "git", ["status", "--porcelain"])).toBe(statusBefore);
    expect(sh(worktree, "git", ["show", ":kept.txt"])).toBe("one\nstaged");
    expect(NodeFS.readFileSync(NodePath.join(worktree, "kept.txt"), "utf8")).toBe("one\ntwo\n");
    expect(bundleBytes).toBeLessThan(10_000);
    for (const checkout of [local, remote]) {
      expect(sh(checkout, "git", ["for-each-ref", "refs/b4"])).toBe("");
    }
  });

  it("keeps a sandbox branch that has moved on, under a new name", () => {
    const root = tempDir();
    const local = NodePath.join(root, "local");
    const remote = NodePath.join(root, "remote");
    NodeFS.mkdirSync(local);
    sh(local, "git", ["init", "--quiet", "--initial-branch=main"]);
    NodeFS.writeFileSync(NodePath.join(local, "a.txt"), "a\n");
    sh(local, "git", ["add", "."]);
    sh(local, "git", ["commit", "--quiet", "-m", "base"]);
    sh(root, "git", ["clone", "--quiet", local, remote]);
    sh(remote, "git", ["checkout", "--quiet", "-b", "feature"]);
    sh(remote, "git", ["commit", "--quiet", "--allow-empty", "-m", "sandbox work"]);
    sh(remote, "git", ["checkout", "--quiet", "main"]);
    const sandboxTip = sh(remote, "git", ["rev-parse", "feature"]);
    sh(local, "git", ["checkout", "--quiet", "-b", "feature"]);
    sh(local, "git", ["commit", "--quiet", "--allow-empty", "-m", "mac work"]);

    const { branch, id, head } = move(local, remote, NodePath.join(root, "wt"));

    expect(branch).toBe(`feature-moved-${id}`);
    expect(sh(remote, "git", ["rev-parse", "feature"])).toBe(sandboxTip);
    expect(sh(remote, "git", ["rev-parse", branch])).toBe(head);
  });

  it("reads the ignored env files of a checkout, odd names included", () => {
    const root = tempDir();
    sh(root, "git", ["init", "--quiet"]);
    NodeFS.writeFileSync(NodePath.join(root, ".gitignore"), ".env*\nsecrets.txt\n");
    NodeFS.mkdirSync(NodePath.join(root, "a b"));
    NodeFS.writeFileSync(NodePath.join(root, "a b/.env.local"), "X='1'\n");
    NodeFS.writeFileSync(NodePath.join(root, "secrets.txt"), "no");
    const decode = (text: string) => Buffer.from(text, "base64").toString();
    const listed = sh(root, "bash", ["-s", "--", root], ENV_FILES_SCRIPT);
    expect(listed.split("\n").map((line) => line.split(" ").map(decode))).toEqual([
      ["a b/.env.local", "X='1'\n"],
    ]);
  });

  it("copies only files the target lacks", () => {
    const root = tempDir();
    NodeFS.mkdirSync(NodePath.join(root, "apps"));
    NodeFS.writeFileSync(NodePath.join(root, ".env"), "KEEP=theirs\n");
    const encode = (text: string) => Buffer.from(text).toString("base64");
    const written = sh(
      root,
      "bash",
      ["-s", "--", root],
      writeMissingFilesScript([
        { path: ".env", base64: encode("KEEP=ours\n") },
        { path: "apps/web/.env.local", base64: encode("A='b c'\n") },
      ]),
    );

    expect(written).toBe("apps/web/.env.local");
    expect(NodeFS.readFileSync(NodePath.join(root, ".env"), "utf8")).toBe("KEEP=theirs\n");
    expect(NodeFS.readFileSync(NodePath.join(root, "apps/web/.env.local"), "utf8")).toBe(
      "A='b c'\n",
    );
    expect(NodeFS.statSync(NodePath.join(root, "apps/web/.env.local")).mode & 0o777).toBe(0o600);
  });
});

describe("setting up a project", () => {
  it("uses the repository's own checkout, and clones beside another of the same name", () => {
    const home = tempDir();
    const origins = ["mine", "theirs"].map((owner) => {
      const origin = NodePath.join(home, owner, "app.git");
      sh(home, "git", ["init", "--quiet", "--bare", origin]);
      return origin;
    });
    const setUp = (url = "", ...known: ReadonlyArray<string>) =>
      sh(
        home,
        "env",
        [`HOME=${home}`, "bash", "-s", "--", url, "app", ...known],
        FIND_OR_CLONE_SCRIPT,
      ).split("\n");
    const [mine, theirs] = origins;
    const first = NodePath.join(home, "projects/app");
    expect(setUp(mine)).toEqual(["cloned", first]);
    expect(setUp(theirs)).toEqual(["cloned", `${first}-2`]);
    expect(setUp(mine)).toEqual(["existing", first]);
    expect(setUp(`${theirs}/`)).toEqual(["existing", `${first}-2`]);
    // A fork's checkout knows the public repository too, but sending to it is not the same.
    const project = NodePath.join(home, "elsewhere");
    sh(home, "git", ["clone", "--quiet", origins[1] ?? "", project]);
    sh(project, "git", ["remote", "add", "upstream", mine ?? ""]);
    expect(setUp(mine, project)).toEqual(["existing", first]);
    expect(setUp(theirs, "/gone", project)).toEqual(["existing", project]);
  });
});

describe("cloneUrl", () => {
  it.each([
    ["git@github.com:bjardon/b4code.git", "https://github.com/bjardon/b4code.git"],
    ["ssh://git@github.com/bjardon/b4code", "https://github.com/bjardon/b4code.git"],
    ["https://github.com/bjardon/b4code.git", "https://github.com/bjardon/b4code.git"],
    ["git@gitlab.com:a/b.git", "git@gitlab.com:a/b.git"],
    ["https://someone:token@github.com/a/b.git", "https://github.com/a/b.git"],
  ])("%s", (remote, expected) => {
    expect(cloneUrl(remote)).toBe(expected);
  });
});

describe("movedThreadPrompt", () => {
  it("keeps the newest messages and says how many it left out", () => {
    const prompt = movedThreadPrompt({
      title: "Fix it",
      fromLabel: "Mac",
      branch: "feature",
      setupNote: null,
      messages: [
        { role: "user", text: "old ".repeat(20_000) },
        { role: "system", text: "hidden" },
        { role: "user", text: "newest ask" },
        { role: "assistant", text: "newest answer" },
      ],
    });

    expect(prompt).toContain("(the 1 earliest messages left out)");
    expect(prompt).toContain("### User\n\nnewest ask");
    expect(prompt).not.toContain("hidden");
    expect(prompt).not.toContain("old old");
  });
});

describe("sandboxModelSelection", () => {
  const provider = (id: string, models: ReadonlyArray<string>, canRunChildTask = true) =>
    ({
      providerInstanceId: id,
      driverKind: id,
      displayName: null,
      models: models.map((model) => ({ id: model })),
      canRunChildTask,
      canRunCrossProviderChildTask: true,
      constraints: [],
    }) as never;
  const current = { instanceId: "codex", model: "gpt-6" } as never;

  it.each([
    ["keeps the same instance and model", [provider("codex", ["x", "gpt-6"])], "codex/gpt-6"],
    ["takes the instance's first model", [provider("codex", ["x"])], "codex/x"],
    [
      "falls back to a provider that can run tasks",
      [provider("cursor", ["c"], false), provider("claude", ["opus"])],
      "claude/opus",
    ],
    ["has nothing to run", [provider("cursor", ["c"], false)], null],
  ] as const)("%s", (_name, providers, expected) => {
    const picked = sandboxModelSelection(current, providers);
    expect(picked === null ? null : `${picked.instanceId}/${picked.model}`).toBe(expected);
  });
});
