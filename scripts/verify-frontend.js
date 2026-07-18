// Headless smoke test for the frontend (launcher landing page + naming, tiled
// session grid, tile drag/add, Zen sidebar, focus-following usage panel,
// workspace history). Serves src/ over http, stubs window.__TAURI__, and
// drives the real main.js — no Windows, PTY, or Rust build needed, so it runs
// anywhere (added with the 2026-07 overhaul).
//
// Needs: npm i playwright-core (dev-only), plus a Chromium-family browser.
// Picks the browser from PW_CHROMIUM if set, auto-discovers Chrome/Edge on
// Windows, then falls back to playwright-core's bundled-browser resolution.
//   node scripts/verify-frontend.js
//
// NOTE: run `npm install` first — src/vendor/ (xterm) must be populated.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright-core');

const SRC = path.join(__dirname, '..', 'src');
const CONFIG = fs.readFileSync(path.join(__dirname, '..', 'config.default.json'), 'utf8');
const DEFAULT_CONFIG = JSON.parse(CONFIG);
const DOCS_SHOTS_DIR = process.env.DOCS_SHOTS_DIR || '';

const WORKSPACE_EDGE_CASES = [
  {
    id: 'ws-legacy-duplicate',
    name: 'Legacy duplicate',
    layout: '1',
    panes: [{ profile: 'claude', cwd: 'D:\\Workspace Fixture' }],
    sig: '1|claude@d:\\workspace fixture',
    lastUsed: 10,
  },
  {
    id: 'ws-tree-duplicate',
    name: 'Tree duplicate',
    tree: 0,
    panes: [{ profile: 'claude', cwd: 'D:\\Workspace Fixture' }],
    sig: '#|claude@d:\\workspace fixture',
    lastUsed: 20,
  },
  null,
  'not-a-workspace',
  {},
  { id: 'ws-bad-panes', name: 'Bad panes', panes: 'not-an-array' },
];

const CUSTOM_PROFILE = {
  gemini: {
    name: 'Gemini CLI',
    command: 'gemini.exe',
    args: ['--interactive'],
    cwd: null,
    env: null,
  },
};
const CUSTOM_PROFILE_WORKSPACES = [
  {
    id: 'ws-custom-profile',
    name: 'Custom agent workspace',
    tree: 0,
    panes: [{ profile: 'gemini', cwd: 'D:\\Custom Agent Project' }],
    sig: '#|gemini@d:\\custom agent project',
    lastUsed: 30,
  },
  {
    id: 'ws-retired-cline',
    name: 'Retired provider',
    tree: 0,
    panes: [{ profile: 'cline', cwd: 'D:\\Old Project' }],
    sig: '#|cline@d:\\old project',
    lastUsed: 20,
  },
  {
    id: 'ws-unknown-profile',
    name: 'Missing provider',
    tree: 0,
    panes: [{ profile: 'not-configured', cwd: 'D:\\Missing Project' }],
    sig: '#|not-configured@d:\\missing project',
    lastUsed: 10,
  },
];

function discoverWindowsBrowser() {
  if (process.platform !== 'win32') return null;
  const candidates = [
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    process.env['PROGRAMFILES(X86)'] && path.join(process.env['PROGRAMFILES(X86)'], 'Google', 'Chrome', 'Application', 'chrome.exe'),
    process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    process.env['PROGRAMFILES(X86)'] && path.join(process.env['PROGRAMFILES(X86)'], 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ].filter(Boolean);
  return candidates.find((candidate) => fs.existsSync(candidate)) || null;
}

function browserLaunchOptions() {
  const executablePath = process.env.PW_CHROMIUM || discoverWindowsBrowser();
  if (executablePath) {
    console.log('  INFO  browser: ' + executablePath);
    return { executablePath };
  }
  return {};
}

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };

let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log('  PASS  ' + name); }
  else { failed++; console.log('  FAIL  ' + name + (detail ? '  ' + detail : '')); }
}

const server = http.createServer((req, res) => {
  const p = path.join(SRC, req.url.split('?')[0] === '/' ? 'index.html' : req.url.split('?')[0]);
  fs.readFile(p, (err, data) => {
    if (err) { res.writeHead(404); res.end('nf'); return; }
    res.writeHead(200, { 'content-type': MIME[path.extname(p)] || 'application/octet-stream' });
    res.end(data);
  });
});

function stubScript(profile, options = {}) {
  return `
    (() => {
      const calls = [];
      window.__stubCalls = calls;
      const CONFIG = ${JSON.stringify(CONFIG)};
      let cfg = JSON.parse(CONFIG);
      // Keep this fixture deterministic while the separate source-config
      // assertion ensures Cline really was removed from config.default.json.
      delete cfg.profiles.cline;
      const profileFixture = ${JSON.stringify(options.profiles === undefined ? null : options.profiles)};
      if (profileFixture !== null) Object.assign(cfg.profiles, profileFixture);
      const workspaceFixture = ${JSON.stringify(options.workspaces === undefined ? null : options.workspaces)};
      if (workspaceFixture !== null) cfg.workspaces = workspaceFixture;
      const profileOrderFixture = ${JSON.stringify(options.profileOrder === undefined ? null : options.profileOrder)};
      if (profileOrderFixture !== null) cfg.profileOrder = profileOrderFixture;
      const defaultCwdFixture = ${JSON.stringify(options.defaultCwd === undefined ? null : options.defaultCwd)};
      if (defaultCwdFixture !== null) cfg.defaultCwd = defaultCwdFixture;
      // The app must NEVER inject model flags (user call 2026-07-09) — seed a
      // leftover pref from the removed Models panel and assert it does nothing.
      cfg.modelPrefs = { claude: { model: 'claude-opus-4-6', effort: '31999' } };
      const USAGE = {
        status: 200,
        body: { limits: [
          { kind: 'session', percent: 83, resets_at: new Date(Date.now() + 40 * 60000).toISOString(), severity: 'warning' },
          { kind: 'weekly_all', percent: 29, resets_at: new Date(Date.now() + 3 * 86400000).toISOString() },
          { kind: 'weekly_scoped', percent: 12, resets_at: new Date(Date.now() + 3 * 86400000).toISOString(),
            scope: { model: { display_name: 'Fable' } } },
        ] },
        meta: { plan: 'max' },
      };
      const CODEX_USAGE = {
        status: 200,
        body: {
          plan_type: 'plus',
          rate_limit: {
            primary_window: {
              used_percent: 42,
              limit_window_seconds: 604800,
              reset_at: Math.floor((Date.now() + 2 * 86400000) / 1000),
            },
            secondary_window: {
              used_percent: 18,
              limit_window_seconds: 18000,
              reset_at: Math.floor((Date.now() + 3 * 3600000) / 1000),
            },
          },
          credits: { has_credits: false, unlimited: false, balance: '0' },
          rate_limit_reset_credits: { available_count: 2 },
        },
        meta: {
          plan: 'plus',
          source: 'wham',
          bankedResets: {
            available: 2,
            totalEarned: 3,
            nextExpiresAt: Date.now() + 5 * 86400000,
            source: 'rate-limit-reset-credits',
          },
        },
      };
      const GROK_USAGE = {
        // unified-billing shape after weekly rollover: API omits creditUsagePercent
        // when usage is 0% (observed live 2026-07-14) — mapper must still render 0%.
        status: 200,
        body: { config: {
          currentPeriod: {
            type: 'USAGE_PERIOD_TYPE_WEEKLY',
            end: new Date(Date.now() + 4 * 86400000).toISOString(),
          },
          onDemandCap: { val: 0 },
          isUnifiedBillingUser: true,
        } },
        meta: { plan: 'SuperGrok', dataTs: new Date().toISOString(), source: 'rest-credits' },
      };
      const PROFILE_AVAILABILITY = {
        claude: { available: true, detail: 'Claude CLI is ready.' },
        codex: { available: true, detail: 'Codex CLI is ready.' },
        grok: { available: true, detail: 'Grok CLI is ready.' },
        opencode: { available: false, detail: 'OpenCode CLI was not found.' },
        default: { available: true, detail: 'PowerShell is ready.' },
      };
      // Grok workers ledger fixtures: done (report present) + running (pid) +
      // orphaned — covers the three status classes the panel renders.
      const WORKER_SESSION = '63f11a40-fixture-session-aaaa';
      const WORKER_JOBS = [
        {
          id: '20260712-000414-qjng', label: 'alpha', status: 'done',
          exitCode: 0, durationSec: 42,
          startedAt: '2026-07-11T18:34:14.90Z', endedAt: '2026-07-11T18:34:56.90Z',
          sessionId: WORKER_SESSION, cwd: 'D:\\\\some\\\\project',
          pid: null, reportPresent: true, model: 'default',
        },
        {
          id: '20260712-001000-run1', label: 'beta-run', status: 'running',
          exitCode: null, durationSec: null,
          startedAt: new Date(Date.now() - 95000).toISOString(), endedAt: null,
          sessionId: '63f11a40-running-session', cwd: 'D:\\\\run\\\\project',
          pid: 4242, reportPresent: false, model: 'default',
        },
        {
          id: '20260712-000100-orph', label: 'gamma-orph', status: 'orphaned',
          exitCode: null, durationSec: null,
          startedAt: '2026-07-11T17:00:00.00Z', endedAt: null,
          sessionId: '63f11a40-orphaned-session', cwd: 'D:\\\\orph\\\\project',
          pid: null, reportPresent: false, model: 'default',
        },
      ];
      const WORKER_REPORT = '### REPORT\\nOUTCOME: fixture report for alpha\\n';
      const WORKER_TARGETS = [
        { id: 'claude', displayName: 'Claude', profileKey: 'claude', available: true, detail: 'ready', defaultModel: null, capabilities: {} },
        { id: 'codex', displayName: 'Codex', profileKey: 'codex', available: true, detail: 'ready', defaultModel: null, capabilities: {} },
        { id: 'grok', displayName: 'Grok', profileKey: 'grok', available: true, detail: 'ready', defaultModel: 'grok-4.5', capabilities: {} },
        { id: 'opencode', displayName: 'OpenCode', profileKey: 'opencode', available: false, detail: 'OpenCode workers are disabled', defaultModel: null, capabilities: {} },
      ];
      // There is no composer any more: the lead creates its own meeting through
      // delegate_worker over MCP. The fixture seeds one exactly as that call
      // would have, because the Meeting Room only ever reads meetings now.
      const nativeJobs = [
        {
          id: 'job-fixture-001', source: 'native', meetingId: 'meeting-fixture-001',
          label: 'implementation', role: 'Software Engineer',
          task: 'Implement the fixture subsystem and return an integration report.',
          taskKind: 'implementation', cwd: 'D:\\\\fixture\\\\project', actualCwd: 'D:\\\\fixture\\\\project',
          provider: 'grok', resolvedModel: 'grok-4.5', modelSource: 'session_crew',
          originSessionId: 'tab_fixture', permissionPolicy: 'workspaceWrite', isolation: 'shared',
          status: 'succeeded', session: { id: 'session-fixture-0', resumable: true, resumed: false },
          reportPresent: true, durationSec: 3.5,
          createdAt: new Date().toISOString(), startedAt: new Date().toISOString(), endedAt: new Date().toISOString(),
          artifacts: { request: 'D:\\\\ledger\\\\request.json', prompt: 'D:\\\\ledger\\\\prompt.txt', stdout: 'D:\\\\ledger\\\\stdout.jsonl', stderr: 'D:\\\\ledger\\\\stderr.log', report: 'D:\\\\ledger\\\\report.md', events: 'D:\\\\ledger\\\\events.jsonl' },
          fallbackAttempts: [], error: null,
        },
        {
          id: 'job-fixture-002', source: 'native', meetingId: 'meeting-fixture-001',
          label: 'review-pass', role: 'Code Reviewer',
          task: 'Review the implementation independently and report integration risks.',
          taskKind: 'review', cwd: 'D:\\\\fixture\\\\project', actualCwd: 'D:\\\\fixture\\\\project',
          provider: 'codex', resolvedModel: null, modelSource: 'provider_default',
          originSessionId: 'tab_fixture', permissionPolicy: 'readOnly', isolation: 'shared',
          status: 'succeeded', session: { id: 'session-fixture-1', resumable: true, resumed: false },
          reportPresent: false, durationSec: null,
          createdAt: new Date().toISOString(), startedAt: new Date().toISOString(), endedAt: null,
          artifacts: { request: 'D:\\\\ledger\\\\request.json', prompt: 'D:\\\\ledger\\\\prompt.txt', stdout: 'D:\\\\ledger\\\\stdout.jsonl', stderr: 'D:\\\\ledger\\\\stderr.log', report: 'D:\\\\ledger\\\\report.md', events: 'D:\\\\ledger\\\\events.jsonl' },
          fallbackAttempts: [], error: null,
        },
      ];
      const nativeMeeting = {
        id: 'meeting-fixture-001', title: 'Fixture orchestration meeting',
        brief: 'Integrate two bounded worker assignments and verify them.',
        cwd: 'D:\\\\fixture\\\\project', status: 'awaiting_verification', maxParallel: 4,
        timeoutSec: 3600, isolation: 'shared',
        orchestrator: { provider: 'claude', profileKey: 'claude', displayName: 'Claude Code' },
        jobIds: nativeJobs.map((job) => job.id), childMeetingIds: [],
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      };
      let sessionCrews = {};
      const clone = (value) => JSON.parse(JSON.stringify(value));
      function brokerCall(operation, payload) {
        if (operation === 'list_worker_targets') return clone(WORKER_TARGETS);
        if (operation === 'list_worker_meetings') return [clone(nativeMeeting)];
        if (operation === 'set_session_crew') {
          sessionCrews[payload.sessionId] = { target: payload.target || null, model: payload.model || null };
          return { sessionId: payload.sessionId, crew: clone(sessionCrews[payload.sessionId]), target: null };
        }
        if (operation === 'get_session_crew' || operation === 'get_worker_crew') {
          return { sessionId: payload.sessionId, crew: clone(sessionCrews[payload.sessionId] || { target: null, model: null }), target: null };
        }
        if (operation === 'get_worker_meeting') return clone(nativeMeeting);
        if (operation === 'list_worker_jobs') {
          return payload.includeLegacy ? null : clone(nativeJobs);
        }
        if (operation === 'worker_result') {
          const job = nativeJobs.find((entry) => entry.id === payload.id);
          return job ? { job: clone(job), report: '### REPORT\\nFixture native integration report\\n' } : null;
        }
        if (operation === 'verify_worker_meeting') {
          nativeMeeting.status = 'verified';
          nativeMeeting.verification = { verifier: payload.verifier, notes: payload.notes, verifiedAt: new Date().toISOString() };
          return clone(nativeMeeting);
        }
        if (operation === 'retry' || operation === 'resume_worker' || operation === 'reassign') return clone(nativeJobs[0]);
        // The broker only knows canonical job IDs. A legacy-grok row has no
        // broker spec, so this must fail for it and let openWorkerInTile fall
        // back to the old --resume seam — which is exactly what the roster's
        // "Open in tile" assertion below proves.
        if (operation === 'open_spec') {
          const job = nativeJobs.find((entry) => entry.id === payload.id);
          if (!job) throw new Error('unknown canonical job id: ' + payload.id);
          return { profileKey: job.provider, command: 'powershell.exe', args: ['-NoExit', '-Command', job.provider, '--resume', job.session.id], cwd: job.cwd, env: null };
        }
        if (operation === 'cancel_worker') return { id: payload.id, cancelRequested: true };
        return null;
      }
      function deepMerge(dst, patch) {
        for (const [k, v] of Object.entries(patch)) {
          if (v === null) { delete dst[k]; continue; }
          if (v && typeof v === 'object' && !Array.isArray(v) && dst[k] && typeof dst[k] === 'object' && !Array.isArray(dst[k])) deepMerge(dst[k], v);
          else dst[k] = v;
        }
      }
      const saveDiagnostics = { active: 0, maxActive: 0, started: [], completed: [] };
      window.__saveDiagnostics = saveDiagnostics;
      let saveSequence = 0;
      window.__TAURI__ = {
        core: {
          invoke(cmd, args) {
            calls.push({ cmd, args });
            switch (cmd) {
              case 'get_profile': return Promise.resolve(${JSON.stringify(profile)});
              case 'load_config': return Promise.resolve(JSON.parse(JSON.stringify(cfg)));
              case 'save_config_patch': {
                const id = ++saveSequence;
                saveDiagnostics.active++;
                saveDiagnostics.maxActive = Math.max(saveDiagnostics.maxActive, saveDiagnostics.active);
                saveDiagnostics.started.push(id);
                return new Promise((resolve) => setTimeout(() => {
                  deepMerge(cfg, args.patch);
                  saveDiagnostics.active--;
                  saveDiagnostics.completed.push(id);
                  resolve(JSON.parse(JSON.stringify(cfg)));
                }, 4));
              }
              case 'detect_profile_availability':
                return Promise.resolve(JSON.parse(JSON.stringify(PROFILE_AVAILABILITY)));
              case 'dir_exists': return Promise.resolve(true);
              case 'pick_folder': return Promise.resolve('D:\\\\Picked\\\\Folder');
              case 'fetch_usage': return Promise.resolve(JSON.parse(JSON.stringify(USAGE)));
              case 'fetch_codex_usage': return Promise.resolve(JSON.parse(JSON.stringify(CODEX_USAGE)));
              case 'fetch_grok_usage': return Promise.resolve(JSON.parse(JSON.stringify(GROK_USAGE)));
              case 'worker_broker_call': return Promise.resolve(brokerCall(args.operation, args.payload || {}));
              case 'list_worker_jobs': return Promise.resolve(JSON.parse(JSON.stringify(WORKER_JOBS)));
              case 'get_worker_report':
                return Promise.resolve(args && args.id === '20260712-000414-qjng' ? WORKER_REPORT : '');
              case 'cancel_worker_job': return Promise.resolve(true);
              case 'clipboard_get_files': return Promise.resolve([]);
              case 'clipboard_get_text': return Promise.resolve('');
              case 'clipboard_get_image_file': return Promise.resolve('');
              default: return Promise.resolve(null); // pty_*, open_config, clipboard_set_text
            }
          },
        },
        event: { listen: () => Promise.resolve(() => {}) },
        window: {
          getCurrentWindow() {
            const p = () => Promise.resolve();
            return {
              maximize: p, show: p, setFocus: p, minimize: p, close: p,
              toggleMaximize: p, setFullscreen: p,
              isMaximized: () => Promise.resolve(false),
              isFullscreen: () => Promise.resolve(false),
              setSize: p, setPosition: p,
              outerPosition: () => Promise.resolve({ x: 0, y: 0 }),
              innerPosition: () => Promise.resolve({ x: 0, y: 0 }),
            };
          },
          currentMonitor: () => Promise.resolve(null),
          primaryMonitor: () => Promise.resolve(null),
        },
      };
    })();
  `;
}

// Reveal the sidebar island and PARK THE POINTER INSIDE IT. The island floats
// at left:6px, so a pointer left at the x<=4 trigger strip is OUTSIDE its
// final rect — the slide-in can pass under the pointer (enter -> leave) and
// auto-hide the rail 260ms later, deadlocking any subsequent hover (flaked
// 2026-07-09). x=30 is inside the rail; y=450 is the island's vertical center.
async function showRail(page) {
  await page.mouse.move(2, 450);
  await page.mouse.move(30, 450);
  await page.waitForTimeout(400);
}

async function newPage(browser, baseUrl, profile, errors, options = {}) {
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(String(e)));
  if (process.env.VERIFY_TRACE) {
    page.on('console', (m) => console.log('    [browser:' + m.type() + '] ' + m.text()));
    page.on('pageerror', (e) => console.log('    [pageerror] ' + (e && e.stack ? e.stack : e)));
  }
  page.on('response', (r) => { if (r.status() === 404) errors.push('404: ' + r.url()); });
  await page.addInitScript(stubScript(profile, options));
  await page.goto(`${baseUrl}/index.html`);
  await page.waitForTimeout(700);
  return page;
}

(async () => {
  let browser = null;
  try {
    await new Promise((resolve, reject) => {
      const onError = (err) => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(0, '127.0.0.1');
    });
    const address = server.address();
    const baseUrl = `http://127.0.0.1:${address.port}`;
    browser = await chromium.launch(browserLaunchOptions());
    const errors = [];

  // ── 1. default profile boots the launcher ──
  let page = await newPage(browser, baseUrl, 'default', errors);
  check('default config has no Cline profile',
    !!DEFAULT_CONFIG.profiles && !Object.prototype.hasOwnProperty.call(DEFAULT_CONFIG.profiles, 'cline'));
  check('launcher rendered', await page.locator('.launcher').count() === 1);
  check('6 layout tiles', await page.locator('.lc-layout').count() === 6);
  check('1 pane card by default', await page.locator('.lc-pane').count() === 1);
  check('5 harness chips per card (Cline removed)', await page.locator('.lc-pane .lc-h-chip').count() === 5);
  check('plus button for custom agents is present', await page.locator('.lc-pane .lc-h-add').count() === 1);
  check('no Cline chip in the launcher',
    await page.locator('.lc-pane .lc-h-chip[data-profile="cline"]').count() === 0
      && await page.getByRole('button', { name: 'Cline', exact: true }).count() === 0);
  check('profile availability queried', await page.evaluate(() =>
    window.__stubCalls.some((call) => call.cmd === 'detect_profile_availability')));
  check('OpenCode chip visibly unavailable', await page.evaluate(() => {
    const chip = document.querySelector('.lc-pane .lc-h-chip[data-profile="opencode"]');
    return chip && chip.getAttribute('aria-disabled') === 'true'
      && chip.classList.contains('unavailable')
      && chip.dataset.status === 'unavailable'
      && /OpenCode CLI was not found/.test(chip.title || '');
  }));
  check('available provider chips remain enabled', await page.evaluate(() => {
    const chips = [...document.querySelectorAll('.lc-pane .lc-h-chip')];
    return chips.filter((chip) => chip.dataset.status === 'ready'
      && chip.getAttribute('aria-disabled') !== 'true').length === 4;
  }));
  check('pane harness chips omit Cline and disable OpenCode', await page.evaluate(() => {
    const pane = document.querySelector('.lc-pane');
    const opencode = pane?.querySelector('.lc-h-chip[data-profile="opencode"]');
    return !pane?.querySelector('.lc-h-chip[data-profile="cline"]')
      && opencode?.getAttribute('aria-disabled') === 'true'
      && opencode.dataset.status === 'unavailable';
  }));
  check('hero readiness shows 4 ready / 1 unavailable', await page.evaluate(() => {
    const agents = [...document.querySelectorAll('.lc-agent')];
    const unavailable = document.querySelector('.lc-agent[data-profile="opencode"]');
    return agents.length === 5
      && agents.filter((agent) => agent.dataset.status === 'ready').length === 4
      && unavailable?.classList.contains('unavailable')
      && unavailable.querySelector('.lc-agent-state')?.textContent === 'Unavailable'
      && unavailable.querySelector('.lc-agent-detail')?.textContent === 'OpenCode CLI was not found.'
      && !document.querySelector('.lc-agent[data-profile="cline"]');
  }));
  check('tab label = Start', await page.evaluate(() => document.querySelector('.tab.active .label').textContent) === 'Start');
  check('tabsInfo kind launcher', await page.evaluate(() => window.__tabsInfo()[0].kind) === 'launcher');
  if (DOCS_SHOTS_DIR) {
    fs.mkdirSync(DOCS_SHOTS_DIR, { recursive: true });
    await page.screenshot({ path: path.join(DOCS_SHOTS_DIR, 'terminalapp-launcher.png') });
  }

  // pick the 2x2 grid → 4 pane cards
  await page.locator('.lc-layout').nth(5).click();
  check('4 pane cards after grid pick', await page.locator('.lc-pane').count() === 4);

  // pane 2: switch harness to Codex
  await page.locator('.lc-pane').nth(1).locator('.lc-h-chip', { hasText: 'Codex' }).click();
  check('codex chip selected', await page.locator('.lc-pane').nth(1).locator('.lc-h-chip.on').textContent() === 'Codex');

  // ── CREW: the only worker decision the user makes on this page ──
  // Two controls. If this ever grows a brief, a role, or an assignment card, the
  // lead's homework has crept back onto the user (user call 2026-07-15).
  check('launcher has a crew block', await page.locator('.lc-crew-block').count() === 1);
  check('crew offers the broker WORKER targets, not the interactive harnesses',
    await page.evaluate(() => {
      const chips = [...document.querySelectorAll('.lc-crew-chip:not(.lc-crew-none)')];
      const labels = chips.map((chip) => chip.textContent.replace(/Unavailable/, '').trim());
      // PowerShell is a launchable harness but can never be a worker; fake is
      // test-only and must never be offered.
      return chips.length === 4
        && ['Claude', 'Codex', 'Grok', 'OpenCode'].every((name) => labels.includes(name))
        && !labels.some((name) => /PowerShell|fake/i.test(name));
    }));
  // OpenCode is a fine interactive lead but is capability-disabled as a worker —
  // the two notions are deliberately separate, and the crew reads the worker one.
  check('crew disables a worker-incapable provider', await page.evaluate(() => {
    const chip = [...document.querySelectorAll('.lc-crew-chip')].find((item) => /OpenCode/.test(item.textContent));
    return !!chip && chip.disabled && /workers are disabled/i.test(chip.title || '');
  }));
  // Hiring nobody is the DEFAULT and a real, selectable choice (user call
  // 2026-07-15): an unhired tab's harness behaves exactly as it did before
  // workers existed. Nothing — not a configured default, not a remembered last
  // pick, not a "first available" rescue — may pre-hire an agent here.
  check('crew opens on None with no agent hired', await page.evaluate(() => {
    const on = document.querySelector('.lc-crew-chip.on');
    return !!on && on.classList.contains('lc-crew-none')
      && document.querySelector('.lc-crew-model-input').value === ''
      && document.querySelector('.lc-crew-model-input').disabled === true;
  }));
  check('None explains that the harness just does the work itself', await page.evaluate(() =>
    /does the work itself/i.test(document.querySelector('.lc-crew-note').textContent)));
  check('the crew block asks for nothing else', await page.evaluate(() =>
    document.querySelectorAll('.lc-crew-block input, .lc-crew-block textarea, .lc-crew-block select').length === 1));
  // A model id belongs to exactly one provider — switching must re-seed it, or a
  // grok id would be handed to codex and rejected outright.
  await page.evaluate(() => [...document.querySelectorAll('.lc-crew-chip')].find((c) => /Grok/.test(c.textContent)).click());
  await page.waitForTimeout(120);
  check('hiring a provider seeds its model', await page.evaluate(() =>
    document.querySelector('.lc-crew-model-input').value === 'grok-4.5'));
  await page.evaluate(() => [...document.querySelectorAll('.lc-crew-chip')].find((c) => /Codex/.test(c.textContent)).click());
  await page.waitForTimeout(120);
  check('switching crew provider re-seeds the model', await page.evaluate(() =>
    document.querySelector('.lc-crew-model-input').value === ''));
  // Un-hiring is a normal move, not a hunt for a reset.
  await page.evaluate(() => document.querySelector('.lc-crew-none').click());
  await page.waitForTimeout(120);
  check('picking None back clears the crew', await page.evaluate(() =>
    document.querySelector('.lc-crew-chip.on').classList.contains('lc-crew-none')
      && document.querySelector('.lc-crew-model-input').value === ''));
  await page.evaluate(() => [...document.querySelectorAll('.lc-crew-chip')].find((c) => /Grok/.test(c.textContent)).click());
  await page.waitForTimeout(120);

  // browse on pane 1 → stub folder
  await page.locator('.lc-pane').nth(0).locator('.lc-browse').click();
  await page.waitForTimeout(100);
  const inputVal = await page.locator('.lc-pane').nth(0).locator('input').inputValue();
  check('browse fills folder input', inputVal === 'D:\\Picked\\Folder', inputVal);

  // launch → 4-pane session tab replaces launcher
  await page.locator('.lc-launch').click();
  await page.waitForTimeout(900);
  check('launcher tab closed', await page.evaluate(() => window.__tabsInfo().length) === 1);
  check('session tab kind', await page.evaluate(() => window.__tabsInfo()[0].kind) === 'sessions');
  check('4 panes live', await page.locator('.terminal-pane').count() === 4);
  // The crew reaches the broker for THIS tab, before any pane spawns.
  const crewCall = await page.evaluate(() => window.__stubCalls
    .filter((call) => call.cmd === 'worker_broker_call' && call.args.operation === 'set_session_crew').pop());
  check('launching registers the tab crew with the broker',
    crewCall?.args?.payload?.target === 'grok' && crewCall?.args?.payload?.model === 'grok-4.5',
    JSON.stringify(crewCall?.args?.payload));
  check('the crew is registered before the first pane spawns', await page.evaluate(() => {
    const calls = window.__stubCalls;
    const crew = calls.findIndex((call) => call.cmd === 'worker_broker_call' && call.args.operation === 'set_session_crew');
    const spawn = calls.findIndex((call) => call.cmd === 'pty_spawn');
    return crew !== -1 && spawn !== -1 && crew < spawn;
  }));
  // One id per TAB: every tile shares it, so re-crewing the tab re-crews all of
  // its leads at once, and the id the broker knows is the id the PTYs carry.
  check('every pane carries the same tab session id, matching the registered crew', await page.evaluate(() => {
    const spawns = window.__stubCalls.filter((call) => call.cmd === 'pty_spawn').slice(-4);
    const ids = spawns.map((call) => call.args.env && call.args.env.TERMINALAPP_SESSION_ID);
    const registered = window.__stubCalls
      .filter((call) => call.cmd === 'worker_broker_call' && call.args.operation === 'set_session_crew').pop();
    return ids.length === 4 && ids.every((id) => !!id && id === ids[0])
      && ids[0] === registered.args.payload.sessionId;
  }));
  // A crew belongs to the tab you hired it for and nowhere else. Persisting a
  // global "last pick" would silently pre-hire the NEXT launcher, which is
  // exactly what opening on None is meant to prevent.
  check('the launched crew is NOT remembered globally', await page.evaluate(() =>
    !window.__stubCalls.some((call) =>
      call.cmd === 'save_config_patch' && call.args.patch && call.args.patch.lastCrew)));
  check('the crew rides with the saved workspace', await page.evaluate(() => {
    const patch = window.__stubCalls
      .filter((call) => call.cmd === 'save_config_patch' && call.args.patch && call.args.patch.workspaces).pop();
    const entry = patch && patch.args.patch.workspaces[0];
    return entry?.crew?.target === 'grok' && entry?.crew?.model === 'grok-4.5';
  }));
  check('4 xterms opened', await page.locator('.terminal-pane .xterm').count() === 4);
  if (DOCS_SHOTS_DIR) {
    await page.evaluate(() => window.__writeDemo([
      '\u001b[36mTERMINALAPP // ORCHESTRATOR\u001b[0m\r\n\r\n$ terminalapp-worker doctor\r\n\u001b[32mREADY\u001b[0m  Claude  Codex  Grok\r\n\r\nCrew: explicit / no fallback\r\nWorkspace: Atlas',
      '\u001b[36mFRONTEND VERIFICATION\u001b[0m\r\n\r\n$ npm run verify:frontend\r\n\u001b[32mPASS\u001b[0m  launcher + layouts\r\n\u001b[32mPASS\u001b[0m  workspace history\r\n\u001b[32mPASS\u001b[0m  worker meetings\r\n\r\n190 checks passed',
      '\u001b[36mNATIVE BROKER\u001b[0m\r\n\r\n$ cargo test --lib\r\n\u001b[32mPASS\u001b[0m  scheduler\r\n\u001b[32mPASS\u001b[0m  named pipe ACL\r\n\u001b[32mPASS\u001b[0m  ledger recovery\r\n\r\nAll tests green',
      '\u001b[36mRELEASE\u001b[0m\r\n\r\n$ git status --short\r\n\u001b[32mclean\u001b[0m\r\n\r\nArtifacts\r\n  Terminal.exe\r\n  terminalapp-worker.exe\r\n\r\nReady to ship',
    ]));
    await page.waitForTimeout(250);
    await page.screenshot({ path: path.join(DOCS_SHOTS_DIR, 'terminalapp-grid.png') });
  }
  check('4grid preset tree', await page.evaluate(() => window.__tabsInfo()[0].treeSig) === 'v(h(#,#),h(#,#))');
  check('3 resize gutters in a 2x2', await page.locator('.tab-view.active .split-gutter').count() === 3);
  check('all 4 panes have real distinct rects', await page.evaluate(() => {
    const rects = [...document.querySelectorAll('.tab-view.active .terminal-pane')]
      .map((c) => c.getBoundingClientRect());
    return rects.length === 4 && rects.every((r) => r.width > 50 && r.height > 50) &&
      new Set(rects.map((r) => `${Math.round(r.left)},${Math.round(r.top)}`)).size === 4;
  }));
  const spawns = await page.evaluate(() => window.__stubCalls.filter((c) => c.cmd === 'pty_spawn'));
  check('4 pty_spawn calls', spawns.length === 4, String(spawns.length));
  check('pane-1 cwd from browse', spawns[0].args.cwd === 'D:\\Picked\\Folder', spawns[0].args.cwd);
  check('pane-2 spawns codex', /codex/.test(JSON.stringify(spawns[1].args.args)), JSON.stringify(spawns[1].args.args));
  check('tab label has +3 suffix', await page.evaluate(() => window.__tabsInfo()[0].label.endsWith('+3')),
        await page.evaluate(() => window.__tabsInfo()[0].label));
  check('recentFolders persisted', await page.evaluate(() =>
    window.__stubCalls.some((c) => c.cmd === 'save_config_patch' && c.args.patch.recentFolders)));
  check('multi view class', await page.evaluate(() => document.querySelector('.tab-view').classList.contains('multi')));
  check('one pane marked active', await page.locator('.terminal-pane.active').count() === 1);

  // ── 2. sidebar: reveal at left edge, usage panel ──
  await page.mouse.move(700, 400);
  await showRail(page);
  check('sidebar revealed at left edge', await page.evaluate(() => !document.getElementById('sidebar').classList.contains('hidden')));

  await page.hover('#sb-usage');
  await page.waitForTimeout(600);
  check('usage panel open', await page.evaluate(() => document.getElementById('panel-usage').classList.contains('open')));
  check('usage rows rendered (3 claude + 2 codex + 1 grok)', await page.locator('#panel-usage .u-row').count() === 6);
  check('per-model row labeled', (await page.locator('#panel-usage .u-name').allTextContents()).join('|').includes('Weekly Fable'));
  check('three provider sections, Claude → Codex → Grok', await page.evaluate(() => {
    const heads = [...document.querySelectorAll('#panel-usage .u-sec')].map((h) => h.textContent);
    return heads.length === 3
      && /^Claude/.test(heads[0])
      && /^Codex/.test(heads[1])
      && /^Grok/.test(heads[2]);
  }));
  check('claude plan chip = Max', (await page.locator('#panel-usage .u-plan').allTextContents())[0] === 'Max');
  check('codex plan chip = Plus', (await page.locator('#panel-usage .u-plan').allTextContents())[1] === 'Plus');
  check('grok plan chip = SuperGrok', (await page.locator('#panel-usage .u-plan').allTextContents())[2] === 'SuperGrok');
  check('codex weekly row', (await page.locator('#panel-usage .u-name').allTextContents()).join('|').includes('Weekly'));
  check('codex 5h row', (await page.locator('#panel-usage .u-name').allTextContents()).join('|').includes('5h session'));
  check('codex banked resets note', await page.evaluate(() => {
    const n = document.querySelector('#panel-usage .u-banked');
    return !!n && n.classList.contains('has') && /2 banked limit resets/.test(n.textContent || '');
  }));
  check('grok weekly limit row', (await page.locator('#panel-usage .u-name').allTextContents()).join('|').includes('Weekly limit'));
  check('grok weekly pct rendered (omitted % → 0)', (await page.locator('#panel-usage .u-pct').allTextContents()).join('|').includes('0%'));
  check('severity warn on 5h', await page.evaluate(() =>
    document.querySelector('#panel-usage .u-row .u-fill').className.includes('warn')));
  await page.waitForTimeout(300);
  check('reset countdown present', await page.locator('#panel-usage .u-reset').count() >= 1);
  if (DOCS_SHOTS_DIR) {
    await page.screenshot({ path: path.join(DOCS_SHOTS_DIR, 'terminalapp-usage.png') });
  }

  // Models & effort is GONE (removed 2026-07-09) — no rail icon, no panel,
  // and the app never injects model/effort flags (see check in section 3).
  check('no models icon in the rail', await page.locator('#sb-models').count() === 0);
  check('no models panel in the DOM', await page.locator('#panel-models').count() === 0);
  // The + lives in the rail (new-tile flyout); the titlebar button is gone.
  check('+ button lives in the rail', await page.locator('#sb-rail #sb-new').count() === 1);
  check('titlebar has no + button', await page.locator('#new-tab-btn').count() === 0);

  // The usage fill sweep plays ONCE: a re-open paints the bars at full width
  // immediately (no 0% two-step), so hover-flicker can't replay the animation.
  await page.hover('#sb-keys');
  await page.waitForTimeout(250);
  await page.hover('#sb-usage');
  const refillW = await page.evaluate(() => document.querySelector('#panel-usage .u-fill').style.width);
  check('fill animation plays once (re-open = full width)', refillW === '83%', refillW);
  // The rail's at-a-glance stack was removed 2026-07-11 (redundant with the
  // panel) — it must not exist in the DOM.
  check('usage glance removed from the rail', await page.locator('#usage-glance').count() === 0);

  await page.hover('#sb-keys');
  await page.waitForTimeout(300);
  check('shortcut panel open', await page.evaluate(() => document.getElementById('panel-keys').classList.contains('open')));
  check('only one panel open', await page.evaluate(() => document.querySelectorAll('.sb-panel.open').length) === 1);

  // hide on mouseleave
  await page.mouse.move(900, 500);
  await page.waitForTimeout(500);
  check('sidebar hides after leave', await page.evaluate(() => document.getElementById('sidebar').classList.contains('hidden')));

  // ── 3. NO model flag is ever injected into a spawn (leftover prefs inert) ──
  await page.evaluate(() => window.__newSession('claude'));
  await page.waitForTimeout(500);
  const claudeSpawn = await page.evaluate(() => window.__stubCalls.filter((c) => c.cmd === 'pty_spawn').pop());
  check('spawn is the bare profile command (no forced model/effort)',
        JSON.stringify(claudeSpawn.args.args) === JSON.stringify(['-NoExit', '-Command', 'claude'])
        // TERMINALAPP_SESSION_ID is the ONLY env TerminalApp adds, and it names
        // the tab so the lead's MCP server can resolve that tab's crew. It is
        // not a model choice for this session: the seeded modelPrefs fixture
        // must still reach neither the args nor the environment.
        && Object.keys(claudeSpawn.args.env || {}).join(',') === 'TERMINALAPP_SESSION_ID'
        && !/model|effort|reasoning|opus|sonnet/i.test(JSON.stringify(claudeSpawn.args.env || {})),
        JSON.stringify(claudeSpawn.args));

  // ── 4. split / close pane on the new single-pane tab ──
  check('new tab is single pane', await page.evaluate(() => window.__tabsInfo()[1].panes.length) === 1);
  await page.evaluate(() => window.__split('v'));
  await page.waitForTimeout(400);
  check('split adds a pane', await page.evaluate(() => window.__tabsInfo()[1].panes.length) === 2);
  check('split tree is a v-split', await page.evaluate(() => window.__tabsInfo()[1].treeSig) === 'v(#,#)');
  const spawnAfterSplit = await page.evaluate(() => window.__stubCalls.filter((c) => c.cmd === 'pty_spawn').pop());
  check('split clones profile', JSON.stringify(spawnAfterSplit.args.args).includes('claude'), JSON.stringify(spawnAfterSplit.args.args));

  // Ctrl+Shift+W closes the focused pane
  await page.keyboard.press('Control+Shift+W');
  await page.waitForTimeout(300);
  check('close pane hotkey works', await page.evaluate(() => window.__tabsInfo()[1].panes.length) === 1);

  // ── 5. add-tile (smart auto-tile), any-harness tile, live-follow panels ──
  // The per-pane hover "+" is GONE (removed 2026-07-09 — no floating + over
  // the terminal); smart auto-tile stays reachable via hotkeys/Split panel.
  check('no pane-add button in panes', await page.locator('.pane-add').count() === 0);
  await page.evaluate(() => window.__split()); // no direction = smart auto-tile
  await page.waitForTimeout(400);
  check('smart split adds a tile', await page.evaluate(() => window.__tabsInfo()[1].panes.length) === 2);
  check('smart auto-tile splits a wide pane sideways', await page.evaluate(() => window.__tabsInfo()[1].treeSig) === 'h(#,#)');

  // ── 5b. unlimited tiles + resizable gutters (split-tree, 2026-07-11) ──
  // Push past the old 4-pane cap: 2 → 6 tiles, all placed by smartPlace.
  for (let i = 0; i < 4; i++) {
    await page.evaluate(() => window.__split());
    await page.waitForTimeout(250);
  }
  check('6 tiles in one tab (old cap was 4)', await page.evaluate(() => window.__tabsInfo()[1].panes.length) === 6);
  check('every tile keeps a usable rect', await page.evaluate(() => {
    const t = window.__tabsInfo()[1];
    const view = document.querySelector(`[data-tab-id="${t.id}"]`);
    return [...view.querySelectorAll('.terminal-pane')].every((c) => {
      const r = c.getBoundingClientRect();
      return r.width > 40 && r.height > 40;
    });
  }));
  check('gutters between all siblings', await page.evaluate(() => {
    const t = window.__tabsInfo()[1];
    const view = document.querySelector(`[data-tab-id="${t.id}"]`);
    return view.querySelectorAll('.split-gutter').length === 5; // n tiles → n-1 boundaries
  }));

  // Drag the first gutter and assert the two siblings' sizes actually change
  // and persist into the tree template.
  // (The first .split-gutter in DOM order belongs to the DEEPEST first split —
  // children render before their parent's gutter — so compare the whole tree
  // template, not the root's sizes.)
  const sizesBefore = await page.evaluate(() => JSON.stringify(window.__tabsInfo()[1].tree));
  const gRect = await page.evaluate(() => {
    const t = window.__tabsInfo()[1];
    const g = document.querySelector(`[data-tab-id="${t.id}"] .split-gutter`);
    const r = g.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, horizontal: getComputedStyle(g.parentElement).flexDirection === 'row' };
  });
  await page.mouse.move(gRect.x, gRect.y);
  await page.mouse.down();
  await page.mouse.move(gRect.horizontal ? gRect.x + 90 : gRect.x, gRect.horizontal ? gRect.y : gRect.y + 90, { steps: 6 });
  await page.mouse.up();
  await page.waitForTimeout(300);
  const sizesAfter = await page.evaluate(() => JSON.stringify(window.__tabsInfo()[1].tree));
  check('gutter drag resizes the tiles', sizesBefore !== sizesAfter, `${sizesBefore} -> ${sizesAfter}`);
  check('resize saved to the workspace', await page.evaluate(() => {
    const live = JSON.stringify(window.__tabsInfo()[1].tree);
    return window.__workspaces().some((w) => JSON.stringify(w.tree) === live);
  }));

  // Trim back down to 2 tiles so the rest of the suite sees the old shape.
  for (let i = 0; i < 4; i++) {
    await page.keyboard.press('Control+Shift+W');
    await page.waitForTimeout(200);
  }
  check('closes collapse the tree back to 2 tiles', await page.evaluate(() => {
    const t = window.__tabsInfo()[1];
    return t.panes.length === 2 && t.treeSig.match(/#/g).length === 2;
  }));
  // The + flyout offers a new tile per harness (replaced the Split & layout
  // panel 2026-07-09 — that rail icon is gone; hotkeys still split/close).
  await showRail(page);
  await page.hover('#sb-new');
  await page.waitForTimeout(300);
  check('+ flyout open', await page.evaluate(() => document.getElementById('panel-new').classList.contains('open')));
  check('+ flyout offers 5 harnesses (Cline removed)', await page.locator('#panel-new .lc-h-chip').count() === 5);
  check('+ flyout has custom-agent plus button', await page.locator('#panel-new .lc-h-add').count() === 1);
  check('+ flyout has no Cline and disables unavailable OpenCode', await page.evaluate(() => {
    const panel = document.getElementById('panel-new');
    const opencode = panel.querySelector('.lc-h-chip[data-profile="opencode"]');
    return !panel.querySelector('.lc-h-chip[data-profile="cline"]')
      && opencode?.getAttribute('aria-disabled') === 'true'
      && opencode.classList.contains('unavailable');
  }));
  check('split rail icon and panel are gone', await page.evaluate(() =>
    !document.getElementById('sb-split') && !document.getElementById('panel-split')));
  await page.locator('#panel-new .lc-h-chip', { hasText: 'Codex' }).click();
  await page.waitForTimeout(500);
  check('+ chip adds a codex tile', await page.evaluate(() => {
    const t = window.__tabsInfo()[1];
    return t.panes.length === 3 && t.profiles.includes('codex');
  }));
  check('sidebar hides after adding a tile', await page.evaluate(() =>
    document.getElementById('sidebar').classList.contains('hidden')));

  // Usage panel ignores tile focus (2026-07-11): it always shows all three
  // wired providers — Claude → Codex → Grok — even with a codex tile focused.
  await showRail(page);
  await page.hover('#sb-usage');
  await page.waitForTimeout(400);
  check('usage shows all three providers with codex focused', await page.evaluate(() => {
    const heads = [...document.querySelectorAll('#panel-usage .u-sec')].map((h) => h.textContent);
    return heads.length === 3 && /^Claude/.test(heads[0]) && /^Codex/.test(heads[1]) && /^Grok/.test(heads[2]) &&
      document.querySelectorAll('#panel-usage .u-row').length === 6;
  }));
  check('usage shows no harness chips', await page.locator('#panel-usage .lc-h-chip').count() === 0);
  await page.keyboard.press('Control+Alt+ArrowRight'); // focus move must not change the panel
  await page.waitForTimeout(300);
  check('usage unchanged after focus move', await page.evaluate(() =>
    document.querySelectorAll('#panel-usage .u-row').length === 6));

  // ── 6. long-press drag rearranges tiles ──
  const centers = await page.evaluate(() =>
    [...document.querySelectorAll('.tab-view.active .terminal-pane')].map((c) => {
      const r = c.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }));
  // The (now two-section, taller) usage flyout can overlap the left pane's
  // center — move off the sidebar and let it hide before pressing.
  await page.mouse.move(760, 420);
  await page.waitForTimeout(500);
  const domBefore = await page.evaluate(() =>
    [...document.querySelectorAll('.tab-view.active .terminal-pane')].map((c) => c.dataset.ptyId));
  await page.mouse.move(centers[0].x, centers[0].y);
  await page.mouse.down();
  await page.waitForTimeout(520); // past the 350ms long-press threshold
  check('long-press lifts the tile', await page.evaluate(() =>
    document.body.classList.contains('tile-dragging')));
  await page.mouse.move(centers[2].x, centers[2].y, { steps: 8 });
  await page.waitForTimeout(320);
  await page.mouse.up();
  await page.waitForTimeout(320);
  // The drag path can pass over (and live-swap with) intermediate tiles, so
  // assert the mechanics rather than one exact permutation: the visual order
  // changed, and it's the same pane set.
  const domAfter = await page.evaluate(() =>
    [...document.querySelectorAll('.tab-view.active .terminal-pane')].map((c) => c.dataset.ptyId));
  check('drag swaps tile slots',
    domBefore.join() !== domAfter.join() && domBefore.slice().sort().join() === domAfter.slice().sort().join(),
    `${domBefore} -> ${domAfter}`);
  check('drag ends clean', await page.evaluate(() =>
    !document.body.classList.contains('tile-dragging') && !document.querySelector('.terminal-pane.dragging')));

  // ── 7. workspaces: auto-saved, launcher-named, rename, reopen, delete ──
  check('workspaces auto-saved', await page.evaluate(() => window.__workspaces().length >= 2));
  await showRail(page);
  await page.hover('#sb-history');
  await page.waitForTimeout(300);
  check('history panel lists workspaces', await page.locator('#panel-history .sb-row').count() >= 2);

  await page.evaluate(() => window.__launcher());
  // Move off the sidebar so its flyout (centered island now) hides and can't
  // cover the launcher's controls.
  await page.mouse.move(760, 320);
  await page.waitForTimeout(500);
  check('launcher shows recent workspaces', await page.locator('.lc-ws').count() >= 1);
  await page.locator('.lc-name').fill('Named WS');
  await page.locator('.lc-launch').click();
  await page.waitForTimeout(600);
  check('launcher name becomes the tab label', await page.evaluate(() =>
    window.__tabsInfo().slice(-1)[0].label) === 'Named WS');
  check('launcher name names the workspace', await page.evaluate(() =>
    window.__workspaces()[0].name) === 'Named WS');

  // The titlebar auto-hides (translated off-viewport) — reveal it to reach the tab.
  await page.evaluate(() => document.getElementById('titlebar').classList.remove('hidden'));
  await page.waitForTimeout(250);
  await page.dblclick('.tab.active .label');
  await page.keyboard.type('Renamed WS');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(300);
  check('tab rename renames the workspace', await page.evaluate(() =>
    window.__workspaces()[0].name) === 'Renamed WS');

  const wsIdx = await page.evaluate(() =>
    window.__workspaces().findIndex((w) => (w.panes || []).length === 4));
  check('4-pane workspace in history', wsIdx >= 0, String(wsIdx));
  const tabsBefore = await page.evaluate(() => window.__tabsInfo().length);
  await showRail(page);
  await page.hover('#sb-history');
  await page.waitForTimeout(300);
  await page.locator('#panel-history .sb-row .sb-row-btn').nth(wsIdx).click();
  await page.waitForTimeout(900);
  check('history reopens the same snap grid', await page.evaluate(() => {
    const t = window.__tabsInfo().slice(-1)[0];
    return t.kind === 'sessions' && t.panes.length === 4 && t.treeSig === 'v(h(#,#),h(#,#))' && t.profiles[1] === 'codex';
  }));
  check('history reopen adds a tab', await page.evaluate(() => window.__tabsInfo().length) === tabsBefore + 1);

  const wsCount = await page.evaluate(() => window.__workspaces().length);
  await showRail(page);
  await page.hover('#sb-history');
  await page.waitForTimeout(300);
  await page.hover('#panel-history .sb-row');
  await page.locator('#panel-history .sb-row .rm').first().click();
  await page.waitForTimeout(200);
  check('history delete removes the entry', await page.evaluate(() =>
    window.__workspaces().length) === wsCount - 1);

  // ── 8. clicking the New-session icon opens the main launcher in a new tab ──
  const tabsBeforeHome = await page.evaluate(() => window.__tabsInfo().length);
  await page.locator('#sb-home').click();
  await page.waitForTimeout(600);
  check('home icon click opens a launcher tab', await page.evaluate(() => {
    const t = window.__tabsInfo().slice(-1)[0];
    return t.kind === 'launcher';
  }) && await page.evaluate(() => window.__tabsInfo().length) === tabsBeforeHome + 1);
  check('sidebar hides after opening the launcher', await page.evaluate(() =>
    document.getElementById('sidebar').classList.contains('hidden')));

  // ── 9. Workers panel (sections / roster / expand report / resume / cancel /
  //       dismiss) — fixture DOM order is Active first: running, done, orphaned ──
  check('workers rail icon present', await page.locator('#sb-workers').count() === 1);
  check('rail badge lit while a fixture is running', await page.evaluate(() =>
    document.getElementById('sb-workers').classList.contains('wk-active')));
  await showRail(page);
  await page.hover('#sb-workers');
  await page.waitForTimeout(500);
  check('workers panel open', await page.evaluate(() =>
    document.getElementById('panel-workers').classList.contains('open')));
  check('panel titled Worker Meeting', await page.evaluate(() =>
    /Worker Meeting/.test(document.querySelector('#panel-workers .sb-title').textContent)));
  check('compact roster has Current / All scope without faking a current meeting', await page.evaluate(() => {
    const buttons = [...document.querySelectorAll('#panel-workers .wk-scope button')];
    return buttons.length === 2 && buttons[0].disabled && buttons[1].classList.contains('on');
  }));
  // ── Live crew switch: retarget a running tab without relaunching it ──
  // A launcher tab has no crew to switch — say so rather than showing a control
  // that would silently do nothing.
  check('the crew switch is inert on a tab that has no crew', await page.evaluate(() => {
    const row = document.querySelector('#panel-workers .wk-crew');
    return !!row && !row.querySelector('.wk-crew-select') && /Open a session tab/i.test(row.textContent);
  }));
  await page.evaluate(() => {
    const session = window.__tabsInfo().find((tab) => tab.kind === 'sessions');
    switchTab(session.id);
  });
  await page.waitForTimeout(200);
  await showRail(page);
  await page.hover('#sb-workers');
  await page.waitForTimeout(500);
  check('flyout offers a crew switch for the focused session tab', await page.evaluate(() => {
    const row = document.querySelector('#panel-workers .wk-crew');
    return !!row && !!row.querySelector('.wk-crew-select') && !!row.querySelector('.wk-crew-model');
  }));
  check('the crew switch reflects the crew that tab launched with', await page.evaluate(() => {
    const select = document.querySelector('#panel-workers .wk-crew-select');
    const options = [...select.options].map((option) => option.value);
    return select.value === 'grok'
      && document.querySelector('#panel-workers .wk-crew-model').value === 'grok-4.5'
      && options.includes('codex')
      && [...select.options].some((option) => option.value === 'opencode' && option.disabled);
  }));
  if (DOCS_SHOTS_DIR) {
    await page.screenshot({ path: path.join(DOCS_SHOTS_DIR, 'terminalapp-worker-flyout.png') });
  }
  const spawnsBeforeRecrew = await page.evaluate(() =>
    window.__stubCalls.filter((call) => call.cmd === 'pty_spawn').length);
  await page.locator('#panel-workers .wk-crew-select').selectOption('claude');
  await page.waitForTimeout(300);
  check('re-crewing a live tab pushes the new crew for the same session id', await page.evaluate(() => {
    const calls = window.__stubCalls.filter((call) =>
      call.cmd === 'worker_broker_call' && call.args.operation === 'set_session_crew');
    const first = calls[0].args.payload;
    const last = calls[calls.length - 1].args.payload;
    return calls.length >= 2 && last.target === 'claude' && last.sessionId === first.sessionId;
  }));
  // THE claim behind picking "live switch": nothing is respawned, nothing is
  // killed. The broker reads the crew fresh on the next delegation.
  check('re-crewing respawns nothing', await page.evaluate(() =>
    window.__stubCalls.filter((call) => call.cmd === 'pty_spawn').length) === spawnsBeforeRecrew);

  check('sections On the clock / Clocked out', await page.evaluate(() => {
    const secs = [...document.querySelectorAll('#panel-workers .wk-sec-name')].map((s) => s.textContent);
    return secs.length === 2 && secs[0] === 'On the clock' && secs[1] === 'Clocked out';
  }));
  check('active count chip lit with 1', await page.evaluate(() => {
    const c = document.querySelector('#panel-workers .wk-count');
    return c && c.textContent === '1' && c.classList.contains('on');
  }));
  check('workers rows rendered (3 fixtures)', await page.locator('#panel-workers .wk-job').count() === 3);
  check('status badges: running spinner first, then succeeded/orphaned', await page.evaluate(() => {
    const b = [...document.querySelectorAll('#panel-workers .wk-badge')];
    return b.length === 3
      && b[0].classList.contains('wk-b-running')
      && b[1].classList.contains('wk-b-succeeded')
      && b[2].classList.contains('wk-b-orphaned');
  }));
  check('rows carry staff names + real labels in meta', await page.evaluate(() => {
    const names = [...document.querySelectorAll('#panel-workers .wk-label')].map((s) => s.textContent);
    const metas = [...document.querySelectorAll('#panel-workers .wk-meta')].map((s) => s.textContent);
    return names.length === 3 && names.every((n) => /^\S+ \S+$/.test(n))
      && metas.some((t) => t.includes('beta-run'))
      && metas.some((t) => t.includes('alpha'))
      && metas.some((t) => t.includes('gamma-orph'));
  }));
  check('orphaned meta says wrapper killed', await page.evaluate(() =>
    [...document.querySelectorAll('#panel-workers .wk-meta')].some((s) => /wrapper killed/i.test(s.textContent))));

  // Expand the done (alpha) row — nth(1) now (Active section renders first)
  await page.locator('#panel-workers .wk-job').nth(1).locator('.sb-row-btn').click();
  await page.waitForTimeout(300);
  check('expanding a row shows the stubbed report', await page.evaluate(() => {
    const pre = document.querySelector('#panel-workers .wk-report');
    return pre && /fixture report for alpha/.test(pre.textContent);
  }));
  check('Open in tile always shown when expanded', await page.locator('#panel-workers .wk-actions .sb-btn', { hasText: 'Open in tile' }).count() === 1);

  // Cancel only on the running row (status=running + non-null pid) — nth(0)
  await page.locator('#panel-workers .wk-job').nth(0).locator('.sb-row-btn').click();
  await page.waitForTimeout(300);
  check('exactly one Cancel button (running job only)', await page.locator('#panel-workers .wk-cancel').count() === 1);
  check('Cancel absent on done/orphaned when only running expanded', await page.evaluate(() => {
    // Accordion: only the open job shows actions; done/orphaned never get Cancel.
    return document.querySelectorAll('#panel-workers .wk-cancel').length === 1
      && document.querySelector('#panel-workers .wk-job.open .wk-cancel') != null
      && document.querySelector('#panel-workers .wk-job.open .wk-badge.wk-b-running') != null;
  }));
  await page.locator('#panel-workers .wk-cancel').click();
  await page.waitForTimeout(200);
  check('cancel routes through canonical job ID without exposing a PID', await page.evaluate(() => {
    const call = window.__stubCalls.filter((entry) => entry.cmd === 'worker_broker_call' && entry.args.operation === 'cancel_worker').pop();
    const legacy = window.__stubCalls.filter((entry) => entry.cmd === 'cancel_worker_job').pop();
    return call && call.args.payload.id === '20260712-001000-run1' && !legacy;
  }));

  // Open in tile → pty_spawn ends with --resume <fixture sessionId>, no model flags
  await page.locator('#panel-workers .wk-job').nth(1).locator('.sb-row-btn').click();
  await page.waitForTimeout(250);
  const tabsBeforeResume = await page.evaluate(() => window.__tabsInfo().length);
  await page.locator('#panel-workers .wk-actions .sb-btn', { hasText: 'Open in tile' }).click();
  await page.waitForTimeout(700);
  check('Open in tile adds a session tab', await page.evaluate(() =>
    window.__tabsInfo().length) === tabsBeforeResume + 1);
  const resumeSpawn = await page.evaluate(() => window.__stubCalls.filter((c) => c.cmd === 'pty_spawn').pop());
  const resumeArgs = resumeSpawn && resumeSpawn.args && resumeSpawn.args.args;
  check('Open in tile spawn ends with --resume <sessionId>',
    Array.isArray(resumeArgs)
      && resumeArgs[resumeArgs.length - 2] === '--resume'
      && resumeArgs[resumeArgs.length - 1] === '63f11a40-fixture-session-aaaa',
    JSON.stringify(resumeArgs));
  check('Open in tile keeps grok profile args (no model/effort flags)',
    Array.isArray(resumeArgs)
      && resumeArgs[0] === '-NoExit'
      && resumeArgs[1] === '-Command'
      && resumeArgs[2] === 'grok'
      && !/model|effort|--model|--effort/i.test(JSON.stringify(resumeArgs)),
    JSON.stringify(resumeArgs));
  check('sidebar hides after Open in tile', await page.evaluate(() =>
    document.getElementById('sidebar').classList.contains('hidden')));

  // Dismiss (hover ✕) and Clear — hide finished rows, persist ids to config
  await showRail(page);
  await page.hover('#sb-workers');
  await page.waitForTimeout(500);
  await page.locator('#panel-workers .wk-job').nth(2).locator('.wk-x').click();
  await page.waitForTimeout(300);
  check('dismiss ✕ hides the finished row', await page.locator('#panel-workers .wk-job').count() === 2);
  check('dismissal persisted to config.workersHidden', await page.evaluate(() => {
    const c = window.__stubCalls.filter((x) => x.cmd === 'save_config_patch').pop();
    return c && c.args && Array.isArray(c.args.patch.workersHidden)
      && c.args.patch.workersHidden.includes('20260712-000100-orph');
  }));
  await page.locator('#panel-workers .wk-clear').click();
  await page.waitForTimeout(300);
  check('Clear empties Clocked out (running row survives)', await page.evaluate(() => {
    return document.querySelectorAll('#panel-workers .wk-job').length === 1
      && document.querySelector('#panel-workers .wk-job .wk-badge').classList.contains('wk-b-running')
      && /Nobody has clocked out yet/.test(document.getElementById('panel-workers').textContent);
  }));

  // Full Meeting Room: a MONITOR, not a composer. The user picks who works
  // (the landing-page crew) and the lead decides everything else, so there is
  // nothing to fill in here — meetings arrive from the lead's own MCP call.
  await page.evaluate(() => document.getElementById('sb-workers').click());
  await page.waitForTimeout(400);
  check('worker icon opens a full Meeting Room tab', await page.evaluate(() => {
    const tabs = window.__tabsInfo();
    return tabs[tabs.length - 1].kind === 'meeting' && !!document.querySelector('.meeting-view.active .mr-shell');
  }));
  // The composer is gone for good: no brief, no assignment cards, no lead
  // chooser, no Start button. If any of this comes back, the user is being asked
  // to do the lead's homework again.
  check('the Meeting Room asks the user for nothing', await page.evaluate(() => {
    const view = document.querySelector('.meeting-view.active');
    return !view.querySelector('.mr-compose, .mr-worker-compose, .mr-lead-select, .mr-textarea, .mr-field')
      && ![...view.querySelectorAll('button')].some((button) => /start meeting/i.test(button.textContent));
  }));
  check('the Meeting Room lists lead-created meetings', await page.evaluate(() => {
    const cards = document.querySelectorAll('.meeting-view.active .mr-index-card');
    return cards.length === 1 && /Fixture orchestration meeting/.test(cards[0].textContent);
  }));
  check('starting a meeting is never something the UI does', await page.evaluate(() =>
    !window.__stubCalls.some((call) => call.cmd === 'worker_broker_call' && call.args.operation === 'delegate_worker')));
  // Opening a meeting is a read — it must not create or mutate anything.
  await page.locator('.meeting-view.active .mr-index-card').first().click();
  await page.waitForTimeout(400);
  check('meeting detail renders lead plus two staff rows', await page.evaluate(() =>
    document.querySelectorAll('.meeting-view.active .mr-roster-row').length === 3));
  check('meeting inspector shows provider, assignment, and normalized report', await page.evaluate(() => {
    const view = document.querySelector('.meeting-view.active');
    return /grok · grok-4\.5/i.test(view.querySelector('.mr-inspector-head .mr-kicker').textContent)
      && /Implement the fixture subsystem/.test(view.querySelector('.mr-task pre').textContent)
      && /Fixture native integration report/.test(view.querySelector('.mr-report').textContent);
  }));
  check('meeting inspector exposes broker-derived artifact paths', await page.evaluate(() =>
    document.querySelectorAll('.meeting-view.active .mr-details').length >= 1));
  check('terminal worker exposes resume and reassign follow-up controls', await page.evaluate(() => {
    const text = document.querySelector('.meeting-view.active .mr-followup').textContent;
    return /Resume worker/.test(text) && /Reassign/.test(text);
  }));
  check('awaiting meeting requires explicit lead verification', await page.locator('.meeting-view.active .mr-primary', { hasText: 'Lead verified' }).count() === 1);
  if (DOCS_SHOTS_DIR) {
    await page.screenshot({ path: path.join(DOCS_SHOTS_DIR, 'terminalapp-meeting-room.png') });
  }
  await page.locator('.meeting-view.active .mr-primary', { hasText: 'Lead verified' }).click();
  await page.waitForTimeout(300);
  check('lead verification updates meeting status', await page.evaluate(() =>
    /verified/.test(document.querySelector('.meeting-view.active .mr-kicker').textContent)));

  await showRail(page);
  await page.hover('#sb-settings');
  await page.waitForTimeout(300);
  check('settings includes persistent worker limits and permissions', await page.evaluate(() => {
    const panel = document.getElementById('panel-settings');
    return /Meeting parallel/.test(panel.textContent)
      && /Global workers/.test(panel.textContent)
      && /Maximum depth/.test(panel.textContent)
      && /Worker permissions/.test(panel.textContent);
  }));
  check('settings repeats worker-only model separation rule', await page.evaluate(() =>
    /Interactive Claude, Codex, Grok, and OpenCode sessions keep their own CLI model and effort choices/.test(document.getElementById('panel-settings').textContent)));
  // Which agent works for you is a per-tab choice on the launcher, so Settings
  // must offer no global default to contradict it, no worker-model default, and
  // no substitution ladder (user call 2026-07-15).
  check('settings offers no default worker target, model, or fallback ladder', await page.evaluate(() => {
    const panel = document.getElementById('panel-settings');
    return !/default target/i.test(panel.textContent)
      && !/worker model/i.test(panel.textContent)
      && !/fallback/i.test(panel.textContent)
      && !panel.querySelector('.sb-chip-row .sb-chip[data-provider]');
  }));

  await page.waitForTimeout(100);
  check('three-way array patches include their pre-mutation base snapshots', await page.evaluate(() => {
    const keys = ['workspaces', 'recentFolders', 'workersHidden'];
    const saves = window.__stubCalls.filter((call) => call.cmd === 'save_config_patch');
    const relevant = saves.filter((call) => keys.some((key) =>
      Object.prototype.hasOwnProperty.call(call.args?.patch || {}, key)));
    return relevant.length > 0 && relevant.every((call) => keys.every((key) =>
      !Object.prototype.hasOwnProperty.call(call.args.patch, key)
        || Array.isArray(call.args.base?.[key])));
  }));
  check('successive recent-folder writes carry progressive bases', await page.evaluate(() => {
    const saves = window.__stubCalls.filter((call) =>
      call.cmd === 'save_config_patch' && Array.isArray(call.args?.patch?.recentFolders));
    return saves.length >= 2
      && saves[0].args.base.recentFolders.length === 0
      && saves[1].args.base.recentFolders.length === saves[0].args.patch.recentFolders.length;
  }));
  check('same-process config writes are serialized in invocation order', await page.evaluate(() => {
    const diag = window.__saveDiagnostics;
    return diag.active === 0
      && diag.maxActive === 1
      && diag.started.length > 1
      && JSON.stringify(diag.started) === JSON.stringify(diag.completed);
  }), JSON.stringify(await page.evaluate(() => window.__saveDiagnostics)));

  await page.close();

  // ── 5. plain profile skips the launcher (verify-script path) ──
  page = await newPage(browser, baseUrl, 'plain', errors, { defaultCwd: 'D:\\Projects\\TerminalApp' });
  check('plain boots a session tab', await page.evaluate(() => window.__tabsInfo()[0].kind) === 'sessions');
  check('plain has an xterm', await page.locator('.terminal-pane.active .xterm').count() === 1);
  const plainSpawn = await page.evaluate(() => window.__stubCalls.find((c) => c.cmd === 'pty_spawn'));
  check('plain spawns powershell', plainSpawn.args.command === 'powershell.exe', plainSpawn.args.command);
  check('plain title = project folder', await page.evaluate(() => document.title) === 'TerminalApp',
        await page.evaluate(() => document.title));

  // ── 6. claude profile boots straight in ──
  const page3 = await newPage(browser, baseUrl, 'claude', errors);
  check('claude boots a session tab', await page3.evaluate(() => window.__tabsInfo()[0].kind) === 'sessions');
  const cSpawn = await page3.evaluate(() => window.__stubCalls.find((c) => c.cmd === 'pty_spawn'));
  check('claude spawn command', JSON.stringify(cSpawn.args.args).includes('claude'), JSON.stringify(cSpawn.args.args));

  // A branded launcher whose CLI is missing must never strand the window with
  // zero tabs. Fall back to the main launcher, where readiness explains why.
  const unavailablePage = await newPage(browser, baseUrl, 'opencode', errors);
  check('unavailable branded boot falls back to the launcher',
    await unavailablePage.evaluate(() => {
      const tabs = window.__tabsInfo();
      return tabs.length === 1 && tabs[0].kind === 'launcher';
    }));
  check('unavailable branded boot does not attempt a dead PTY launch',
    await unavailablePage.evaluate(() =>
      !window.__stubCalls.some((call) => call.cmd === 'pty_spawn')));
  check('fallback launcher keeps the provider reason visible',
    await unavailablePage.locator('.lc-agent[data-profile="opencode"][data-status="unavailable"]').count() === 1
      && /not found/i.test(await unavailablePage.locator('.lc-agent[data-profile="opencode"] .lc-agent-detail').textContent()));
  await unavailablePage.close();

  const customizedBuiltinPage = await newPage(browser, baseUrl, 'default', errors, {
    profiles: {
      opencode: {
        name: 'OpenCode (wrapper)',
        command: 'D:\\Tools\\open-wrapper.exe',
        args: ['--session'],
        cwd: null,
        env: { WRAPPED: '1' },
      },
    },
  });
  const customizedBuiltinChip = customizedBuiltinPage.locator(
    '.lc-pane .lc-h-chip[data-profile="opencode"]');
  check('customized built-in ignores the stock availability probe',
    await customizedBuiltinChip.isEnabled()
      && await customizedBuiltinChip.getAttribute('data-status') === 'ready'
      && /configured command/i.test(await customizedBuiltinChip.getAttribute('title')));
  check('customized built-in readiness explains configured-command mode',
    await customizedBuiltinPage.locator(
      '.lc-agent[data-profile="opencode"][data-status="ready"] .lc-agent-detail').count() === 1
      && /configured command/i.test(await customizedBuiltinPage.locator(
        '.lc-agent[data-profile="opencode"] .lc-agent-detail').textContent()));
  // Quick-start chips were removed; select the customized OpenCode harness in
  // pane 1, then launch via the standalone primary Launch button.
  await customizedBuiltinPage.locator(
    '.lc-pane .lc-h-chip[data-profile="opencode"]').click();
  await customizedBuiltinPage.locator('.lc-launch').click();
  await customizedBuiltinPage.waitForTimeout(700);
  const customizedBuiltinSpawn = await customizedBuiltinPage.evaluate(() =>
    window.__stubCalls.filter((call) => call.cmd === 'pty_spawn').pop());
  check('customized built-in launches its configured command and args',
    customizedBuiltinSpawn.args.profileKey === 'opencode'
      && customizedBuiltinSpawn.args.command === 'D:\\Tools\\open-wrapper.exe'
      && JSON.stringify(customizedBuiltinSpawn.args.args) === JSON.stringify(['--session']),
    JSON.stringify(customizedBuiltinSpawn.args));
  await customizedBuiltinPage.close();

  // ── 7. malformed + legacy workspace migration is safe and deterministic ──
  const workspaceErrorsAt = errors.length;
  const workspacePage = await newPage(browser, baseUrl, 'default', errors, {
    workspaces: WORKSPACE_EDGE_CASES,
  });
  check('malformed workspace fixture still renders the launcher',
    await workspacePage.locator('.launcher').count() === 1);
  check('legacy/new duplicate collapses to one canonical workspace',
    await workspacePage.evaluate(() => {
      const workspaces = window.__workspaces();
      return workspaces.length === 1
        && workspaces[0].tree === 0
        && workspaces[0].sig === '#|claude@d:\\workspace fixture'
        && Array.isArray(workspaces[0].panes)
        && workspaces[0].panes.length === 1;
    }), JSON.stringify(await workspacePage.evaluate(() => window.__workspaces())));
  check('only one recent-workspace card survives sanitation',
    await workspacePage.locator('.lc-ws').count() === 1);
  check('workspace sanitation persists one canonical entry',
    await workspacePage.evaluate(() => window.__stubCalls.some((call) =>
      call.cmd === 'save_config_patch'
        && Array.isArray(call.args?.patch?.workspaces)
        && call.args.patch.workspaces.length === 1
        && call.args.patch.workspaces[0].sig === '#|claude@d:\\workspace fixture')));
  await workspacePage.locator('.lc-ws').click();
  await workspacePage.waitForTimeout(700);
  check('canonical workspace opens as a one-pane Claude session',
    await workspacePage.evaluate(() => {
      const tab = window.__tabsInfo()[0];
      return tab.kind === 'sessions' && tab.panes.length === 1
        && tab.profiles[0] === 'claude' && tab.treeSig === '#';
    }));
  const workspaceErrors = errors.slice(workspaceErrorsAt)
    .filter((e) => !/net::ERR|favicon|Failed to load resource/.test(e));
  check('malformed workspaces cause no console/page errors',
    workspaceErrors.length === 0, workspaceErrors.join(' | ').slice(0, 400));
  await workspacePage.close();

  // ── 8. configured custom profiles remain first-class; only Cline is retired ──
  const customPage = await newPage(browser, baseUrl, 'default', errors, {
    profiles: CUSTOM_PROFILE,
    workspaces: CUSTOM_PROFILE_WORKSPACES,
  });
  const customChip = customPage.locator('.lc-pane .lc-h-chip[data-profile="gemini"]');
  check('configured custom profile appears as an enabled harness',
    await customChip.count() === 1
      && await customChip.isEnabled()
      && await customChip.getAttribute('data-status') === 'ready');
  check('custom profile appears ready without a built-in detection result',
    await customPage.locator('.lc-agent[data-profile="gemini"][data-status="ready"]').count() === 1);
  check('sanitizer preserves configured custom profile and removes retired/unknown entries',
    await customPage.evaluate(() => {
      const workspaces = window.__workspaces();
      return workspaces.length === 1
        && workspaces[0].panes.length === 1
        && workspaces[0].panes[0].profile === 'gemini';
    }), JSON.stringify(await customPage.evaluate(() => window.__workspaces())));
  await customPage.locator('.lc-ws').click();
  await customPage.waitForTimeout(700);
  const customSpawn = await customPage.evaluate(() =>
    window.__stubCalls.filter((call) => call.cmd === 'pty_spawn').pop());
  check('custom workspace launches its configured command and profile key',
    customSpawn.args.profileKey === 'gemini'
      && customSpawn.args.command === 'gemini.exe'
      && JSON.stringify(customSpawn.args.args) === JSON.stringify(['--interactive']),
    JSON.stringify(customSpawn.args));
  await customPage.close();

  // ── 9. + button creates a custom PowerShell instruction with a color ──
  const addPage = await newPage(browser, baseUrl, 'default', errors);
  check('launcher plus opens custom-agent dialog', await (async () => {
    await addPage.locator('.lc-pane .lc-h-add').click();
    await addPage.waitForTimeout(100);
    return await addPage.locator('#profile-dialog').count() === 1
      && await addPage.locator('.profile-dialog h2').textContent() === 'Add a custom instruction';
  })());
  // 'Claude Resume' / `claude --continue` is the sample custom agent: a real
  // instruction that exists on this box. The old sample named a local tool that
  // was uninstalled on 2026-07-15 — keep the sample to something that still exists.
  await addPage.locator('.pd-input').nth(0).fill('Claude Resume');
  await addPage.locator('.pd-input').nth(1).fill('claude --continue');
  await addPage.locator('.pd-swatch').nth(2).click(); // pick a color
  await addPage.locator('.pd-btn.primary').click();
  await addPage.waitForTimeout(200);
  check('dialog closes after adding agent', await addPage.locator('#profile-dialog').count() === 0);
  check('custom agent chip appears and is selected', await addPage.evaluate(() => {
    const chip = document.querySelector('.lc-pane .lc-h-chip[data-profile="claude-resume"]');
    return !!chip && chip.classList.contains('on') && chip.classList.contains('custom')
      && chip.textContent.includes('Claude Resume')
      && chip.querySelector('.dot')?.style.background !== '';
  }));
  check('custom agent appears in readiness rail', await addPage.locator('.lc-agent[data-profile="claude-resume"][data-status="ready"]').count() === 1);
  check('custom profile persisted via save_config_patch', await addPage.evaluate(() => {
    const saves = window.__stubCalls.filter((c) => c.cmd === 'save_config_patch');
    const last = saves[saves.length - 1];
    const p = last && last.args && last.args.patch && last.args.patch.profiles
      && last.args.patch.profiles['claude-resume'];
    return !!p && p.name === 'Claude Resume' && p.command === 'powershell.exe'
      && JSON.stringify(p.args) === JSON.stringify(['-NoExit', '-Command', 'claude --continue'])
      && typeof p.color === 'string' && p.color.startsWith('#');
  }));
  // Launch it and assert spawn shape
  await addPage.locator('.lc-launch').click();
  await addPage.waitForTimeout(500);
  const resumeAgentSpawn = await addPage.evaluate(() =>
    window.__stubCalls.filter((c) => c.cmd === 'pty_spawn').pop());
  check('custom instruction launches as PowerShell -Command',
    resumeAgentSpawn
      && resumeAgentSpawn.args.profileKey === 'claude-resume'
      && resumeAgentSpawn.args.command === 'powershell.exe'
      && JSON.stringify(resumeAgentSpawn.args.args) === JSON.stringify(['-NoExit', '-Command', 'claude --continue']),
    JSON.stringify(resumeAgentSpawn && resumeAgentSpawn.args));
  // Right-click edit + delete path
  const editPage = await newPage(browser, baseUrl, 'default', errors, {
    profiles: {
      'claude-resume': {
        name: 'Claude Resume',
        command: 'powershell.exe',
        args: ['-NoExit', '-Command', 'claude --continue'],
        color: '#e879f9',
        cwd: null,
        env: null,
      },
    },
  });
  await editPage.locator('.lc-pane .lc-h-chip[data-profile="claude-resume"]').click({ button: 'right' });
  await editPage.waitForTimeout(100);
  check('right-click opens edit dialog', await editPage.locator('#profile-dialog .pd-kicker').textContent() === 'Edit agent');
  await editPage.locator('.pd-btn.danger').click();
  await editPage.waitForTimeout(150);
  check('delete removes custom chip', await editPage.locator('.lc-pane .lc-h-chip[data-profile="claude-resume"]').count() === 0);
  check('delete patch sends null profile key', await editPage.evaluate(() => {
    const saves = window.__stubCalls.filter((c) => c.cmd === 'save_config_patch');
    const last = saves[saves.length - 1];
    return last && last.args && last.args.patch && last.args.patch.profiles
      && last.args.patch.profiles['claude-resume'] === null;
  }));
  await editPage.close();
  await addPage.close();

  // ── 10. drag-reorder agent pills and persist profileOrder ──
  const orderPage = await newPage(browser, baseUrl, 'default', errors, {
    profileOrder: ['default', 'claude', 'codex', 'grok', 'opencode'],
  });
  // Seed profileOrder through the stub — newPage options need to support it.
  check('saved profileOrder is honored in chip row', await orderPage.evaluate(() => {
    const keys = [...document.querySelectorAll('.lc-pane .lc-h-chip[data-profile]')]
      .map((c) => c.dataset.profile);
    return keys[0] === 'default' && keys[1] === 'claude' && keys.includes('opencode');
  }), await orderPage.evaluate(() =>
    [...document.querySelectorAll('.lc-pane .lc-h-chip[data-profile]')].map((c) => c.dataset.profile).join(',')));
  // Drag PowerShell (first) onto Claude Code's right half → should move after Claude.
  const psBox = await orderPage.locator('.lc-pane .lc-h-chip[data-profile="default"]').boundingBox();
  const claudeBox = await orderPage.locator('.lc-pane .lc-h-chip[data-profile="claude"]').boundingBox();
  check('reorder drag targets have boxes', !!(psBox && claudeBox));
  if (psBox && claudeBox) {
    await orderPage.mouse.move(psBox.x + psBox.width / 2, psBox.y + psBox.height / 2);
    await orderPage.mouse.down();
    await orderPage.mouse.move(psBox.x + psBox.width / 2 + 24, psBox.y + psBox.height / 2, { steps: 4 });
    await orderPage.mouse.move(
      claudeBox.x + claudeBox.width * 0.8,
      claudeBox.y + claudeBox.height / 2,
      { steps: 8 }
    );
    await orderPage.mouse.up();
    await orderPage.waitForTimeout(200);
  }
  const dragResult = await orderPage.evaluate(() => {
    const keys = [...document.querySelectorAll('.lc-pane .lc-h-chip[data-profile]')]
      .map((c) => c.dataset.profile);
    const saves = window.__stubCalls.filter((c) => c.cmd === 'save_config_patch');
    const orderSave = [...saves].reverse().find((s) =>
      s.args && s.args.patch && Array.isArray(s.args.patch.profileOrder));
    return {
      keys,
      savedOrder: orderSave ? orderSave.args.patch.profileOrder : null,
    };
  });
  check('drag reorders chips in the DOM',
    dragResult.keys[0] === 'claude' && dragResult.keys[1] === 'default',
    JSON.stringify(dragResult.keys));
  check('drag persists profileOrder',
    dragResult.savedOrder
      && dragResult.savedOrder[0] === 'claude'
      && dragResult.savedOrder[1] === 'default',
    JSON.stringify(dragResult.savedOrder));
  // Readiness rail follows the same order.
  check('readiness rail follows profileOrder', await orderPage.evaluate(() => {
    const keys = [...document.querySelectorAll('.lc-agent[data-profile]')]
      .map((a) => a.dataset.profile);
    return keys[0] === 'claude' && keys[1] === 'default';
  }));
  await orderPage.close();

  // The test http server 404s the browser's automatic favicon probe — that
  // console line is harness noise, not an app error (Tauri never even requests
  // one). Real load failures would fail the functional checks above.
  const realErrors = errors.filter((e) => !/net::ERR|favicon|Failed to load resource/.test(e));
  check('no console/page errors', realErrors.length === 0, realErrors.join(' | ').slice(0, 400));

    console.log(`\n${passed} passed, ${failed} failed`);
    if (failed) process.exitCode = 1;
  } finally {
    if (browser) {
      try { await browser.close(); } catch (e) {}
    }
    if (server.listening) {
      await new Promise((resolve) => server.close(resolve));
    }
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
