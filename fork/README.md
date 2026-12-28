# b4-code

b4-code is Bruno's fork of [T3 Code](https://github.com/pingdotgg/t3code). It runs as a personal server next to the official app, which stays on the upstream release for work.

Build status lives in [TODO.md](TODO.md). Decisions, learnings, and dead ends live in the [devlog](https://app.notion.com/p/3f0d5cfe81be80dba8d0e54ca07573b4).

## Branches

`main` is upstream's `main` plus the fork's commits on top. Upstream never touches `fork/`, so keep fork tooling here and keep edits to upstream files small. Every edited upstream line can conflict on the next rebase.

To pull in upstream, run this from a development checkout with `main` checked out and clean:

```sh
node fork/b4.ts sync
```

It rebases `main` onto `upstream/main` and force-pushes it with a lease.

## Branding

The B4 Code name and the desktop app's identity live in `branding.patch`, not in commits to upstream files. `main` keeps upstream's code and tests, and `deploy` applies the patch in the deploy clone before building. The patch covers the web app's name and title, plus the desktop app's name, bundle id (`dev.b4code.desktop`), URL schemes (`b4code`), Electron profile (`b4code`), and data home (`~/.b4-code/desktop`).

The icon lives in `icons/`. `deploy` copies one rendered set over upstream's macOS icon, favicons, and splash logo, picked by `APP_ICON` in `b4.ts`. `sticker` is live and `terminal` is a spare. After editing an icon SVG, run `node fork/icons/render.ts <name>` on a Mac with Chrome and ImageMagick, and commit the output.

When a sync moves the lines it touches, `deploy` stops at `git apply`. Apply the old patch by hand in a development checkout, fix the conflicts, and regenerate it with `git diff > fork/branding.patch`.

## Running the server

The server runs from a dedicated clone at `~/.b4-code/src` and keeps its data in `~/.b4-code/userdata`. It never reads `~/.t3`, which belongs to the official app. Development worktrees stay separate, so switching branches never changes the running server.

First-time setup on a machine with Node 24 or newer to run `b4.ts`, `vp`, and the provider CLIs on `PATH`. On macOS, `deploy` also builds the desktop app, which needs the Xcode command line tools and Rust with the host's target (`brew install rustup`, then `rustup default stable`).

```sh
git clone https://github.com/bjardon/b4code.git ~/.b4-code/src
cd ~/.b4-code/src
node fork/b4.ts signing   # macOS only
node fork/b4.ts deploy
node fork/b4.ts service
node fork/b4.ts pair
```

`deploy` resets the clone to `origin/main`, applies `branding.patch`, installs dependencies, builds the server and web client, rewrites and restarts the service, and waits for the server to answer. It refuses to run from any other checkout because the reset discards local changes. Every deploy, over SSH, from a terminal, or from a session on this server, runs as a launchd or systemd job (`dev.b4code.deploy` or `b4-code-deploy`) and `deploy` waits for it, printing the log as it goes unless a session started it. The job belongs to no session, so the restart, which kills a session and everything its provider started, can't kill it, and closing the terminal or SSH connection doesn't either. Only one job can hold the label, so a second `deploy` waits on the running one instead of starting another, then deploys again if `origin/main` moved past what that one built. Any deploy does the same when a push lands during its build, so it ends with `shipped <commit>` only once that commit is the tip of `origin/main`. Each run keeps its log and result in `~/.b4-code/logs/deploys/`, named by its id; the last 10 stay. An agent still waiting when the restart hits gets its turn resumed by the server (**Continue threads after restarts** in Settings) and reads the outcome with `node fork/b4.ts deploy-result`, which waits on a running deploy or reports the last one, and exits non-zero when it failed or when `origin/main` has moved past what it built or can't be read. `deploy-result <id>` reports one run the same way.

`deploy --all` deploys the whole fleet from the control plane or the Mac: the control plane, boatbox, playbox, and the Mac over SSH, with the machine you run it on last. It wakes a stopped sandbox, deploys, and leaves the stop to the sandbox's own idle window. It skips a Mac that doesn't answer and says so. Worker sandboxes (`playbox`, `boatbox`) have no fleet SSH access, so run `deploy --all` from the control plane when developing there. The machine list is `FLEET` in `b4.ts`.

The repo is public and the deploy clone only fetches, so HTTPS needs no credentials or github.com SSH host key. An SSH clone works too.

On Linux, `deploy` gives Node a 4096 MB heap for the install and build, because `vp i` runs out of memory under the default heap on a 7 GiB machine. A `--max-old-space-size` already in `NODE_OPTIONS` wins. The web build's peak is near 5 GB of native memory, which no heap flag caps. On an 8 GB boat sandbox that fits, except in the minutes after a resume, when the kernel can't reclaim memory fast enough and kills the build. When the deploy job's cgroup records an OOM kill, `deploy` waits a minute and builds again, up to three tries.

Several accounts can share a Linux machine. Each one has its own `~/.b4-code`, systemd user unit, and `service.json`, so give each its own `B4_PORT` the first time it runs `service`. The devbox runs the control plane as `control` on 3776. Two boat.dev sandboxes run b4-code: playbox runs `bjardon`, and boatbox runs `synora` on 3775. The devbox units for `bjardon` and `synora` are disabled. Don't deploy to those two, because `deploy` restarts the unit and would start it again.

On macOS, `deploy` also builds the B4 Code desktop app and installs it to `/Applications`. It quits a running copy first and reopens it afterward. B4 Code bundles its own client and a copy of the server's build, so `deploy` keeps the installed app only when every change since the app's build is under `apps/server/src/` or a Markdown file in `fork/`. Anything else rebuilds it, `b4.ts` included, since it picks the icon. `~/.b4-code/build.json` records the commit the app was built from. B4 Code is a client only. Its local environment starts off, so it runs no server of its own. Connect it to this server with `pair`. It stays separate from the official T3 Code app, which keeps working for the work setup.

`signing` creates a self-signed code-signing identity, "b4code local", in the login keychain, and `deploy` signs B4 Code with it. Run it once per Mac, before the first deploy. A local build has no quarantine flag, so Gatekeeper opens it without a prompt either way. The identity matters for the keychain: macOS ties "Always Allow" to the app's signature, and an ad-hoc signature changes with every build, so B4 Code would prompt for its own keychain item after each deploy. The certificate stays untrusted, and `codesign` doesn't need it trusted. Without the identity, `deploy` falls back to ad-hoc signing.

`service` writes a launchd agent on macOS or a systemd user unit on Linux. The service runs its own Node from `~/.b4-code/node`, which `deploy` downloads from nodejs.org at the exact version in `package.json`'s `engines.node`, so upstream syncs set the version and Homebrew upgrades can't delete it. The saved `PATH` doesn't change, so agents in threads get the same `node` as your terminal. `service` saves the port, host, and its shell's `PATH` in `~/.b4-code/service.json`, and `deploy` rewrites the service from that file, so changes to the service definition reach every machine. Later `service` runs keep the saved port and host unless `B4_PORT` or `B4_HOST` is set. Rerun `service` after changing `B4_PORT`, `B4_HOST`, or `B4_HOME`, or when the service needs a new `PATH`. The launchd agent raises the open-file limit from launchd's 256, which the server's file watchers exhaust. On Linux, the unit only survives logout with lingering enabled (`loginctl enable-linger`).

`doctor` checks a machine when a client says its server didn't answer: the saved settings, whether the installed service matches them, the pinned Node against the one the last deploy built with, the provider CLIs on its `PATH`, the launchd job or systemd unit, whether the running server is on the pinned Node, the server's answer, and the last errors in its log. It only reads, runs from the deploy clone, and exits non-zero on a failure. `doctor --all` also checks the rest of the fleet over SSH, ends each machine with a line naming it, and fails if any fails. It asks boat for each sandbox's state first and only warns when one is stopped or the Mac is asleep, since SSH can't reach them then. It reads boat with the key in `boat.json`, so the control plane doesn't need the boat CLI.

`pair` prints a one-time link. Paste it into **Settings → Connections → Add environment** in the desktop app, or open it in a browser to use the fork's own web UI.

| Variable  | Default      | Use                                  |
| --------- | ------------ | ------------------------------------ |
| `B4_HOME` | `~/.b4-code` | Data directory and deploy clone root |
| `B4_PORT` | `3780`       | HTTP and WebSocket port              |
| `B4_HOST` | `127.0.0.1`  | Bind address, such as a tailnet IP   |

## The control plane: one pairing for the whole fleet

The control plane is the `control` server on the devbox, which is always on. Pair a device with it once and every machine it links appears there, reached through it. Your phone and the Mac then show the same fleet. The code lives in `apps/server/src/hub/`.

Set it up on the machine that should be the control plane, after linking it to the others with full access (**Settings → Connections**, or `environment link`):

```sh
cd ~/.b4-code/src
node fork/b4.ts hub on
node fork/b4.ts hub add "MacBook Air" --url https://<mac>.<tailnet>.ts.net --ssh <user>@<mac>
node fork/b4.ts deploy
```

`hub on` writes `~/.b4-code/hub.json`. `hub add` names a machine that isn't a boat sandbox and how to run git there, which moving work needs. Sandboxes come from `boat.json`. `hub off` and `hub remove <label>` undo them. `on` and `off` apply at the next restart, and machines apply at once. What the control plane saves is in `~/.b4-code/userdata/hub.sqlite`. Deleting that file loses queued actions, saved transcripts, and the synced workspace, but no thread.

What it does:

- **Passes connections through.** `/hub/e/<environment id>/` on the control plane is that machine's server, behind the control plane's own sign-in. A device with an access level below full gets no more there than it has on the control plane. Terminals, files, and B4 Code's own browser panel work the same way. A link to a dev server's port opens the machine's own Tailscale address instead, so it needs a device on the tailnet, and webhooks go there too. Restarting the control plane only drops connections. Turns run on the machines, and clients reconnect.
- **Keeps the Mac local.** B4 Code on the Mac adds the direct `127.0.0.1:3780` route by itself and prefers it, so the Mac keeps working when the control plane is down or there is no network at all. Direct routes you saved before stay as fallbacks.
- **Answers for sleeping machines.** It saves each machine's thread list, settings, scheduled tasks, and the 50 newest transcripts as they change, and once more before a sandbox stops. It also saves the first 100 branches the picker lists for each project when the machine connects and before it stops, because a thread in a new worktree needs a base branch before it can queue. While the machine sleeps you read those. Anything it hasn't saved, such as a file, says the machine is asleep.
- **Queues what you send.** A message or a new thread wakes a sandbox and runs once it answers. For the Mac it waits until the Mac connects. The environment's page lists what is waiting, with Cancel, and Retry when a machine refused it. Pinning, settling, and renaming queue without a wake. Queued messages, threads, and settings survive a restart of the control plane. An edit to a project or a scheduled task wakes a sandbox too, but waits only as long as the window that made it stays open, so its secrets never reach the disk. Files wake a sandbox but can't wait for the Mac.
- **Syncs the workspace.** Theme, sidebar layout, saved views, client settings, and pinned environments follow you between devices, and environments sit in the control plane's order. The last edit wins, and a device that joins takes what is already shared. Notifications, microphones, browser profiles, telemetry, whether an environment is on, and which threads you've read stay on each device.
- **Syncs server settings.** Model order and hidden models, default and fallback models, snooze presets, and Labs switches are the same everywhere (`SHARED_SETTINGS` in `HubSettings.ts`). Change them on any machine. Names, icons, folders, providers, and keys stay where they are. So does **Delete old tool calls**, because sharing it would delete history on machines you didn't choose.
- **Lets you remove a machine from one device.** It stays removed there. The control plane's environment page lists it under **Not on this device** with **Add back**.
- **Renews its links.** A link lasts 30 days and renews itself while the machine is reachable. When one expired or was revoked, the control plane pairs again over SSH.
- **Wakes sandboxes for scheduled work.** It starts a sleeping sandbox two and a half minutes before a scheduled task is due, or as soon as it can when it missed that. Watching a pull request doesn't keep a sandbox up while the control plane is connected to it. The control plane reads the pull request instead, and starts the sandbox when a pull request that a thread there watches gets a check result, a review, a comment, or a conflict. Reading pull requests needs `gh` signed in as `control`. Without that it wakes the sandbox once an hour to look for itself, so sign it in.

## boatbox and playbox: sandboxes that sleep

boatbox and playbox cost money only while they run, so b4-code powers them from the control plane and stops each one when it idles. Everything below uses boatbox as the example and works the same for playbox. The control plane holds one boat API key scoped to its sandboxes and wakes them for whoever needs it. The Mac holds its own key as a fallback for when the control plane can't be reached. boatbox's own server holds a second key and stops itself after 20 minutes with no running turn, so it stops even if nothing else is running. It keeps boat's own deadline two minutes past that idle stop, so the "stops at" time B4 Code shows is when it will stop. Change the window, up to 24 hours, on the sandbox's environment page (**Stop after idle**) while it runs.

Set them up from the Mac, with the boat CLI signed in and boatbox running (`boat resume <id>`). `--controller` names the server that gets the power key. Leave it out to give one to the Mac:

```sh
cd ~/.b4-code/src
node fork/b4.ts boat configure boatbox --url https://boatbox.<tailnet>.ts.net:8443 --ssh synora@boatbox --controller control@devbox
node fork/b4.ts boat configure playbox --url https://playbox.<tailnet>.ts.net --ssh bjardon@playbox --controller control@devbox
```

Each run adds one sandbox. The controller's key has to cover all of them, so each run replaces it with a new key for every configured sandbox and revokes the old one. A sandbox that already has its own key keeps it, so a second controller doesn't disturb the first.

It creates the two keys, writes `~/.b4-code/boat.json` on each machine (mode 600), and takes `--idle-minutes` to change the window. It also installs `b4-linger-<user>.service` on the sandbox. boat resumes onto a machine that booted before the disk arrived, so logind never sees the account's linger flag, and without the unit b4-code waits for the first SSH login to start. Deploy the controller afterwards so its agents list the sandbox tools. Turn on **Settings → Labs → Linked environments** on both servers and link the controller to boatbox: agents and the move below go through that link.

What it gives you:

- **Power.** Settings → Connections shows boatbox as on or off, with Wake and Stop buttons. A wake takes about a minute and a half, until b4-code answers there.
- **Wake on send.** Sending in a boatbox thread while it's off wakes it, and the message goes out once B4 Code reconnects. The composer says so instead of "offline".
- **Agents.** Any linked-environment call from the controller's agents to boatbox wakes it first: `t3_thread_send`, `t3_thread_launch`, `delegate_task`, and the rest. Following up on a task already running there never wakes it. The controller's agents also get `t3_sandbox_power`. Agents on every machine the control plane links get `t3_sandbox_move_thread` and `t3_sandbox_setup_project`.
- **Move a thread.** A thread's menu has **Move to boatbox**, from any machine to any other except the control plane itself. The control plane does the job, so it needs SSH to both ends. It snapshots the branch and its uncommitted and untracked files, copies them over SSH (never through `origin`), creates a worktree there with the changes still uncommitted, copies the checkout's `.env*`, `.envrc` and `.dev.vars` files, runs the project's worktree setup script or its lockfile's install, and starts a thread there whose first message carries the conversation. The checkout it came from stays as it was. A branch that already moved on the target is kept, and the move lands on `<branch>-moved-<id>`.
- **Set up a project.** A project's menu has **Set up on boatbox**: it clones into `~/projects/<repo>`, registers the project, copies the env files, and installs dependencies on a fresh clone.

`deploy` touches `~/.b4-code/boat-hold`, which counts as activity, so boatbox doesn't stop itself in the middle of a build.

## Things that behave differently from upstream

- Don't use `t3 service install`, `t3 update`, or the app's **Update server** button for this server. They download upstream's release archive and would replace the fork. Update with `deploy`.
- The official desktop and mobile apps show their own bundled UI. Fork UI changes appear in B4 Code and in the browser at the server's address, not in the official apps.
- Clients refuse to connect when their orchestration protocol differs from the server's. If the official app updates past the fork, run `sync` and `deploy`.
