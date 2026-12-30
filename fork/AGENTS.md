# b4-code

This checkout is b4-code, Bruno's personal fork of T3 Code. It is a Personal Experiment: built outcome-first with minimal process. It gets more discipline than a disposable experiment because every change sits on top of a large upstream codebase that keeps moving.

Where things live:

- `fork/README.md` explains what the fork is and how to sync, deploy, and pair.
- `fork/TODO.md` is the build status. It tracks user-visible outcomes, not engineering tasks.
- The [Notion devlog](https://app.notion.com/p/3f0d5cfe81be80dba8d0e54ca07573b4) holds durable decisions, learnings, and dead ends.

## How this file relates to the root AGENTS.md

The root `AGENTS.md` is upstream's guide and stays the guide for the code itself: Effect services, the taste rules, verifying, dev servers, test data, and the three ways to hurt yourself. Follow it.

This file wins where the two conflict:

- **Bruno is the maintainer.** Read "we", "us", and "maintainers" in upstream's guide as Bruno.
- **Surfaces.** The fork runs as a server, and B4 Code (the fork's desktop build, client only) and the browser (desktop and mobile web) are its own clients. The native mobile apps (`apps/mobile` and `apps/mobile-nitro`) are out of scope for this fork—do not build or maintain native mobile UI parity; mobile access uses the web app in a mobile browser, so keep web UI responsive on narrow viewports. Server changes reach every connected client; UI changes land in B4 Code and the browser. Say which surface a change lands on. Providers in use are Claude, Codex, Antigravity, and Cursor. Other adapters don't need a decision.
- **Docs.** Fork knowledge goes in `fork/` or the devlog, never `docs/`. Changing upstream's docs only creates rebase conflicts.
- **Pull requests.** Nothing goes to `pingdotgg/t3code`. The fork ships by landing on `main`, not through pull requests.

## Keeping the fork rebaseable

`main` is `upstream/main` plus the fork's commits on top, and `node fork/b4.ts sync` rebases it. Every edited upstream line is a possible conflict on the next sync.

- Put fork-only code and tooling in `fork/` when it can live there.
- Branding and desktop identity live in `fork/branding.patch`, which `deploy` applies at build time. Never commit them to upstream files. See `fork/README.md` for regenerating the patch.
- When an upstream file must change, make the smallest edit that works. Prefer adding a new file and a one-line hook over rewriting shared code.
- Write the code to upstream's standard: strict types, its lint rules, focused tests for backend behavior. Fork code that fights upstream's conventions breaks on the next sync.
- When a sync conflicts, keep upstream's version and reapply the fork's intent on top of it. Record a conflict in the devlog only when it changed how the fork works.
- During a sync, check each fork feature against what upstream added. When upstream now covers one, in full or in part, name it in the sync report with how the two versions differ, and keep the fork's code in place until Bruno decides whether to drop it.

## Guardrails

- `~/.t3` belongs to the official app in every account. On the Mac it's Bruno's work setup. On the devbox, `oxperience` runs on it, and the copies under `bjardon` and `synora` are left from before b4-code. Never start a server against one or write to it.
- `~/.b4-code/userdata` is the live b4-code database, and each account has its own. Upstream's rules for `~/.t3/userdata` apply to it too: copying from it is fine, writing to it is not.
- `~/.b4-code/src` is the deploy clone. Never develop in it. `deploy` resets it hard.
- `~/.b4-code/desktop` and `~/Library/Application Support/b4code` belong to the installed B4 Code app.
- Never push to `upstream`.

## Build, run, verify

- Develop in a worktree with upstream's dev workflow (`vp i`, `vp run dev`). Worktree state stays in its own `.t3`. Started from a b4-code session, the dev server seeds it from a read-only copy of that server's database instead of `~/.t3`.
- Verify with upstream's rules: targeted `vp test run`, lint, and typecheck for the files you touched. For `fork/b4.ts`, typecheck it against `tsconfig.base.json` and run `vp lint fork/b4.ts`.
- Check every user-visible frontend change in the browser before reporting it done, and don't ask first. Seed the worktree's dev server with real data and drive the flow with `test-t3-app`. This overrides upstream's rule to ask before opening browsers.

## Machines

b4-code runs on four machines: the control plane, boatbox, playbox, and the Mac. Treat every server as production. Fleet installs b4-code on a machine the first time; after that, updates come only from these deploys.

Deploy everything with `cd ~/.b4-code/src && node fork/b4.ts deploy --all` from the control plane or the Mac. It deploys the others in the order below, wakes a stopped sandbox and leaves the stop to its idle window, skips a Mac that is asleep, and ends with the machine it runs on. It never stops a sandbox. From a session on either of those hosts, run it on the machine that hosts the session, so that one goes last. Worker sandboxes (`playbox`, `boatbox`) hold no `boat` key or outbound SSH access to the rest of the fleet, so they cannot run `deploy --all` directly; both hold a Linked Environment to `Control Plane` so agents there can delegate fleet deploys to it.

- **Control plane**: Linux, the always-on devbox. Its `control` account runs the server on port 3776, served at https://devbox.tail550a87.ts.net, reached with `ssh control@devbox`. It powers the sandboxes, holds the links to the others, and relays every client to them. Restarting it drops connections for a moment and leaves running turns alone. Its `boat.json`, `hub.json`, and `userdata/hub.sqlite` hold keys and private transcripts, so never print or copy them.
- **boatbox**: Linux, a boat.dev sandbox (Fleet's `machines/boatbox.md`). Its `synora` account runs the server on port 3775, deployed alone with `ssh synora@boatbox 'cd ~/.b4-code/src && node fork/b4.ts deploy'`. SSH fails while it's stopped. If you stop one by hand, use `boat stop --exact <id>`. A plain stop saves only files whose size or mtime changed and has twice restored `statev2.sqlite` malformed; `--exact` sticks for later stops and the deadline. Resume without `--ttl`, which replaces the lifetime it keeps for later resumes. If it stops during a deploy, deploy again.
- **playbox**: Linux, a boat.dev sandbox (Fleet's `machines/playbox.md`). Its `bjardon` account runs the server, served at https://playbox.tail550a87.ts.net and deployed alone with `ssh bjardon@playbox 'cd ~/.b4-code/src && node fork/b4.ts deploy'`. The same rules as boatbox apply.
- **Mac**: the server at `http://127.0.0.1:3780` (launchd agent `dev.b4code.server`, logs in `~/.b4-code/logs/service.log`) and the B4 Code client at `/Applications/B4 Code.app`. Deploy it alone with `cd ~/.b4-code/src && node fork/b4.ts deploy`, which also rebuilds B4 Code, quitting and reopening it, unless only server source or fork notes changed.

On the devbox, deploy only as `control`. `b4-code.service` is disabled there for `bjardon` and `synora`, and `deploy` runs `systemctl --user restart`, which would start the disabled unit again. The devbox also serves `oxperience`, the work profile on official T3 Code. Never act as that user.

## Wrap-up

Implement and verify freely, but ship only after Bruno accepts the work. "Ship it", or any request to wrap up, approves every step below. Run them in order without asking again, and stop to ask only when a step fails.

1. Verify the accepted user-visible behavior in proportion to the change.
2. Refresh `fork/TODO.md` so completed, partial, and unfinished outcomes stay accurate.
3. Commit with a `Co-Authored-By` trailer and land it on `main`. From a worktree, rebase onto `origin/main`, run `git push origin HEAD:main`, then fast-forward the main checkout if it is clean. Opening a pull request is not a completed wrap-up.
4. Deploy to every machine in [Machines](#machines) with `deploy --all`, and confirm each run ends with `b4: deploy <id> shipped <commit>` naming the commit you pushed. From a worker sandbox (`playbox` or `boatbox`), delegate the fleet deploy to `Control Plane` through Linked Environments (`t3_environment_links`, then `delegate_task` with `Control Plane`'s `environmentId`): ask it to run `cd ~/.b4-code/src && node fork/b4.ts deploy --all` (and `node fork/b4.ts deploy-result` after its own restart) and report each machine's `shipped <commit>` line and any skipped machine. When the sandbox restarts mid-deploy and resumes your turn, check `node fork/b4.ts deploy-result` locally and read the delegated `Control Plane` thread instead of starting a second deploy. From any host without a `Control Plane` link, skip `deploy --all`, finish step 6 if warranted, and tell Bruno the commit is ready to deploy from `control@devbox`; do not report the change as shipped until the fleet deploy finishes. Every `deploy` runs as a launchd or systemd job, logs to `~/.b4-code/logs/deploys/`, and waits for it. From a session on that server, stay in your turn while it waits: run it with your longest command timeout, or in the background and wait on it. The restart kills the command, and once the server is back it resumes your turn, as long as **Continue threads after restarts** is on (the default) and the thread isn't archived, snoozed, or waiting on you. If the wait ends first, run `cd ~/.b4-code/src && node fork/b4.ts deploy-result`, which waits on a running deploy or reports the last one. Each restart also interrupts the other agent turns on that server, which resume the same way.
5. When the server resumes your turn, run `cd ~/.b4-code/src && node fork/b4.ts deploy-result` instead of deploying again. It exits non-zero if the deploy failed, or if `origin/main` has moved past the commit it built, which happens when your deploy waited on one that was already running. Then deploy again. Shipped means the server on every running machine runs the change, and the report names any machine that was skipped.
6. Consider the devlog. Append only durable decisions, learnings, or dead ends, under `### YYYY-MM-DD — Title`, with a `<Agent Name> posting on behalf of Bruno` line. Don't repeat what Git history or `TODO.md` already record.

If any step is blocked, report the wrap-up as incomplete and name the blocker. Don't record the work as shipped. Don't add required review, branch protection, or other quality gates unless Bruno asks for them.
