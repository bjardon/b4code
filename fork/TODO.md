# b4-code TODO

- [x] The fork runs on the Mac as a background server on port 3780, separate from the official app and `~/.t3`
- [x] Upstream sync and deploy are one command each (`node fork/b4.ts sync`, `deploy`)
- [x] B4 Code desktop app, client only, installed to `/Applications` by `deploy` alongside the official app
- [~] Branding: the web UI and desktop app are named B4 Code, and the app icon, favicons, and splash logo are the B4 sticker, and the sidebar wordmark reads B4. UI copy still says T3 Code.
- [x] Personal Claude, Codex, and Cursor are signed in on b4-code (Mac)
- [x] Settings lists every project to add, configure, or remove, shows which environments and main checkouts each one is on, and a project's settings list its checkouts per environment with the main checkout first and worktrees removable
- [x] An environment's icon can take a color, saved on its server, and B4 Code and the browser show it wherever that environment's icon appears
- [x] The Pull requests view lists a fork checkout's own pull requests (its `origin`), not its upstream's
- [x] Every project shows the Open in button with its own server's editors, and Mac projects (server saved at `127.0.0.1`) open locally instead of over SSH
- [x] The server runs on its own Node at upstream's pinned version, so Homebrew upgrades can't break threads in `~/Documents`
- [~] An agent that deploys the server hosting its own session reports the result without a second prompt: the deploy runs as a launchd or systemd job the restart can't kill, and the server resumes the turn. Not yet seen end to end with a live restart, and the systemd job hasn't run on a real Linux box.
- [x] Mac deploys skip the B4 Code rebuild when only server source or fork notes changed
- [x] A worktree dev server started from a b4-code session seeds from b4-code's own data, not `~/.t3`
- [ ] b4-code is the daily driver for freelance and experiment work, and the first customizations come from that use
- [x] Wrap-up deploys cover playbox's `bjardon` server (tailnet) while it's running and name it as skipped while it's stopped. The devbox units for `bjardon` and `synora` are disabled and get no deploys.
- [x] Deploys and `doctor --all` cover boatbox's `synora` server (port 3775, tailnet), resuming the sandbox for a deploy when it's stopped
- [x] boatbox sleeps unless used: B4 Code shows it on or off with Wake and Stop, a send to it wakes it, Mac agents wake it through linked-environment tools, and it stops itself after 20 idle minutes
- [x] Work moves from the Mac to boatbox: a thread with its branch and uncommitted changes, or a whole project with its env files and install
