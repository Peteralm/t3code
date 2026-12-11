@AGENTS.md

## Recipes

Windows, from the repo root (or a worktree under `.worktrees\`). Commands that start with
`./node_modules/.bin/vp` run in Git Bash; `vp` is not on PATH.

- Install dependencies: `npx -y -p vite-plus@1.4.0 vp i`
- Typecheck one package: `cd apps/server && ../../node_modules/.bin/vp run typecheck` (same for
  `packages/contracts`, `packages/client-runtime`, `packages/provider-core`, `apps/web`).
- Tests for some files: `cd apps/server && ../../node_modules/.bin/vp test run src/path/a.test.ts src/path/b.test.ts`
- Whole server suite (about 20 min): `cd apps/server && ../../node_modules/.bin/vp test run`.
  Known failures on Windows that also fail without the fork's changes: ThreadLaunchService
  "launches from stable / upstream/release ...", GuestShareService "serves an image on the host
  only when ...".
- Format and lint the changed files:
  `./node_modules/.bin/vp fmt <files>` then `./node_modules/.bin/vp lint --report-unused-disable-directives <files>`
- Windows installer, without installing it:
  `PATH="$HOME/.cargo/bin:$PATH" ./node_modules/.bin/vp run dist:desktop:win`; the `.exe` lands in
  `release/`. Its preflight needs cargo with the `x86_64-pc-windows-msvc` target, python, and the
  VS 18 Build Tools with the Spectre-mitigated MSVC libraries (`VC\Tools\MSVC\<ver>\lib\spectre\x64`).
  On 2026-11-18 this machine lacked the Spectre libraries, so the build stopped at preflight.
- Test installer without Spectre (never a release; nothing about it goes into a commit): build the
  resource monitor with `PATH="$HOME/.cargo/bin:$PATH" cargo build --locked --release --target x86_64-pc-windows-msvc --manifest-path native/resource-monitor/Cargo.toml`
  (the explicit `--target` puts the `.exe` where the desktop build looks for it),
  then
  `PATH="$HOME/.cargo/bin:$PATH" T3CODE_DESKTOP_REUSE_RESOURCE_MONITOR=true ./node_modules/.bin/vp run dist:desktop:win`.
  Reusing the monitor skips the MSVC/Spectre check in the preflight. The fork commits
  `WINDOWS_PACKAGED_PAYLOAD_FILE_LIMIT = 100`, since its builds carry 90 files against upstream's 80.
- Fork release (every installer Pedro uses): the version needs a fork suffix, e.g. `0.1.10-pedro.1`,
  and its Linux CLI archive must be published before the installer is used, because SSH hosts
  download `t3-<version>-linux-x64.tar.gz` from the `v<version>` release of `Peteralm/t3code`
  (`CLI_RELEASE_REPOSITORY`). An official archive of the same version lacks the fork's migrations.
  1. Linux archive, on agents-vps (`ssh dev@100.69.156.78`, clone `~/t3code-fork`, node 26 in `~/opt`,
     cargo and patchelf for `dev`): `bash scripts/fork-release-linux.sh <version> --publish`
     (log in `~/t3code-fork-build.log` when started with nohup).
  2. Windows installer, here: `node scripts/update-release-package-versions.ts <version>`, then the
     test-installer recipe above. Do not commit the version bump.
     Clone outside `Documents`: Syncthing ignores folders named `packages` there, so a checkout under
     `Documents\Projects\t3code` is missing every workspace package.
- Final installer: first add the Visual Studio component
  `Microsoft.VisualStudio.Component.VC.Runtimes.x86.x64.Spectre` (Visual Studio Installer, Modify,
  Individual components), then run the plain command above, without the reuse variable.
- Isolated test server, never against `~/.t3`:
  `node apps/server/src/bin.ts serve --base-dir <throwaway-home> --port <free-port> <workspace-dir>`
  The server reads providers from `<throwaway-home>/userdata/settings.json`. A bearer token for its
  HTTP and WebSocket API comes from
  `node apps/server/src/bin.ts auth session issue --token-only --label test --base-dir <throwaway-home>`.
  A WebSocket client first trades the token for a ticket (`POST /api/auth/websocket-ticket`) and
  connects to `/ws?wsTicket=<ticket>&orchestrationProtocol=2`.
  Stop it by its PID only, and delete the throwaway home afterwards when it holds a key.
