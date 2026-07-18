# Contributing to TerminalApp

TerminalApp sits on several sharp platform boundaries: ConPTY, WebView2, the Windows clipboard, named pipes, process trees, and third-party coding-agent CLIs. Small-looking changes can affect input, credentials, or child-process cleanup, so focused pull requests with evidence are preferred.

## Set up

Install Node.js 20+, Rust stable, Visual Studio 2022 Build Tools with Desktop development with C++, and WebView2. Then:

```powershell
npm ci
npm run verify:frontend
npm test
scripts\build-windows.bat
```

## Pull requests

1. Open an issue before a large architecture or provider change.
2. Preserve the rule that interactive profiles never receive injected model or effort flags.
3. Preserve the rule that no worker provider is selected by default and unavailable providers are never silently substituted.
4. Add deterministic coverage for broker, layout, persistence, or permission changes.
5. Run the relevant compiled-app verifier for PTY, clipboard, renderer, wheel, drag/drop, usage, or cursor changes.
6. Include screenshots for visible changes and explain any state that could not be exercised.
7. Never commit credential files, access tokens, usage caches, broker ledgers, personal paths, or provider session transcripts.

The worker broker's MCP stdout is protocol-only. Diagnostics belong on stderr.
