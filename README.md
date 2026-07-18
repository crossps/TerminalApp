<div align="center">
  <img src="src-tauri/icons/icon.png" width="104" alt="TerminalApp icon">
  <h1>TerminalApp</h1>
  <p><strong>Your coding agents, one native Windows workspace.</strong></p>
  <p>Tiled terminals, resumable projects, live usage visibility, and local worker orchestration.</p>

  [![Windows](https://img.shields.io/badge/Windows-10%20%7C%2011-4ca6ff?style=flat-square)](#download)
  [![License: MIT](https://img.shields.io/badge/license-MIT-21d6a3?style=flat-square)](LICENSE)
  [![Latest release](https://img.shields.io/github/v/release/crossps/TerminalApp?style=flat-square)](https://github.com/crossps/TerminalApp/releases/latest)
</div>

![TerminalApp workspace launcher](docs/images/terminalapp-launcher.png)

TerminalApp is a native terminal workspace for people who use several coding agents but do not want a dashboard sitting between them and their tools. Each tile is a real ConPTY-backed terminal. Compose a layout, assign a CLI and working folder to every pane, and reopen the whole workspace later with one click.

Claude Code, Codex, Grok, OpenCode, and PowerShell are supported as launch profiles. TerminalApp does not replace those tools, proxy their conversations, or choose their models. Your installed CLI remains the authority.

## What makes it different

- **A workspace is more than a tab.** Split any tile horizontally or vertically, resize gutters, rearrange panes, mix agents, and persist the complete tree.
- **Fast return to context.** Recent projects and named workspace layouts reopen with their folders and terminal assignments intact.
- **The terminal still behaves like a terminal.** ConPTY, xterm.js, native clipboard access, file drag-and-drop, image-to-temp-file paste, bracket-aware multiline paste, and mouse-mode TUI handling are built in.
- **Agent readiness is visible before launch.** Missing CLIs remain visible with an explanation instead of failing into a blank pane.
- **Usage without another web dashboard.** Optional local meters show Claude, Codex, and Grok limits using the credentials already managed by their installed CLIs.
- **Workers stay local and explicit.** A provider-neutral broker lets a lead agent delegate bounded jobs through MCP. No crew is hired by default; choosing no crew means the lead does the work itself.

## Tiled sessions

![TerminalApp tiled terminal session](docs/images/terminalapp-grid.png)

TerminalApp uses a recursive split tree rather than a fixed grid. Add panes where they are useful, drag them into a new order, and resize each boundary. Every pane keeps its own PTY, renderer, scrollback, folder, and profile while sharing the surrounding project workspace.

| Action | Shortcut |
|---|---:|
| New launcher | `Ctrl` + `N` |
| Split focused pane right | `Ctrl` + `Shift` + `D` |
| Split focused pane down | `Ctrl` + `Shift` + `E` |
| Close focused pane | `Ctrl` + `Shift` + `W` |
| Move pane focus | `Ctrl` + `Alt` + `←` / `→` |
| Insert a newline in agent composers | `Shift` + `Enter` |
| Toggle fullscreen | `F11` |

Move the pointer to the left edge for the floating command rail: add a tile, start a session, reopen a project, inspect usage, view worker meetings, or adjust terminal settings without surrendering screen space permanently.

## Local worker orchestration

TerminalApp ships a native Rust worker broker and an MCP/CLI helper, `terminalapp-worker.exe`.

1. Choose a worker provider and optional model for a workspace—or leave **None** selected.
2. The interactive lead decides whether a task benefits from delegation and submits bounded work through MCP.
3. The broker applies concurrency, timeout, depth, isolation, and permission policy.
4. Results, attempts, artifact paths, and verification state are written to a local append-only ledger and surfaced in the Meeting Room.

Provider CLIs own authentication. TerminalApp does not collect API keys, does not silently substitute another provider, and does not grant unrestricted worker permissions through the UI.

## Download

Download the latest Windows archive from [Releases](https://github.com/crossps/TerminalApp/releases/latest), extract it, and run `Terminal.exe`.

The archive also contains profile launchers—`ClaudeCode.exe`, `Codex.exe`, `Grok.exe`, and `OpenCode.exe`—plus `terminalapp-worker.exe`. The launchers share one application and select a starting profile from their filename. Install and sign in to any provider CLI you want to use separately.

Windows 10/11 x64 and the Microsoft Edge WebView2 Runtime are required. Windows 11 includes WebView2. Community builds are not code-signed, so SmartScreen may show a notice on first launch.

## Build from source

Requirements:

- Node.js 20 or newer
- Rust stable with Cargo
- Visual Studio 2022 Build Tools with **Desktop development with C++**
- Microsoft Edge WebView2 Runtime

```powershell
git clone https://github.com/crossps/TerminalApp.git
cd TerminalApp
npm ci
scripts\build-windows.bat
```

The release-ready executables are written to `dist\`.

## Verification

```powershell
npm run verify:frontend
npm test
```

The frontend verifier renders the production UI with deterministic native-command fixtures and exercises the launcher, recursive pane tree, workspace persistence, usage surfaces, worker meetings, and permission behavior. Rust tests cover the broker ledger, scheduling, provider selection, delegation depth, cancellation, timeout, and named-pipe control plane.

Windows-only CDP verifiers under `scripts\` exercise the compiled binary's clipboard, file drop, renderer, wheel behavior, autoscroll, tab titles, usage display, and Codex cursor handling.

## Privacy and security

TerminalApp has no telemetry, account system, or cloud synchronization. Configuration and broker records stay under the current user's application-data directories.

The optional usage panel reads the local credential files created by the provider CLIs and contacts those providers' usage endpoints directly. It may refresh an expiring OAuth token and write the rotated token back to the same local credential file. Disable `usageBar.enabled` in the config if you do not want this behavior. See [SECURITY.md](SECURITY.md) for the trust boundaries and reporting process.

## Configuration

On first launch, TerminalApp writes `config.json` under `%APPDATA%\com.crossps.terminalapp\`. The embedded [config.default.json](config.default.json) documents profiles, rendering, scrollback, workspace history, worker policy, and themes. Existing user values are preserved when newer defaults add fields.

Custom profiles can point at any terminal command. Built-in agent profiles never inject model or effort flags; choose models inside the CLI that owns them.

## Contributing

Focused issues and pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) before changing PTY, clipboard, broker, or provider behavior—those surfaces carry important regression tests and security boundaries.

TerminalApp shares a Windows-tool line with [TerminalShot](https://github.com/crossps/TerminalShot), a local-first screenshot and annotation studio.

## License and trademarks

TerminalApp's original source code is available under the [MIT License](LICENSE). Provider names and marks belong to their respective owners. TerminalApp is independent and is not endorsed by Anthropic, OpenAI, xAI, or the OpenCode project. See [TRADEMARKS.md](TRADEMARKS.md).
