const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;
// NB: currentMonitor/primaryMonitor are module-level FUNCTIONS in the window
// module, NOT methods on the Window instance (appWindow.currentMonitor is
// undefined). PhysicalSize/PhysicalPosition live in the dpi module.
const { getCurrentWindow, currentMonitor, primaryMonitor } = window.__TAURI__.window;
const { PhysicalSize, PhysicalPosition } = window.__TAURI__.dpi || window.__TAURI__.window || {};

const appWindow = getCurrentWindow();

let config = {};
let profile = 'default';
const BUILTIN_PROFILE_KEYS = ['claude', 'codex', 'grok', 'opencode', 'default'];
// Harnesses that can actually lead a meeting. 'default' (PowerShell) is a shell,
// not an orchestrator, so it is never offered as a lead.
const RETIRED_PROFILE_KEYS = new Set(['cline']);
const BUILTIN_STOCK_SPAWNS = {
  claude: { command: 'powershell.exe', args: ['-NoExit', '-Command', 'claude'] },
  codex: { command: 'powershell.exe', args: ['-NoExit', '-Command', 'codex'] },
  grok: { command: 'powershell.exe', args: ['-NoExit', '-Command', 'grok'] },
  opencode: { command: 'powershell.exe', args: ['-NoExit', '-Command', 'opencode'] },
  default: { command: 'powershell.exe', args: [] },
};
let profileAvailability = Object.create(null);
let availabilityDetectionDegraded = true;
let nextTabId = 1;   // UI tab ids
let nextPtyId = 1;   // PTY/session ids — the key the Rust side stores PTYs under.
                     // A tab now hosts 1-4 sessions, so these are separate counters.
const tabs = []; // { id, kind:'sessions'|'launcher', view, btn, labelSpan, label,
                 //   userNamed, layout, activeSessionId, sessions: [session] }
                 // session = { ptyId, tabId, profile, cwd, term, fitAddon, cell,
                 //             unlistenData, unlistenExit }
let activeTabId = null;

// Fill the monitor but leave a 1px gap on the bottom edge. A borderless window
// that covers the WHOLE monitor (real fullscreen OR a full-monitor maximize) is
// flagged by Windows as a "fullscreen app", which suppresses an auto-hide
// taskbar — it won't slide up even when you hover the edge. The 1px gap is the
// standard Chromium/Electron cure: the window no longer equals the monitor rect,
// so the taskbar reveals normally. F11 still toggles real fullscreen on demand.
async function fillScreenLeavingTaskbarGap() {
  let monitor = null;
  try { monitor = currentMonitor ? await currentMonitor() : null; } catch (e) {}
  if (!monitor) { try { monitor = primaryMonitor ? await primaryMonitor() : null; } catch (e) {} }
  if (!monitor || !PhysicalSize || !PhysicalPosition) {
    await appWindow.maximize();
    return;
  }
  const { position, size } = monitor; // physical pixels

  // A borderless Windows window still carries an invisible resize frame that
  // insets the visible CLIENT (~8px sides, 1px top at 100% DPI). If we just park
  // the outer frame at the monitor origin, the client lands ~8px in and wallpaper
  // shows in the gap. Park at a known point, read where the client actually lands
  // (inner vs outer position), and offset the final placement by that inset so the
  // visible content sits flush at (0,0). Measured, not hardcoded → DPI-safe.
  let insetLeft = 0, insetTop = 0;
  try {
    await appWindow.setPosition(new PhysicalPosition(position.x + 200, position.y + 200));
    const outer = await appWindow.outerPosition();
    const inner = await appWindow.innerPosition();
    insetLeft = inner.x - outer.x;
    insetTop = inner.y - outer.y;
  } catch (e) {}

  // Client = full monitor width, height minus 1px so the window rect never equals
  // the monitor rect (that 1px keeps the auto-hide taskbar un-suppressed).
  await appWindow.setSize(new PhysicalSize(size.width, Math.max(1, size.height - 1)));
  await appWindow.setPosition(new PhysicalPosition(position.x - insetLeft, position.y - insetTop));
}

async function showMainWindow() {
  try { await appWindow.show(); } catch (e) {}
  try { await appWindow.setFocus(); } catch (e) {}
}

async function init() {
  try {
    profile = await invoke('get_profile');
    config = await invoke('load_config');
  } catch (err) {
    console.error('init error', err);
  }
  await sanitizeStoredWorkspaces();
  await detectProfileAvailability();
  document.title = config.profiles?.[profile]?.name || 'Terminal';
  // Opt-in real fullscreen via config; otherwise fill the screen taskbar-friendly.
  try {
    if (config.startFullscreen === true) await appWindow.setFullscreen(true);
    else await fillScreenLeavingTaskbarGap();
  } catch (err) {
    console.warn('window sizing failed:', err);
  }
  await showMainWindow(); // never leave the window hidden, even if sizing threw
  const initialTab = await newTab(profile);
  if (!initialTab && tabs.length === 0) {
    createLauncherTab();
    const blocked = unavailableHarness(profile);
    const profileName = config.profiles?.[profile]?.name || profile;
    showToast(blocked
      ? `${blocked.name} is unavailable: ${blocked.detail}`
      : `${profileName} could not be opened; choose another provider`, false);
  }
  setupUsage();
}

// Provider discovery is a backend convenience, not a startup dependency. Old
// builds/test stubs may not expose the command yet; in that case configured
// profiles remain usable and the UI labels the check as unavailable instead of
// turning every launch action into a dead end.
async function detectProfileAvailability() {
  const configured = config.profiles || {};
  try {
    const detected = await invoke('detect_profile_availability');
    if (!detected || typeof detected !== 'object' || Array.isArray(detected)) {
      throw new Error('availability command returned no provider map');
    }
    const next = Object.create(null);
    for (const key of BUILTIN_PROFILE_KEYS) {
      if (!configured[key]) continue;
      const value = detected[key];
      const available = !!(value && value.available === true);
      next[key] = {
        available,
        detail: value && typeof value.detail === 'string' && value.detail.trim()
          ? value.detail.trim()
          : (available ? 'Command is ready.' : 'Command was not found on this machine.'),
      };
    }
    profileAvailability = next;
    availabilityDetectionDegraded = false;
  } catch (err) {
    const fallback = Object.create(null);
    for (const key of BUILTIN_PROFILE_KEYS) {
      if (!configured[key]) continue;
      fallback[key] = {
        available: true,
        detail: 'Availability check unavailable; launch will use the configured command.',
      };
    }
    profileAvailability = fallback;
    availabilityDetectionDegraded = true;
    console.warn('profile availability check unavailable:', err);
  }
}

// The Terminal profile boots into the launcher landing page; branded exes
// (ClaudeCode/Codex/…) go straight into their tool. `--profile=plain` (used by
// the verify scripts) is any non-"default" profile key, so it skips the landing
// page and falls through to a bare powershell session.
function landingEnabled() {
  return !config.landing || config.landing.enabled !== false;
}

async function newTab(profileKey) {
  if (profileKey === 'default' && landingEnabled()) return createLauncherTab();
  return createSessionTab([{ profile: profileKey }]);
}

// --- Toast ---
// Brief feedback so copy/paste stops failing silently (Windows clipboard is a
// single global lock — a busy clipboard can drop a copy). Explicit copies and
// file/image pastes flash this; copy-on-select stays quiet so dragging doesn't spam.
let toastTimer = null;
function showToast(message, ok = true) {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = message;
  el.className = ok ? 'show' : 'show err';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = ''; }, 1400);
}

// --- Clipboard ---
// WebView2's async clipboard API is permission-gated inside Tauri (readText is
// silently denied), so the native Rust commands are the primary path; the web
// APIs are kept only as fallbacks.
async function clipboardWriteText(text) {
  if (!text) return false;
  try { await invoke('clipboard_set_text', { text }); return true; } catch (e) {}
  try { await navigator.clipboard.writeText(text); return true; } catch (e) {}
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.cssText = 'position:fixed;top:-1000px;opacity:0';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch (e) {}
  ta.remove();
  return ok;
}

async function clipboardReadText() {
  try { return await invoke('clipboard_get_text'); } catch (e) {}
  try { return await navigator.clipboard.readText(); } catch (e) {}
  return '';
}

// Clean text taken from xterm selection before it hits the clipboard.
// TUIs (Claude Code / Grok / Codex) paint space-padded full-width lines and
// often soft-wrap prose without setting the buffer's isWrapped bit, so raw
// getSelection() returns:
//   • trailing pad spaces on every line
//   • hard newlines mid-sentence at the terminal edge
//   • "word          word" runs when isWrapped DID join space-padded cells
// Windows Terminal's "trim trailing whitespace" + a soft-wrap rejoin heuristic
// (line fills ~cols → continuation) is what makes copy feel usable. Without
// this, pasting Claude output into chat/docs looks "really broken".
function normalizeTerminalCopy(text, cols) {
  if (!text) return '';
  let lines = String(text)
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((l) => l.replace(/[ \t\u00a0]+$/g, ''));

  // Soft-wrap rejoin: a line that fills the terminal is almost always a visual
  // wrap, not an intentional paragraph break. Glue to the next non-empty line.
  const width = (cols | 0) > 20 ? (cols | 0) : 0;
  if (width) {
    const joined = [];
    for (let i = 0; i < lines.length; i++) {
      let line = lines[i];
      while (i + 1 < lines.length && line.length >= width - 1) {
        const next = lines[i + 1];
        if (!next) break; // blank line = real paragraph break
        i++;
        const a = line.replace(/[ \t]+$/g, '');
        const b = next.replace(/^[ \t]+/g, '');
        if (a.endsWith('-') && !a.endsWith('--')) line = a.slice(0, -1) + b;
        else if (!a) line = b;
        else if (!b) line = a;
        else line = a + ' ' + b;
      }
      joined.push(line);
    }
    lines = joined;
  }

  // Collapse absurd mid-line space runs left over from padded isWrapped joins
  // ("rather          than" → "rather than"). Leave 1–2 spaces alone (code /
  // alignment). Leading indent is untouched because the pattern needs \S on both sides.
  lines = lines.map((l) => l.replace(/(\S) {3,}(\S)/g, '$1 $2'));

  while (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  // Windows clipboard consumers prefer CRLF (matches xterm's own selectionText).
  return lines.join('\r\n');
}

function copyTermSelection(term, clearAfter) {
  if (!term.hasSelection()) return false;
  const text = normalizeTerminalCopy(term.getSelection(), term.cols);
  clipboardWriteText(text).then((ok) => showToast(ok ? 'Copied' : 'Copy failed', ok));
  if (clearAfter) term.clearSelection();
  return true;
}

// Wrap a path in quotes only when it contains whitespace, so Claude Code's path
// detection still fires on the common (space-free) case.
function quotePath(p) {
  return /\s/.test(p) ? `"${p}"` : p;
}

// --- Tab title helpers ---
// The tab should read as the PROJECT it's running in, not the tool ("Claude
// Code"). We derive that from the working-directory folder name and (optionally)
// keep it live from the terminal title escape sequence the program emits.
function baseName(p) {
  if (!p) return '';
  const s = String(p).replace(/[\\/]+$/, ''); // drop trailing slashes
  const i = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/'));
  return (i >= 0 ? s.slice(i + 1) : s) || s;
}

// Strip control chars / clamp length so an OSC title can't break tab layout.
function cleanTitle(t) {
  var s = String(t || '');
  var out = '';
  for (var i = 0; i < s.length; i++) {
    var c = s.charCodeAt(i);
    if (c >= 32 && c !== 127) out += s[i];
  }
  return out.trim().slice(0, 60);
}

// Generic shell/window titles we never want to clobber the project name with
// (so a bare "Windows PowerShell" doesn't replace a meaningful "Aphotic").
function isGenericTitle(t) {
  const s = cleanTitle(t).toLowerCase();
  if (!s) return true;
  if (/(^|[\\/])(powershell|pwsh|cmd)(\.exe)?$/.test(s)) return true;
  return /^(administrator:\s*)?(windows powershell|powershell|pwsh|command prompt|cmd)$/.test(s);
}

function setTabLabel(tabObj, text) {
  const t = cleanTitle(text);
  if (!t || !tabObj) return;
  tabObj.label = t;
  if (tabObj.labelSpan) tabObj.labelSpan.textContent = t;
  if (tabObj.id === activeTabId) document.title = t;
}

// Tab id currently being renamed inline — switchTab skips refocusing the
// terminal while this is set, so clicking into the editable label (which bubbles
// a tab click) doesn't blur the field and commit early.
let renamingTabId = null;

// Inline-edit a tab label (double-click). Enter / blur commits, Escape cancels;
// an empty name reverts to the previous label. Marks the tab userNamed so an
// emitted terminal title (osc/auto modes) can't later clobber the chosen name.
function startRename(id) {
  const tabObj = tabs.find((t) => t.id === id);
  if (!tabObj || !tabObj.labelSpan) return;
  const span = tabObj.labelSpan;
  if (span.isContentEditable) return;
  const prev = tabObj.label;
  renamingTabId = id;

  span.contentEditable = 'true';
  span.spellcheck = false;
  span.classList.add('editing');
  span.focus();
  try {
    const range = document.createRange();
    range.selectNodeContents(span);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  } catch (e) {}

  let done = false;
  const finish = (commit) => {
    if (done) return;
    done = true;
    span.removeEventListener('keydown', onKey);
    span.removeEventListener('blur', onBlur);
    span.contentEditable = 'false';
    span.classList.remove('editing');
    renamingTabId = null;
    const typed = commit ? cleanTitle(span.textContent) : '';
    setTabLabel(tabObj, typed || prev); // empty/cancel → keep previous
    if (commit && typed) {
      tabObj.userNamed = true;
      saveWorkspace(tabObj, { renamed: true }); // rename names the WORKSPACE
    }
    const active = getActiveTerm();
    if (active) { try { active.focus(); } catch (e) {} }
  };
  const onKey = (ev) => {
    ev.stopPropagation();
    if (ev.key === 'Enter') { ev.preventDefault(); finish(true); }
    else if (ev.key === 'Escape') { ev.preventDefault(); finish(false); }
  };
  const onBlur = () => finish(true);
  span.addEventListener('keydown', onKey);
  span.addEventListener('blur', onBlur);
}

// Paste precedence: files copied from Explorer (paste their paths) → plain text →
// a raw image (saved to a temp PNG, paste its path). For files/images the CLI gets
// a filesystem path, which Claude Code detects and attaches/reads.
//
// Multi-line TEXT paste is hybrid (2026-07-11):
//   • Bracketed paste ON  → normal term.paste (xterm wraps ESC[200~…ESC[201~;
//     newlines become \r inside the brackets and the TUI treats them as content).
//   • Bracketed paste OFF → soft-newline paste: write LF (or config.newlineSequence)
//     between lines via pty_write, same as Shift+Enter. xterm's default paste always
//     turns every \n into \r (Enter/submit), so multi-line paste into Enter-to-send
//     TUIs (Grok, Claude, Codex) would fire one submission per line all at once.
function sessionForTerm(term) {
  for (const t of tabs) {
    if (!t.sessions) continue;
    for (const s of t.sessions) {
      if (s.term === term) return s;
    }
  }
  return null;
}

function bracketedPasteEnabled(term) {
  try {
    return !!(term && term.modes && term.modes.bracketedPasteMode);
  } catch (e) {
    return false;
  }
}

function softPasteText(term, text) {
  // Normalize all OS line endings to a soft newline (insert line, don't submit).
  const softNl = (typeof config.newlineSequence === 'string' && config.newlineSequence) || '\n';
  let data = String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (softNl !== '\n') data = data.split('\n').join(softNl);

  const session = sessionForTerm(term);
  if (session) {
    invoke('pty_write', { tabId: session.ptyId, data })
      .catch((err) => console.warn('pty_write (soft paste) failed:', err));
    return;
  }
  // No session mapping (shouldn't happen for a live pane) — last resort: xterm paste.
  try {
    if (term._core && term._core.coreService && typeof term._core.coreService.triggerDataEvent === 'function') {
      term._core.coreService.triggerDataEvent(data, true);
      return;
    }
  } catch (e) {}
  term.paste(text);
}

function pasteTextIntoTerm(term, text) {
  if (!text) return;
  // Multi-line + no bracketed paste → soft newlines so Enter-to-send TUIs don't
  // submit every line. Single-line, or bracketed-paste apps, keep term.paste.
  if (/[\r\n]/.test(text) && !bracketedPasteEnabled(term)) {
    softPasteText(term, text);
  } else {
    term.paste(text);
  }
}

async function pasteIntoTerm(term) {
  try {
    const files = await invoke('clipboard_get_files');
    if (Array.isArray(files) && files.length) {
      term.paste(files.map(quotePath).join(' '));
      showToast(files.length === 1 ? 'Pasted file path' : `Pasted ${files.length} file paths`);
      term.focus();
      return;
    }
  } catch (e) {}

  const text = await clipboardReadText();
  if (text) {
    pasteTextIntoTerm(term, text);
    term.focus();
    return;
  }

  try {
    const imgPath = await invoke('clipboard_get_image_file');
    if (imgPath) {
      term.paste(quotePath(imgPath));
      showToast('Pasted image path');
    }
  } catch (e) {}
  term.focus();
}

function normalizeCursorStyle(value) {
  return value === 'block' || value === 'underline' || value === 'bar' ? value : 'block';
}

// --- Config persistence ---
// Mirror of the Rust deep_merge: objects fold key-by-key, everything else is
// replaced. null removes a key (used to delete custom profiles). Keeps the
// in-memory config in step with what save_config_patch wrote.
function deepMergeLocal(dst, patch) {
  if (!dst || typeof dst !== 'object' || !patch || typeof patch !== 'object') return;
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) {
      delete dst[k];
      continue;
    }
    if (v && typeof v === 'object' && !Array.isArray(v) &&
        dst[k] && typeof dst[k] === 'object' && !Array.isArray(dst[k])) {
      deepMergeLocal(dst[k], v);
    } else {
      dst[k] = v;
    }
  }
}

const THREE_WAY_ARRAY_KEYS = ['workspaces', 'recentFolders', 'workersHidden'];
let configWriteChain = Promise.resolve();

function cloneConfigData(value) {
  if (value === undefined) return undefined;
  if (typeof structuredClone === 'function') {
    try { return structuredClone(value); } catch (e) {}
  }
  return JSON.parse(JSON.stringify(value));
}

function persistPatch(patch) {
  const clonedPatch = cloneConfigData(patch);
  const baseSnapshot = {};
  // Capture optimistic-array bases BEFORE the synchronous local merge. Rust
  // uses these for a three-way merge when another branded window saved first.
  for (const key of THREE_WAY_ARRAY_KEYS) {
    if (Object.prototype.hasOwnProperty.call(clonedPatch, key)) {
      baseSnapshot[key] = cloneConfigData(Array.isArray(config[key]) ? config[key] : []);
    }
  }

  // UI reads remain synchronous/optimistic, while native writes are queued so
  // two same-process patches cannot reach the backend out of order.
  deepMergeLocal(config, clonedPatch);
  const write = configWriteChain.then(() =>
    invoke('save_config_patch', { patch: clonedPatch, base: baseSnapshot }));
  configWriteChain = write.catch((e) => {
    console.warn('config save failed:', e);
    return null;
  });
  return configWriteChain;
}

function addRecentFolder(cwd) {
  if (!cwd) return;
  const list = Array.isArray(config.recentFolders) ? config.recentFolders.slice() : [];
  const norm = String(cwd).replace(/[\\/]+$/, '');
  if (!norm) return;
  const filtered = list.filter((p) => String(p).toLowerCase() !== norm.toLowerCase());
  filtered.unshift(norm);
  persistPatch({ recentFolders: filtered.slice(0, 10) });
}

// --- Harness metadata (launcher + sidebar) ---
const HARNESS_COLORS = {
  claude: '#d97757',
  codex: '#10a37f',
  grok: '#b8bcc4',
  opencode: '#e0d5c3',
  default: '#4f8cc9',
};

// Palette offered when the user creates a custom agent chip (+ button).
const CUSTOM_COLOR_PALETTE = [
  '#e879f9', '#a78bfa', '#818cf8', '#38bdf8', '#2dd4bf',
  '#34d399', '#fbbf24', '#fb923c', '#f472b6', '#fb7185',
];

function isBuiltinProfile(key) {
  return BUILTIN_PROFILE_KEYS.includes(key);
}

function isCustomProfile(key) {
  return !!key && !isBuiltinProfile(key) && !RETIRED_PROFILE_KEYS.has(key)
    && !!(config.profiles && config.profiles[key]);
}

// Resolve a harness color: explicit profile.color → built-in brand → fallback.
function profileColor(key) {
  const p = config.profiles && config.profiles[key];
  if (p && typeof p.color === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(p.color.trim())) {
    return p.color.trim();
  }
  return HARNESS_COLORS[key] || '#8a93a3';
}

// Pull the PowerShell -Command payload back out of a saved profile so the
// edit dialog can show "claude --continue" instead of the full args array.
function instructionFromProfile(profile) {
  const args = Array.isArray(profile && profile.args) ? profile.args : [];
  for (let i = 0; i < args.length; i++) {
    if (/^-Command$/i.test(args[i]) || args[i] === '-c') {
      return args[i + 1] != null ? String(args[i + 1]) : '';
    }
  }
  if (args.length === 1) return String(args[0]);
  return args.join(' ');
}

function makeProfileKey(name, existingKey) {
  if (existingKey) return existingKey;
  let base = String(name || 'custom')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || 'custom';
  if (isBuiltinProfile(base) || RETIRED_PROFILE_KEYS.has(base)) base = `custom-${base}`;
  const profs = config.profiles || {};
  let key = base;
  let n = 2;
  while (profs[key]) {
    key = `${base}-${n++}`;
  }
  return key;
}

// --- Profile chip order (drag-and-drop, persisted as config.profileOrder) ---
function defaultProfileOrder() {
  const profs = config.profiles || {};
  return BUILTIN_PROFILE_KEYS.filter((key) => profs[key])
    .concat(Object.keys(profs).filter((key) =>
      !BUILTIN_PROFILE_KEYS.includes(key) && !RETIRED_PROFILE_KEYS.has(key) && profs[key]));
}

// Saved order wins; unknown keys drop out; new profiles append after.
function orderedProfileKeys() {
  const profs = config.profiles || {};
  const present = new Set(Object.keys(profs).filter((key) =>
    !RETIRED_PROFILE_KEYS.has(key) && profs[key]));
  const ordered = [];
  const saved = Array.isArray(config.profileOrder) ? config.profileOrder : [];
  for (const key of saved) {
    if (present.has(key) && !ordered.includes(key)) ordered.push(key);
  }
  for (const key of defaultProfileOrder()) {
    if (present.has(key) && !ordered.includes(key)) ordered.push(key);
  }
  return ordered;
}

function persistProfileOrder(keys) {
  const profs = config.profiles || {};
  const present = new Set(Object.keys(profs).filter((key) =>
    !RETIRED_PROFILE_KEYS.has(key) && profs[key]));
  const unique = [];
  for (const key of (Array.isArray(keys) ? keys : [])) {
    if (present.has(key) && !unique.includes(key)) unique.push(key);
  }
  // Keep any profiles the drag row didn't list (shouldn't happen) at the end.
  for (const key of orderedProfileKeys()) {
    if (!unique.includes(key)) unique.push(key);
  }
  persistPatch({ profileOrder: unique });
  notifyHarnessOrderChanged();
}

// After a reorder (or custom add/delete that changes order), refresh every
// open launcher and the open sidebar harness panels so all pill rows match.
function notifyHarnessOrderChanged() {
  for (const tab of tabs) {
    if (tab.kind === 'launcher' && typeof tab._refreshHarnesses === 'function') {
      try { tab._refreshHarnesses(); } catch (e) { /* ignore mid-teardown */ }
    }
  }
  if (sbActivePanel === 'panel-new') {
    const panel = document.getElementById('panel-new');
    if (panel) renderNewTilePanel(panel);
  } else if (sbActivePanel === 'panel-home') {
    const panel = document.getElementById('panel-home');
    if (panel) renderHomePanel(panel);
  } else if (sbActivePanel === 'panel-projects') {
    const panel = document.getElementById('panel-projects');
    if (panel) renderProjectsPanel(panel);
  }
}

// Pointer-based pill reorder. Works on available chips (disabled unavailable
// ones still skip drag because browsers don't deliver events to disabled
// buttons — they keep their slot). Click is suppressed after a real drag.
let harnessChipDrag = null;
let harnessChipDragGlobalsWired = false;

function ensureHarnessChipDragGlobals() {
  if (harnessChipDragGlobalsWired) return;
  harnessChipDragGlobalsWired = true;
  const THRESHOLD = 6;

  window.addEventListener('pointermove', (e) => {
    const drag = harnessChipDrag;
    if (!drag || e.pointerId !== drag.pointerId) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    if (!drag.moved) {
      if (Math.hypot(dx, dy) < THRESHOLD) return;
      drag.moved = true;
      drag.chip.classList.add('dragging');
      drag.container.classList.add('reordering');
      try { drag.chip.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    }
    // Live-reorder: insert before/after the chip under the pointer.
    const stack = document.elementsFromPoint(e.clientX, e.clientY);
    let target = null;
    for (const node of stack) {
      if (!(node instanceof Element)) continue;
      const chip = node.closest('.lc-h-chip[data-profile]');
      if (chip && chip !== drag.chip && drag.container.contains(chip)) {
        target = chip;
        break;
      }
    }
    if (!target) return;
    const rect = target.getBoundingClientRect();
    const before = e.clientX < rect.left + rect.width / 2;
    if (before) {
      if (drag.chip.nextSibling !== target) drag.container.insertBefore(drag.chip, target);
    } else {
      const after = target.nextSibling;
      if (after !== drag.chip) drag.container.insertBefore(drag.chip, after);
    }
    // Keep the + add button pinned at the end of the row.
    const addBtn = drag.container.querySelector('.lc-h-add');
    if (addBtn) drag.container.appendChild(addBtn);
  });

  const endDrag = (e) => {
    const drag = harnessChipDrag;
    if (!drag || (e && e.pointerId !== drag.pointerId)) return;
    harnessChipDrag = null;
    drag.chip.classList.remove('dragging');
    drag.container.classList.remove('reordering');
    try { drag.chip.releasePointerCapture(drag.pointerId); } catch (err) { /* ignore */ }
    if (!drag.moved) return;
    // Suppress the click that browsers fire after pointerup on the same target.
    drag.chip.dataset.dragged = '1';
    const order = [...drag.container.querySelectorAll('.lc-h-chip[data-profile]')]
      .map((c) => c.dataset.profile)
      .filter(Boolean);
    const changed = order.join('\0') !== drag.originOrder.join('\0');
    if (changed) persistProfileOrder(order);
  };

  window.addEventListener('pointerup', endDrag);
  window.addEventListener('pointercancel', endDrag);
}

function wireHarnessReorder(container) {
  if (!container || container.dataset.reorderWired === '1') return;
  container.dataset.reorderWired = '1';
  ensureHarnessChipDragGlobals();
  container.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const chip = e.target.closest('.lc-h-chip[data-profile]');
    if (!chip || !container.contains(chip)) return;
    if (e.target.closest('.lc-h-add')) return;
    harnessChipDrag = {
      container,
      chip,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      moved: false,
      originOrder: [...container.querySelectorAll('.lc-h-chip[data-profile]')]
        .map((c) => c.dataset.profile)
        .filter(Boolean),
    };
  });
}

// Persist a custom agent (name + PowerShell instruction + color). Built-ins
// always launch as powershell -NoExit -Command <instruction>.
function saveCustomProfile({ key, name, instruction, color }) {
  const display = String(name || '').trim();
  const cmd = String(instruction || '').trim();
  if (!display) return { ok: false, error: 'Give the agent a name.' };
  if (!cmd) return { ok: false, error: 'Enter a command or instruction (e.g. claude --continue).' };
  const profileKey = makeProfileKey(display, key || null);
  if (isBuiltinProfile(profileKey) || RETIRED_PROFILE_KEYS.has(profileKey)) {
    return { ok: false, error: 'That name collides with a built-in agent.' };
  }
  const tint = (typeof color === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(color.trim()))
    ? color.trim()
    : CUSTOM_COLOR_PALETTE[Object.keys(config.profiles || {}).length % CUSTOM_COLOR_PALETTE.length];
  const profile = {
    name: display,
    command: 'powershell.exe',
    args: ['-NoExit', '-Command', cmd],
    color: tint,
    cwd: null,
    env: null,
  };
  const isNew = !(config.profiles && config.profiles[profileKey]);
  const patch = { profiles: { [profileKey]: profile } };
  if (isNew) {
    // Append so the new pill lands after the user's current arrangement.
    patch.profileOrder = orderedProfileKeys().concat([profileKey]);
  }
  persistPatch(patch);
  return { ok: true, key: profileKey, profile };
}

function deleteCustomProfile(key) {
  if (!key || isBuiltinProfile(key) || RETIRED_PROFILE_KEYS.has(key)) {
    return { ok: false, error: 'Built-in agents cannot be removed.' };
  }
  if (!config.profiles || !config.profiles[key]) {
    return { ok: false, error: 'That custom agent is already gone.' };
  }
  // null = remove key (deep_merge treats null as delete on both sides).
  persistPatch({
    profiles: { [key]: null },
    profileOrder: orderedProfileKeys().filter((k) => k !== key),
  });
  return { ok: true };
}

// Modal to create or edit a custom agent chip (launcher + button, right-click
// a custom chip). onSaved(key) / onDeleted(key) let the caller re-render.
function openCustomProfileDialog(opts) {
  const options = opts || {};
  const editKey = options.editKey || null;
  const existing = editKey && config.profiles ? config.profiles[editKey] : null;
  const editing = !!(editKey && existing);

  // One dialog at a time.
  const prev = document.getElementById('profile-dialog');
  if (prev) prev.remove();

  const backdrop = el('div', 'profile-dialog-backdrop');
  backdrop.id = 'profile-dialog';
  backdrop.setAttribute('role', 'dialog');
  backdrop.setAttribute('aria-modal', 'true');
  backdrop.setAttribute('aria-label', editing ? 'Edit custom agent' : 'Add custom agent');

  const card = el('div', 'profile-dialog');
  card.appendChild(el('div', 'pd-kicker', editing ? 'Edit agent' : 'New agent'));
  card.appendChild(el('h2', null, editing ? 'Customize this chip' : 'Add a custom instruction'));
  card.appendChild(el('p', 'pd-lead',
    'Runs in PowerShell like the built-ins:  powershell -NoExit -Command <instruction>'));

  const form = el('div', 'pd-form');

  const nameField = el('label', 'pd-field');
  nameField.appendChild(el('span', 'pd-label', 'Name'));
  const nameInput = document.createElement('input');
  nameInput.type = 'text';
  nameInput.className = 'pd-input';
  nameInput.placeholder = 'e.g. Claude Resume';
  nameInput.value = existing ? (existing.name || editKey) : '';
  nameInput.spellcheck = false;
  nameInput.autocomplete = 'off';
  nameField.appendChild(nameInput);

  const cmdField = el('label', 'pd-field');
  cmdField.appendChild(el('span', 'pd-label', 'Instruction'));
  const cmdInput = document.createElement('input');
  cmdInput.type = 'text';
  cmdInput.className = 'pd-input mono';
  cmdInput.placeholder = 'e.g. claude --continue';
  cmdInput.value = existing ? instructionFromProfile(existing) : '';
  cmdInput.spellcheck = false;
  cmdInput.autocomplete = 'off';
  cmdField.appendChild(cmdInput);
  cmdField.appendChild(el('span', 'pd-hint', 'Anything you’d type after starting PowerShell — claude --continue, codex resume, a full path…'));

  const colorField = el('div', 'pd-field');
  colorField.appendChild(el('span', 'pd-label', 'Color'));
  const swatches = el('div', 'pd-swatches');
  let picked = existing && existing.color ? String(existing.color) : CUSTOM_COLOR_PALETTE[0];
  if (!CUSTOM_COLOR_PALETTE.includes(picked.toLowerCase()) && !CUSTOM_COLOR_PALETTE.includes(picked)) {
    // Keep a custom/user hex in the set so it can stay selected.
  }
  const paintSwatches = () => {
    swatches.textContent = '';
    const colors = CUSTOM_COLOR_PALETTE.slice();
    if (picked && !colors.some((c) => c.toLowerCase() === picked.toLowerCase())) {
      colors.unshift(picked);
    }
    for (const c of colors) {
      const sw = el('button', 'pd-swatch' + (c.toLowerCase() === picked.toLowerCase() ? ' on' : ''));
      sw.type = 'button';
      sw.style.background = c;
      sw.title = c;
      sw.setAttribute('aria-label', `Color ${c}`);
      sw.setAttribute('aria-pressed', String(c.toLowerCase() === picked.toLowerCase()));
      sw.addEventListener('click', () => {
        picked = c;
        paintSwatches();
      });
      swatches.appendChild(sw);
    }
  };
  paintSwatches();
  colorField.appendChild(swatches);

  const errEl = el('div', 'pd-error');
  errEl.hidden = true;

  form.append(nameField, cmdField, colorField, errEl);
  card.appendChild(form);

  const actions = el('div', 'pd-actions');
  if (editing) {
    const delBtn = el('button', 'pd-btn danger', 'Delete');
    delBtn.type = 'button';
    delBtn.addEventListener('click', () => {
      const result = deleteCustomProfile(editKey);
      if (!result.ok) {
        errEl.hidden = false;
        errEl.textContent = result.error;
        return;
      }
      close();
      showToast(`Removed ${existing.name || editKey}`);
      if (typeof options.onDeleted === 'function') options.onDeleted(editKey);
    });
    actions.appendChild(delBtn);
  }
  const spacer = el('span', 'pd-spacer');
  actions.appendChild(spacer);
  const cancelBtn = el('button', 'pd-btn', 'Cancel');
  cancelBtn.type = 'button';
  const saveBtn = el('button', 'pd-btn primary', editing ? 'Save' : 'Add agent');
  saveBtn.type = 'button';
  actions.append(cancelBtn, saveBtn);
  card.appendChild(actions);
  backdrop.appendChild(card);
  document.body.appendChild(backdrop);

  const close = () => {
    backdrop.remove();
    document.removeEventListener('keydown', onKey, true);
  };
  const onKey = (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (e.key === 'Enter' && !e.shiftKey) {
      // Capture so the launcher's Enter-to-launch handler never fires under us.
      e.preventDefault();
      e.stopPropagation();
      if (e.target === nameInput || e.target === cmdInput || e.target === saveBtn) {
        saveBtn.click();
      }
    }
  };
  document.addEventListener('keydown', onKey, true);
  cancelBtn.addEventListener('click', close);
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) close();
  });
  saveBtn.addEventListener('click', () => {
    const result = saveCustomProfile({
      key: editing ? editKey : null,
      name: nameInput.value,
      instruction: cmdInput.value,
      color: picked,
    });
    if (!result.ok) {
      errEl.hidden = false;
      errEl.textContent = result.error;
      return;
    }
    close();
    showToast(editing ? `Updated ${result.profile.name}` : `Added ${result.profile.name}`);
    if (typeof options.onSaved === 'function') options.onSaved(result.key, result.profile);
  });

  // Focus the empty field first.
  requestAnimationFrame(() => {
    (nameInput.value ? cmdInput : nameInput).focus();
    (nameInput.value ? cmdInput : nameInput).select();
  });
  return close;
}

function harnessList() {
  const profs = config.profiles || {};
  const keys = orderedProfileKeys();
  return keys.map((k) => {
    const isBuiltin = BUILTIN_PROFILE_KEYS.includes(k);
    const stock = BUILTIN_STOCK_SPAWNS[k];
    const configuredArgs = Array.isArray(profs[k]?.args) ? profs[k].args : [];
    const usesStockSpawn = isBuiltin && !!stock
      && profs[k]?.command === stock.command
      && configuredArgs.length === stock.args.length
      && configuredArgs.every((arg, index) => arg === stock.args[index]);
    const readiness = usesStockSpawn
      ? (profileAvailability[k] || {
          available: availabilityDetectionDegraded,
          detail: availabilityDetectionDegraded
            ? 'Availability check unavailable; launch will use the configured command.'
            : 'Availability status was not returned for this provider.',
        })
      : {
          available: true,
          detail: isBuiltin
            ? 'Customized built-in profile will use its configured command.'
            : (instructionFromProfile(profs[k])
              ? `Custom: ${instructionFromProfile(profs[k])}`
              : 'Custom profile will use its configured command.'),
        };
    return {
      key: k,
      name: (profs[k] && profs[k].name) || k,
      color: profileColor(k),
      custom: !isBuiltin,
      available: readiness.available === true,
      detail: readiness.detail,
    };
  });
}

function harnessInfo(profileKey) {
  return harnessList().find((h) => h.key === profileKey) || null;
}

function unavailableHarness(profileKey) {
  const harness = harnessInfo(profileKey);
  return harness && !harness.available ? harness : null;
}

function markHarnessControl(control, harness) {
  control.dataset.profile = harness.key;
  control.dataset.status = harness.available ? 'ready' : 'unavailable';
  control.classList.toggle('ready', harness.available);
  control.classList.toggle('unavailable', !harness.available);
  // Don't use the disabled attribute on pill chips — it blocks pointer events
  // and prevents drag-reorder. Unavailable chips stay non-selectable via click
  // handlers + aria-disabled, and still look dimmed via the .unavailable CSS.
  // Sidebar rows (not chips) still use disabled for a simple non-actionable state.
  const isChip = control.classList.contains('lc-h-chip');
  if (isChip) {
    control.disabled = false;
    control.classList.add('reorderable');
    control.setAttribute('aria-disabled', harness.available ? 'false' : 'true');
  } else if (!harness.available) {
    control.disabled = true;
    control.setAttribute('aria-disabled', 'true');
  } else {
    control.disabled = false;
    control.setAttribute('aria-disabled', 'false');
  }
  const baseTitle = harness.detail || (harness.available
    ? `${harness.name} is ready.`
    : `${harness.name} is not available on this machine.`);
  if (isChip) {
    control.title = harness.custom
      ? `${baseTitle}\nDrag to rearrange. Right-click to edit or delete.`
      : `${baseTitle}\nDrag to rearrange.`;
  } else {
    control.title = baseTitle;
  }
  return control;
}

// Tiny DOM helper — all user/config-derived strings go through textContent.
function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

// --- Tiled layouts ---
// A tab's sessions live in one CSS grid; each layout maps sessions (in order)
// onto grid areas a/b/c/d.
// --- Split-tree layout (2026-07-11, replaced the fixed 1-4 named grids) ---
// A session tab's layout is a TREE: leaves are panes; a split arranges its
// children horizontally ('h', side by side) or vertically ('v', stacked) with
// per-child fractional sizes. A split holds ANY number of children (a whole
// row/column of tiles), tile count is unbounded, and every boundary between
// siblings is a draggable gutter — freely resizable, persisted per workspace.
//
// LAYOUTS survives only as the launcher's preset picker: each preset maps to a
// starting tree via PRESET_TREES. Templates (persisted in workspaces) are the
// same tree shape with pane INDEXES as leaves: 0 | { d:'h'|'v', k:[...], s:[...] }.
const LAYOUTS = {
  '1':     { cells: 1, cols: '1fr',         rows: '1fr',     areas: '"a"' },
  '2h':    { cells: 2, cols: '1fr 1fr',     rows: '1fr',     areas: '"a b"' },
  '2v':    { cells: 2, cols: '1fr',         rows: '1fr 1fr', areas: '"a" "b"' },
  '3main': { cells: 3, cols: '3fr 2fr',     rows: '1fr 1fr', areas: '"a b" "a c"' },
  '3cols': { cells: 3, cols: '1fr 1fr 1fr', rows: '1fr',     areas: '"a b c"' },
  '4grid': { cells: 4, cols: '1fr 1fr',     rows: '1fr 1fr', areas: '"a b" "c d"' },
};
const AREA_NAMES = ['a', 'b', 'c', 'd'];

const PRESET_TREES = {
  '1':     () => 0,
  '2h':    () => ({ d: 'h', k: [0, 1] }),
  '2v':    () => ({ d: 'v', k: [0, 1] }),
  '3main': () => ({ d: 'h', k: [0, { d: 'v', k: [1, 2] }], s: [0.58, 0.42] }),
  '3cols': () => ({ d: 'h', k: [0, 1, 2] }),
  '4grid': () => ({ d: 'v', k: [{ d: 'h', k: [0, 1] }, { d: 'h', k: [2, 3] }] }),
};

function tLeaf(pty) { return { t: 'leaf', pty }; }
function tSplit(dir, kids, sizes) {
  return { t: 'split', dir, kids, sizes: sizes && sizes.length === kids.length ? sizes.slice() : kids.map(() => 1 / kids.length) };
}

// Template (index leaves) ↔ live tree (pty leaves)
function bindTemplate(tpl, ptys) {
  if (typeof tpl === 'number') return tLeaf(ptys[tpl]);
  return tSplit(tpl.d, tpl.k.map((k) => bindTemplate(k, ptys)), Array.isArray(tpl.s) ? tpl.s : null);
}
function treeTemplate(node, indexOf) {
  if (node.t === 'leaf') return indexOf(node.pty);
  return {
    d: node.dir,
    k: node.kids.map((k) => treeTemplate(k, indexOf)),
    s: node.sizes.map((s) => Math.round(s * 1000) / 1000),
  };
}
function templateLeafCount(tpl) {
  if (typeof tpl === 'number') return 1;
  return tpl.k.reduce((n, k) => n + templateLeafCount(k), 0);
}
// Structure signature (test hook + workspace identity): 'v(h(#,#),h(#,#))'
function treeSig(node) {
  if (!node) return '';
  if (node.t === 'leaf') return '#';
  return node.dir + '(' + node.kids.map(treeSig).join(',') + ')';
}
// Balanced near-square template for N panes with no saved shape (old
// workspaces, odd counts): rows of equal columns.
function balancedTemplate(n) {
  if (n <= 1) return 0;
  const cols = Math.ceil(Math.sqrt(n));
  const rows = [];
  for (let i = 0; i < n; i += cols) {
    const row = [];
    for (let j = i; j < Math.min(i + cols, n); j++) row.push(j);
    rows.push(row.length === 1 ? row[0] : { d: 'h', k: row });
  }
  return rows.length === 1 ? rows[0] : { d: 'v', k: rows };
}
function presetTemplateFor(layoutId, n) {
  const preset = PRESET_TREES[layoutId] && PRESET_TREES[layoutId]();
  return preset && templateLeafCount(preset) === n ? preset : balancedTemplate(n);
}

function treeFind(node, pty, parent, idx) {
  if (!node) return null;
  if (node.t === 'leaf') return node.pty === pty ? { node, parent, index: idx } : null;
  for (let i = 0; i < node.kids.length; i++) {
    const hit = treeFind(node.kids[i], pty, node, i);
    if (hit) return hit;
  }
  return null;
}

// Split pane `pty` along `dir`, placing `newPty` after it. If the pane's
// parent already splits in that direction the new tile JOINS the row/column
// (siblings shrink proportionally — this is how a row/column grows without
// bound); otherwise the leaf becomes a 50/50 sub-split.
function treeSplit(tab, pty, dir, newPty) {
  const hit = treeFind(tab.tree, pty, null, -1);
  if (!hit) {
    tab.tree = tab.tree ? tSplit(dir, [tab.tree, tLeaf(newPty)]) : tLeaf(newPty);
    return;
  }
  const { parent, index } = hit;
  if (parent && parent.dir === dir) {
    const share = 1 / (parent.kids.length + 1);
    parent.sizes = parent.sizes.map((s) => s * (1 - share));
    parent.kids.splice(index + 1, 0, tLeaf(newPty));
    parent.sizes.splice(index + 1, 0, share);
  } else if (parent) {
    parent.kids[index] = tSplit(dir, [hit.node, tLeaf(newPty)]);
  } else {
    tab.tree = tSplit(dir, [hit.node, tLeaf(newPty)]);
  }
}

// Remove pane `pty`; a split left with one child collapses into it. Returns
// the new root (null when the tree was just that leaf).
function pruneLeaf(node, pty) {
  if (!node) return null;
  if (node.t === 'leaf') return node.pty === pty ? null : node;
  for (let i = 0; i < node.kids.length; i++) {
    const rep = pruneLeaf(node.kids[i], pty);
    if (rep === null) {
      node.kids.splice(i, 1);
      node.sizes.splice(i, 1);
      const total = node.sizes.reduce((a, b) => a + b, 0) || 1;
      node.sizes = node.sizes.map((s) => s / total);
      break;
    } else if (rep !== node.kids[i]) {
      node.kids[i] = rep;
    }
  }
  return node.kids.length === 1 ? node.kids[0] : node;
}

// Pick where a new tile goes when the caller didn't say: split the LARGEST
// tile (keeps the layout balanced), along its longer axis (wide → side by
// side, tall → stacked) — "the app knows where to add which tile".
function smartPlace(tab, newPty, prefer, targetPty) {
  if (tab.sessions.length <= 1 || !tab.tree) {
    tab.tree = tLeaf(newPty);
    return;
  }
  let target = targetPty != null ? tab.sessions.find((s) => s.ptyId === targetPty) : null;
  if (!target) {
    let best = -1;
    for (const s of tab.sessions) {
      if (s.ptyId === newPty) continue;
      const r = s.cell.getBoundingClientRect();
      const area = r.width * r.height;
      if (area > best) { best = area; target = s; }
    }
  }
  if (!target) target = tab.sessions[0];
  let dir = prefer;
  if (!dir) {
    let r = target.cell.getBoundingClientRect();
    if (!r.width || !r.height) r = tab.view.getBoundingClientRect();
    dir = (r.width || 1) >= (r.height || 1) ? 'h' : 'v';
  }
  treeSplit(tab, target.ptyId, dir, newPty);
}

// --- Gutter (the draggable boundary between two split siblings) ---
const GUTTER_MIN_PX = 60; // a tile can't be squeezed thinner than this

function makeGutter(tab, node, i) {
  const g = el('div', 'split-gutter');
  g.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const horizontal = node.dir === 'h';
    const box = g.parentElement;
    const boxRect = box.getBoundingClientRect();
    const total = Math.max(horizontal ? boxRect.width : boxRect.height, 1);
    const startPos = horizontal ? e.clientX : e.clientY;
    const a0 = node.sizes[i - 1];
    const pair = a0 + node.sizes[i];
    const minFrac = Math.min(pair / 2, Math.max(0.05, GUTTER_MIN_PX / total));
    const kidEls = [...box.children].filter((c) => !c.classList.contains('split-gutter'));
    g.classList.add('dragging');
    document.body.classList.add(horizontal ? 'gd-h' : 'gd-v');
    let raf = 0;
    const onMove = (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const delta = ((horizontal ? ev.clientX : ev.clientY) - startPos) / total;
      const a = Math.min(Math.max(a0 + delta, minFrac), pair - minFrac);
      node.sizes[i - 1] = a;
      node.sizes[i] = pair - a;
      kidEls[i - 1].style.flexGrow = String(node.sizes[i - 1] * 1000);
      kidEls[i].style.flexGrow = String(node.sizes[i] * 1000);
      if (!raf) raf = requestAnimationFrame(() => { raf = 0; fitTab(tab); });
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove, true);
      window.removeEventListener('mouseup', onUp, true);
      g.classList.remove('dragging');
      document.body.classList.remove('gd-h', 'gd-v');
      fitTab(tab);
      saveWorkspace(tab); // tile sizes are part of the workspace
    };
    window.addEventListener('mousemove', onMove, true);
    window.addEventListener('mouseup', onUp, true);
  });
  return g;
}

// Render the tab's tree into nested flex boxes. Pane cells are MOVED into the
// fresh wrapper structure (xterm instances survive the re-parent; the fit pass
// right after repaints). FLIP-animated exactly like the old grid: cells are
// measured before the rebuild, pinned to their old rect, then released so they
// glide/scale into place; brand-new tiles scale in (.pane-enter).
function renderTree(tab) {
  if (tab.kind !== 'sessions') return;
  const animate = tab.id === activeTabId && tab.view.classList.contains('active');
  const before = new Map();
  if (animate) {
    for (const s of tab.sessions) {
      if (!s._laidOut) continue; // fresh tile → enter animation, not FLIP
      if (s.cell.classList.contains('dragging')) continue; // pointer owns it
      const r = s.cell.getBoundingClientRect();
      if (r.width && r.height) before.set(s.ptyId, r);
    }
  }

  const build = (node) => {
    if (node.t === 'leaf') {
      const s = tab.sessions.find((x) => x.ptyId === node.pty);
      return s ? s.cell : null;
    }
    const box = el('div', 'split-box ' + (node.dir === 'h' ? 'sb-h' : 'sb-v'));
    node.kids.forEach((kid, i) => {
      if (i > 0) box.appendChild(makeGutter(tab, node, i));
      const kidEl = build(kid);
      if (kidEl) {
        kidEl.style.flexGrow = String((node.sizes[i] || 1 / node.kids.length) * 1000);
        kidEl.style.flexShrink = '1';
        kidEl.style.flexBasis = '0px';
        box.appendChild(kidEl);
      }
    });
    return box;
  };
  const rootEl = tab.tree ? build(tab.tree) : null;
  while (tab.view.firstChild) tab.view.firstChild.remove(); // stale wrappers only — cells moved above
  if (rootEl) {
    rootEl.style.flexGrow = '1';
    rootEl.style.flexShrink = '1';
    rootEl.style.flexBasis = '0px';
    tab.view.appendChild(rootEl);
  }
  tab.view.classList.toggle('multi', tab.sessions.length > 1);

  if (animate) {
    for (const s of tab.sessions) {
      const cell = s.cell;
      if (cell.classList.contains('dragging')) continue; // pointer owns it
      const b = before.get(s.ptyId);
      if (!b) {
        cell.classList.remove('pane-enter');
        void cell.offsetWidth; // restart the animation if the class was present
        cell.classList.add('pane-enter');
        continue;
      }
      const a = cell.getBoundingClientRect();
      if (!a.width || !a.height) continue;
      const dx = b.left - a.left;
      const dy = b.top - a.top;
      const sx = b.width / a.width;
      const sy = b.height / a.height;
      if (!dx && !dy && Math.abs(sx - 1) < 0.002 && Math.abs(sy - 1) < 0.002) continue;
      cell.classList.remove('pane-enter'); // FLIP owns the transform now
      cell.style.transition = 'none';
      cell.style.transform = `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})`;
      void cell.offsetWidth; // commit the pinned frame before releasing
      cell.style.transition = 'transform 0.22s var(--ease)';
      cell.style.transform = '';
      clearTimeout(cell._flipTimer);
      cell._flipTimer = setTimeout(() => { cell.style.transition = ''; }, 260);
    }
  }
  for (const s of tab.sessions) s._laidOut = true;
  fitTab(tab);
}

function fitTab(tab) {
  if (!tab || tab.kind !== 'sessions') return;
  requestAnimationFrame(() => {
    for (const s of tab.sessions) {
      if (s.fitAddon) { try { s.fitAddon.fit(); } catch (e) {} }
    }
  });
}

// --- Session/tab lookups ---
function getActiveTab() {
  return tabs.find((t) => t.id === activeTabId) || null;
}

function getActiveSession() {
  const tab = getActiveTab();
  if (!tab || !tab.sessions.length) return null;
  return tab.sessions.find((s) => s.ptyId === tab.activeSessionId) || tab.sessions[0];
}

function getActiveTerm() {
  const s = getActiveSession();
  return s ? s.term : null;
}

function sessionFromElement(target) {
  const paneEl = target && target.closest ? target.closest('.terminal-pane') : null;
  if (!paneEl) return null;
  const ptyId = Number(paneEl.dataset.ptyId);
  for (const t of tabs) {
    const s = t.sessions.find((s) => s.ptyId === ptyId);
    if (s) return s;
  }
  return null;
}

// The focused pane of the ACTIVE tab also carries the legacy `active` class —
// purely a marker (no CSS binds to it) kept for the CDP verify scripts, which
// target '.terminal-pane.active' from the 1-pane-per-tab days.
function syncActivePaneClass() {
  for (const t of tabs) {
    const act = t.sessions.find((s) => s.ptyId === t.activeSessionId) || t.sessions[0] || null;
    for (const s of t.sessions) {
      s.cell.classList.toggle('active', t.id === activeTabId && s === act);
    }
  }
}

function focusSession(session, opts = {}) {
  const tab = tabs.find((t) => t.id === session.tabId);
  if (!tab) return;
  tab.activeSessionId = session.ptyId;
  for (const s of tab.sessions) s.cell.classList.toggle('focused', s === session);
  syncActivePaneClass();
  if (!opts.skipTermFocus && session.term) {
    try { session.term.focus(); } catch (e) {}
  }
}

// --- Tab shell (button + view) shared by session tabs and the launcher ---
function makeTabShell(label, viewClass) {
  const id = nextTabId++;
  const view = el('div', viewClass);
  view.dataset.tabId = String(id);
  document.getElementById('terminals').appendChild(view);

  const btn = el('div', 'tab');
  btn.title = 'Double-click to rename';
  const labelSpan = el('span', 'label', label);
  const closeSpan = el('span', 'close', '×');
  btn.append(labelSpan, closeSpan);
  closeSpan.addEventListener('click', (e) => {
    e.stopPropagation();
    closeTab(id);
  });
  btn.addEventListener('click', () => switchTab(id));
  // Double-click the label to rename the tab (Claude Code's /rename has no
  // terminal-title escape, so the name can't be read automatically — you set it
  // here, like typing a name into /rename). Per-session; the folder name is the
  // default until renamed.
  labelSpan.addEventListener('dblclick', (e) => {
    e.preventDefault();
    e.stopPropagation();
    startRename(id);
  });
  document.getElementById('tabs').appendChild(btn);

  return { id, view, btn, labelSpan, label };
}

function removeTabShell(tab) {
  const idx = tabs.findIndex((t) => t.id === tab.id);
  if (idx === -1) return;
  tab.view.remove();
  tab.btn.remove();
  tabs.splice(idx, 1);
  if (tabs.length === 0) {
    appWindow.close();
  } else if (activeTabId === tab.id) {
    const next = tabs[Math.min(idx, tabs.length - 1)];
    switchTab(next.id);
  }
}

// --- Session tabs (1-4 tiled PTY panes) ---
// specs: [{ profile, cwd }]; layoutId optional (defaults by count);
// opts.name — a user-chosen workspace name (launcher's name field): it becomes
// the tab label and names the workspace, same as a double-click rename.
async function createSessionTab(specs, layoutId, opts = {}) {
  if (!Array.isArray(specs) || !specs.length) return;
  for (const spec of specs) {
    const key = spec && spec.profile;
    if (RETIRED_PROFILE_KEYS.has(key)) {
      showToast(`${config.profiles?.[key]?.name || key} is no longer supported`, false);
      return null;
    }
    const blocked = spec.workerSpawn ? null : unavailableHarness(key);
    if (blocked) {
      showToast(`${blocked.name} is unavailable: ${blocked.detail}`, false);
      return null;
    }
  }
  // no pane cap — the split tree holds any number of tiles

  const firstCfg = (config.profiles && config.profiles[specs[0].profile]) || {};
  const firstCwd = specs[0].cwd || firstCfg.cwd || config.defaultCwd || null;
  const profileName = firstCfg.name || specs[0].profile || 'shell';
  // Tab label = the PROJECT (working-directory folder name), not the tool name.
  // tabTitle config: 'cwd' (default — folder name) | 'auto' (folder name, then
  // adopt non-generic terminal titles the program emits) | 'osc' (always adopt
  // emitted titles) | 'profile' (old behavior — the profile's name).
  const titleMode = config.tabTitle || 'cwd';
  let label = titleMode === 'profile' ? profileName : (baseName(firstCwd) || profileName);
  if (specs.length > 1) label += ' +' + (specs.length - 1);
  const customName = cleanTitle(opts.name || '');
  if (customName) label = customName;

  const shell = makeTabShell(label, 'tab-view');
  const tab = {
    ...shell,
    kind: 'sessions',
    tree: null, // split-tree layout — built as sessions are created
    sessions: [],
    activeSessionId: null,
    userNamed: !!customName, // a launcher-named workspace wins over OSC titles
    // This tab IS the "instance" that remembers its crew. Every pane inherits the
    // id, so a lead in any tile resolves the same crew, and re-crewing the tab
    // re-crews all of them at once.
    sessionId: newSessionId(),
    // Every session tab is crewed, including quick-launch chips and reopened
    // pre-crew workspaces: they inherit the last pick rather than silently
    // diverging from whatever the launcher last showed.
    crew: normalizeCrew(opts.crew || seedCrew()),
  };
  // Register before the first spawn: a lead can call get_worker_crew the instant
  // its MCP server starts, which is well before this function returns.
  const crewRegistered = await pushCrew(tab.sessionId, tab.crew);
  // A hired crew the broker never heard about degrades to "no workers" — the
  // lead just gets NO_CREW_HINT — but silently is the wrong way to do that.
  if (tab.crew.target && !crewRegistered) {
    showToast('Crew not registered — this tab runs without workers', false);
  }
  if (opts.wsId) tab.workspaceId = opts.wsId; // reopening a workspace keeps its entry
  // Compat: the verify scripts (and old muscle memory) read tabs[0].term from
  // the 1-pane-per-tab days — keep it resolving to the first pane's terminal.
  Object.defineProperty(tab, 'term', {
    get() { return tab.sessions[0] ? tab.sessions[0].term : null; },
  });
  tabs.push(tab);
  switchTab(tab.id); // visible before terminals open, so fit can measure

  for (const spec of specs) {
    await createSession(tab, spec);
  }
  // A saved workspace tree or a launcher preset overrides the default
  // smart-split arrangement the sessions landed in.
  const tpl = opts.tree || (layoutId && presetTemplateFor(layoutId, tab.sessions.length));
  if (tpl && templateLeafCount(tpl) === tab.sessions.length) {
    tab.tree = bindTemplate(tpl, tab.sessions.map((s) => s.ptyId));
    renderTree(tab);
  }
  const first = tab.sessions[0];
  if (first) focusSession(first);
  saveWorkspace(tab, { renamed: !!customName }); // a launcher name names the workspace
  return tab;
}

// Resolve a profile into what pty_spawn needs. The tool is spawned EXACTLY as
// the profile defines it — no model/effort flags are ever injected (user call
// 2026-07-09: never force a model default; each CLI's own /model choice is the
// only authority). The old modelPrefs/modelControl folding lived here.
function buildSpawnSpec(profileKey, cwdOverride) {
  const p = (config.profiles && config.profiles[profileKey]) || {};
  const args = Array.isArray(p.args) ? p.args.slice() : [];
  const env = p.env ? Object.assign({}, p.env) : {};
  return {
    command: p.command || 'powershell.exe',
    args,
    cwd: cwdOverride || p.cwd || config.defaultCwd || null,
    env: Object.keys(env).length ? env : null,
  };
}

async function createSession(tab, spec) {
  const ptyId = nextPtyId++;
  const profileKey = spec.profile;
  // Interactive worker resumes arrive as a complete adapter-generated spawn
  // specification from the broker. Ordinary sessions always use the profile
  // verbatim through buildSpawnSpec and remain model/effort-neutral.
  const spawn = spec.workerSpawn ? {
    command: spec.workerSpawn.command,
    args: Array.isArray(spec.workerSpawn.args) ? spec.workerSpawn.args.slice() : [],
    cwd: spec.workerSpawn.cwd || spec.cwd || null,
    env: spec.workerSpawn.env || null,
  } : buildSpawnSpec(profileKey, spec.cwd);
  // Legacy Grok rows retain their old resume seam until they are opened through
  // the canonical broker projection. Never fold this into buildSpawnSpec.
  if (!spec.workerSpawn && Array.isArray(spec.extraArgs) && spec.extraArgs.length) {
    spawn.args = spawn.args.concat(spec.extraArgs);
  }
  // Tell this tile which tab it belongs to, so the MCP server it starts (a
  // grandchild of this PTY) can resolve the tab's crew. This is NOT the
  // model/effort injection that is banned here: it names the tab, carries no
  // model for THIS session, and changes nothing about how the CLI is invoked —
  // the tile still runs exactly what its profile defines. A worker resume
  // (`workerSpawn`) is a broker-authored invocation and is left untouched.
  if (!spec.workerSpawn && tab.sessionId) {
    spawn.env = Object.assign({}, spawn.env || {}, { TERMINALAPP_SESSION_ID: tab.sessionId });
  }
  const profileCfg = (config.profiles && config.profiles[profileKey]) || {};

  // Sequence written to the PTY for Shift+Enter (insert newline, don't submit).
  // Default \n (0x0A / LF) — the portable "insert newline" that Claude Code and
  // Codex accept (same as their built-in Ctrl+J). Overridable per config.
  const newlineSeq = (typeof config.newlineSequence === 'string' && config.newlineSequence) || '\n';

  const cell = el('div', 'terminal-pane');
  cell.dataset.ptyId = String(ptyId);
  tab.view.appendChild(cell);

  const themeCfg = config.theme || {};
  const isCodex = profileKey === 'codex';

  // CLAUDE / DEFAULT: pre-flicker-fix settings, untouched. Don't add cursor
  // experiments here without gating on isCodex.
  const baseOpts = {
    fontFamily: config.fontFamily || 'Cascadia Mono, Consolas, monospace',
    fontSize: config.fontSize || 14,
    cursorBlink: config.cursorBlink ?? true,
    cursorStyle: normalizeCursorStyle(config.cursorStyle),
    theme: {
      background: themeCfg.background || '#1e1e1e',
      foreground: themeCfg.foreground || '#dddddd',
      cursor: themeCfg.cursor || '#ffffff',
      // Clearly visible selection highlight (default xterm selection is faint on
      // a dark bg, which makes "did I actually select it?" hard to tell).
      selectionBackground: themeCfg.selectionBackground || '#2f5d8a',
      selectionInactiveBackground: themeCfg.selectionInactiveBackground || '#2a4a6b',
    },
    allowProposedApi: true,
    scrollback: config.scrollback || 5000,
    convertEol: false,
  };

  // CODEX-ONLY experiments live here. Tweak freely.
  // Modern Codex (0.14x+) does NOT draw its own input indicator — it relies on
  // the REAL terminal cursor, wraps redraws in CSI ?25 l/h, and requests a
  // blinking block via DECSCUSR. The native xterm cursor is unusable for it
  // either way (invisible-theme hack → chars blank under the blinking block;
  // plainly visible → mid-repaint frames paint it on random cells), so for the
  // canvas renderer the native cursor LAYER is CSS-disabled and replaced by a
  // protocol-driven static overlay — see the codex cursor block below the
  // renderer setup. These options only matter for non-canvas renderers.
  const codexOverrides = {
    cursorBlink: false,
    cursorStyle: 'block',
    cursorInactiveStyle: 'none',
    windowsPty: { backend: 'conpty' },
  };

  const term = new Terminal(isCodex ? { ...baseOpts, ...codexOverrides } : baseOpts);
  const fitAddon = new FitAddon.FitAddon();
  term.loadAddon(fitAddon);

  // Unicode 11+ width handling — fixes alignment of glyphs like ✻, box-drawing chars
  try {
    if (window.Unicode11Addon && Unicode11Addon.Unicode11Addon) {
      term.loadAddon(new Unicode11Addon.Unicode11Addon());
      term.unicode.activeVersion = '11';
    }
  } catch (e) { console.warn('Unicode11 addon failed:', e); }

  const session = {
    ptyId,
    tabId: tab.id,
    profile: profileKey,
    cwd: spawn.cwd,
    term,
    fitAddon,
    cell,
    unlistenData: null,
    unlistenExit: null,
  };
  const isTitleSession = tab.sessions.length === 0;
  tab.sessions.push(session);
  if (tab.activeSessionId == null) tab.activeSessionId = ptyId;
  // Place the new pane in the layout tree (spec._target/_prefer let callers
  // pin the split; otherwise smartPlace splits the largest tile) and render so
  // the cell has real size before open().
  smartPlace(tab, ptyId, spec._prefer, spec._target);
  renderTree(tab);

  term.open(cell);

  // Renderer: 'canvas' (default) | 'dom' | 'webgl'. Per-profile
  // `profiles.<p>.renderer` overrides the global `config.renderer`.
  //
  // Why CANVAS is the default: the AI TUIs draw their startup logo as a raster of
  // BLOCK-ELEMENT glyphs (U+2580–259F: full ■, half ▌▐, quadrants ▘▝▛▜ …) — e.g.
  // Claude's orange mark. The canvas & WebGL renderers CUSTOM-DRAW those glyphs as
  // exact cell-filling vector shapes (xterm CustomGlyphs), so the blocks tile
  // seamlessly. The built-in DOM renderer has NO such path — it renders them as
  // font text, and Cascadia Mono's block glyphs don't tile edge-to-edge, leaving
  // hairline inter-cell seams that shred the logo into a garbled blob (reported
  // 2026-06-30 after a brief WebGL→DOM switch). Canvas gets the clean tiling of an
  // atlas renderer WITHOUT WebGL's two WebView2 problems: it draws via CPU 2D
  // fillText (so browser font-fallback still resolves symbols not present in the
  // primary font) and has none of WebGL's GPU texture-atlas ghosting /
  // "flying" glyphs on scroll. WebGL stays available but opt-in (sharpest, but
  // those two artifacts). DOM stays available as a per-profile escape hatch for
  // any TUI whose fallback glyphs still misrender under the atlas.
  const renderer = String(profileCfg.renderer || config.renderer || 'canvas').toLowerCase();
  if (renderer === 'webgl') {
    try {
      if (window.WebglAddon && WebglAddon.WebglAddon) {
        const webgl = new WebglAddon.WebglAddon();
        webgl.onContextLoss(() => { try { webgl.dispose(); } catch (e) {} });
        term.loadAddon(webgl);
      }
    } catch (e) { console.warn('WebGL addon failed, falling back to DOM renderer:', e); }
  } else if (renderer === 'canvas') {
    try {
      if (window.CanvasAddon && CanvasAddon.CanvasAddon) {
        term.loadAddon(new CanvasAddon.CanvasAddon());
      } else {
        console.warn('Canvas addon not vendored; using DOM renderer.');
      }
    } catch (e) { console.warn('Canvas addon failed, falling back to DOM renderer:', e); }
  }
  // 'dom' (or anything unrecognized) → no renderer addon = xterm's built-in DOM renderer.

  // NOTE (codex cursor): do NOT suppress CSI ?25 h/l or DECSCUSR here — codex
  // manages them itself (measured: perfectly balanced ?25l/?25h pairs per
  // repaint, DECSCUSR 0 = blinking block re-sent constantly). The mid-redraw
  // cursor flicker is handled by the protocol-driven overlay cursor below,
  // not by dropping sequences.

  // Don't let xterm swallow our app hotkeys
  term.attachCustomKeyEventHandler((e) => {
    if (e.type !== 'keydown') return true;

    // Shift+Enter → insert a newline instead of submitting. Plain Enter sends
    // \r (0x0D), which TUIs like Claude Code / Codex treat as "submit"; here we
    // write the configured newline sequence (default \n / LF) straight to the
    // PTY so the input box gets a line break. (NumpadEnter covered too.)
    if (e.shiftKey && !e.ctrlKey && !e.altKey &&
        (e.key === 'Enter' || e.code === 'Enter' || e.code === 'NumpadEnter')) {
      e.preventDefault();
      invoke('pty_write', { tabId: ptyId, data: newlineSeq })
        .catch((err) => console.warn('pty_write (newline) failed:', err));
      return false;
    }

    // Clipboard — Windows Terminal behavior:
    //   Ctrl+C with a selection copies it (and does NOT reach the shell, so it
    //   can't interrupt claude/codex/grok); without a selection it falls
    //   through as the normal interrupt. Ctrl+Shift+C / Ctrl+Insert copy,
    //   Ctrl+Shift+V / Shift+Insert paste.
    const lowerKey = typeof e.key === 'string' ? e.key.toLowerCase() : e.key;
    if (e.ctrlKey && e.shiftKey && !e.altKey && lowerKey === 'c') {
      e.preventDefault();
      copyTermSelection(term, false);
      return false;
    }
    if (e.ctrlKey && !e.shiftKey && !e.altKey && e.key === 'Insert') {
      e.preventDefault();
      copyTermSelection(term, false);
      return false;
    }
    if (e.ctrlKey && !e.shiftKey && !e.altKey && lowerKey === 'c' && term.hasSelection()) {
      e.preventDefault();
      copyTermSelection(term, true);
      return false;
    }
    if (e.ctrlKey && e.shiftKey && !e.altKey && lowerKey === 'v') {
      e.preventDefault();
      pasteIntoTerm(term);
      return false;
    }
    if (e.ctrlKey && !e.shiftKey && !e.altKey && lowerKey === 'v') {
      e.preventDefault();
      pasteIntoTerm(term);
      return false;
    }
    if (!e.ctrlKey && e.shiftKey && !e.altKey && e.key === 'Insert') {
      e.preventDefault();
      pasteIntoTerm(term);
      return false;
    }

    // App hotkeys handled at the document level — let them bubble out of xterm.
    if (e.ctrlKey && !e.altKey) {
      if (lowerKey === 'n' || lowerKey === 'w') return false;
      if (!e.shiftKey && e.key === ',') return false;
      if (e.shiftKey && (lowerKey === 'd' || lowerKey === 'e')) return false; // split panes
    }
    if (e.altKey && !e.ctrlKey && !e.shiftKey) {
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') return false;
    }
    if (e.ctrlKey && e.altKey && !e.shiftKey &&
        (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) {
      return false; // pane focus cycling
    }
    if (e.key === 'F11') return false;
    return true;
  });

  // Right-click: copy the selection if there is one, otherwise paste (Windows
  // Terminal behavior). The WebView2 context menu is useless here anyway — it
  // can't see xterm's internal selection.
  cell.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    // If autoscroll is (or just was) active, a right-click is the exit gesture,
    // not a paste — swallow the menu instead of pasting.
    if (autoScrollActive || Date.now() - autoScrollExitAt < 250) return;
    focusSession(session, { skipTermFocus: true });
    if (term.hasSelection()) copyTermSelection(term, true);
    else pasteIntoTerm(term);
  });

  // Optional copy-on-select (config: "copyOnSelect": true)
  if (config.copyOnSelect) {
    term.onSelectionChange(() => {
      if (term.hasSelection()) {
        clipboardWriteText(normalizeTerminalCopy(term.getSelection(), term.cols));
      }
    });
  }

  // Per-pane close button (only visible when the tab is split).
  const paneX = el('button', 'pane-x', '×');
  paneX.title = 'Close pane (Ctrl+Shift+W)';
  paneX.addEventListener('mousedown', (e) => { e.preventDefault(); e.stopPropagation(); });
  paneX.addEventListener('click', (e) => {
    e.stopPropagation();
    closeSession(session);
  });
  cell.appendChild(paneX);

  // (The per-pane hover "+" that split the tile lived here — removed
  // 2026-07-09, user call: no floating + over the terminal. Splitting stays on
  // Ctrl+Shift+D/E and the sidebar Split panel.)

  // Drag grip: press-and-drag rearranges tiles immediately (long-press
  // anywhere in the pane works too — see the tile drag section).
  const paneGrip = el('button', 'pane-grip', '⠿');
  paneGrip.title = 'Drag to rearrange (or long-press the tile)';
  paneGrip.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    startTileDrag(session, e.clientX, e.clientY);
  });
  cell.appendChild(paneGrip);

  // Keep the tab live with the terminal title the running program emits (OSC
  // 0/1/2) — only from the tab's FIRST session, so a split pane can't fight the
  // label. In 'auto' we only adopt non-generic titles so a bare "Windows
  // PowerShell" can't clobber the project name; 'osc' adopts everything.
  const titleMode = config.tabTitle || 'cwd';
  if (isTitleSession && (titleMode === 'auto' || titleMode === 'osc')) {
    term.onTitleChange((rawTitle) => {
      if (tab.userNamed) return; // a manual rename wins over emitted titles
      const t = cleanTitle(rawTitle);
      if (!t) return;
      if (titleMode === 'auto' && isGenericTitle(t)) return;
      setTabLabel(tab, t);
    });
  }

  // Keep xterm's viewport scroll-area height in sync with the real buffer.
  // TUIs like Claude Code print output that briefly scrolls (creating scrollback),
  // then clear and redraw back to a single screen. The buffer shrinks back down,
  // but xterm misses the downward resync and leaves the .xterm-scroll-area DOM
  // stuck at its high-water-mark height. The wheel then scrolls into a phantom
  // empty region — viewportY never moves, the content stays put, and it feels
  // "stuck" without ever reaching the true top or bottom. syncScrollArea()
  // recomputes the scroll area from the current buffer. Coalesce to one call per
  // animation frame so a burst of PTY chunks doesn't thrash it. (Private API, but
  // xterm is vendored/pinned here; guarded so an upgrade can't throw.)
  let scrollSyncQueued = false;
  const resyncScrollArea = () => {
    if (scrollSyncQueued) return;
    scrollSyncQueued = true;
    requestAnimationFrame(() => {
      scrollSyncQueued = false;
      try {
        const vp = term._core && term._core.viewport;
        if (vp && typeof vp.syncScrollArea === 'function') vp.syncScrollArea(true);
      } catch (e) {}
    });
  };

  // CODEX: protocol-driven STATIC overlay cursor (v4 of the codex cursor
  // saga — history in CLAUDE.md). Codex wraps every repaint in CSI ?25l … ?25h
  // and repositions the cursor to its intended spot (the composer insert
  // point) right before each show. So at any WRITE-CHUNK BOUNDARY the state is
  // trustworthy: cursor hidden ⇒ we're mid-repaint (ignore), cursor shown ⇒
  // it's parked exactly where codex wants it. The native cursor layer is
  // CSS-disabled (.codex-cur) and replaced by a static block overlay moved
  // only at settled chunk ends — immune to xterm's mid-parse frames (the
  // "seizure"), never blinking (user call: static), and never vanishing while
  // Working (the previous 150ms burst-hold starved it during streaming).
  // Canvas renderer only; other renderers keep the plain native cursor.
  // Never inject ?25 sequences — that desyncs codex's own bookkeeping.
  let codexCursorSettled = null;
  if (isCodex && renderer === 'canvas') {
    // CoreTerminal exposes the service as PUBLIC `coreService` (no underscore
    // — `_coreService` is InputHandler-internal and absent here).
    const svc = term._core && (term._core.coreService || term._core._coreService);
    const rdims = term._core && term._core._renderService && term._core._renderService.dimensions;
    if (svc && typeof svc.isCursorHidden === 'boolean' && rdims) {
      cell.classList.add('codex-cur');
      let overlay = null;
      let pendingTimer = null;
      let paintedKey = '';
      let bootstrapped = false;
      const state = () => {
        const b = term.buffer.active;
        const row = b.cursorY + b.baseY - b.viewportY;
        const focused = document.activeElement === term.textarea;
        const hidden = svc.isCursorHidden || !focused || row < 0 || row >= term.rows;
        return { hidden, focused, x: b.cursorX, row, key: hidden ? 'hidden' : `${b.cursorX},${row}` };
      };
      // During cold boot Codex also parks a shown cursor on the transient MCP
      // status row. That state can last far longer than the normal row damping,
      // so accepting it as the first painted position makes the block race
      // through "Booting MCP server". The real composer is explicitly marked
      // with Codex's `›` prompt; wait for that protocol/UI landmark once, then
      // retain the normal position-driven behavior (including wrapped input).
      const rowText = (row) => {
        const b = term.buffer.active;
        const line = b.getLine(b.viewportY + row);
        return line ? line.translateToString(true) : '';
      };
      const isComposerRow = (row) => /^\s*›(?:\s|$)/.test(rowText(row));
      const isMcpStatusRow = (row) => /Booting MCP/.test(rowText(row));
      const findVisibleRow = (predicate) => {
        for (let row = 0; row < term.rows; row++) {
          if (predicate(row)) return row;
        }
        return -1;
      };
      let composerX = 0;
      const drawAt = (x, row) => {
        const cd = rdims.css && rdims.css.cell;
        const screen = cell.querySelector('.xterm-screen');
        if (!cd || !cd.width || !screen) return;
        if (!overlay) {
          overlay = el('div', 'codex-cursor-overlay');
          cell.appendChild(overlay);
        }
        const srect = screen.getBoundingClientRect();
        const crect = cell.getBoundingClientRect();
        paintedKey = `${x},${row}`;
        overlay.style.left = (srect.left - crect.left + x * cd.width) + 'px';
        overlay.style.top = (srect.top - crect.top + row * cd.height) + 'px';
        overlay.style.width = cd.width + 'px';
        overlay.style.height = cd.height + 'px';
        overlay.style.display = 'block';
      };
      const paint = () => {
        pendingTimer = null;
        try {
          if (!overlay) {
            overlay = el('div', 'codex-cursor-overlay');
            cell.appendChild(overlay);
          }
          const st = state();
          // Final-boundary guard: Codex sometimes leaves ?25h on the MCP row
          // longer than the 90ms row damping. Retain the already-painted
          // composer cursor instead of ever accepting that status destination.
          if (!st.hidden && isMcpStatusRow(st.row)) return;
          paintedKey = st.key;
          if (st.hidden) {
            overlay.style.display = 'none';
            return;
          }
          if (isComposerRow(st.row)) composerX = st.x;
          drawAt(st.x, st.row);
        } catch (e) {}
      };
      // Horizontal moves on the painted row are composer edits (typing,
      // deleting, paste, arrow navigation), so paint them immediately. If all
      // moves are debounced, normal typing faster than 90ms/key restarts the
      // timer forever: the cursor freezes, then jumps to the end on pause.
      //
      // Row changes still need damping. Codex's boot alternates its parked
      // cursor between the booting status line and the composer for a while —
      // undamped, the block chases both spots. Before the first composer state,
      // ignore every other row completely; afterward, a settle back at the
      // painted position cancels any pending row move.
      const settle = () => {
        try {
          const st = state();
          if (!bootstrapped) {
            if (pendingTimer) { clearTimeout(pendingTimer); pendingTimer = null; }
            if (!st.hidden && isComposerRow(st.row)) {
              composerX = st.x;
              bootstrapped = true;
              paint();
            }
            return;
          }
          if (!st.hidden && isComposerRow(st.row)) composerX = st.x;
          // The MCP row is inserted into the already-painted terminal after
          // the composer first appears. Because this overlay is absolutely
          // positioned, that reflow can put new status text underneath its old
          // row without any cursor move at all. While the boot banner exists,
          // content-anchor the block to the visible `›` composer row.
          const painted = /^(\d+),(-?\d+)$/.exec(paintedKey);
          const mcpRow = findVisibleRow(isMcpStatusRow);
          const composerRow = findVisibleRow(isComposerRow);
          if (st.focused && painted && mcpRow >= 0 && composerRow >= 0 &&
              Number(painted[2]) === mcpRow) {
            if (pendingTimer) { clearTimeout(pendingTimer); pendingTimer = null; }
            drawAt(composerX, composerRow);
            return;
          }
          if (st.key === paintedKey) {
            if (pendingTimer) { clearTimeout(pendingTimer); pendingTimer = null; }
            return;
          }
          if (!st.hidden && painted && Number(painted[2]) === st.row) {
            if (pendingTimer) { clearTimeout(pendingTimer); pendingTimer = null; }
            paint();
            return;
          }
          if (pendingTimer) clearTimeout(pendingTimer);
          pendingTimer = setTimeout(paint, 90);
        } catch (e) {}
      };
      codexCursorSettled = settle;
      term.onScroll(settle);
      // Resize moves the pixel grid under an unchanged logical cell — force.
      term.onResize(() => { paintedKey = '%force%'; settle(); });
      if (term.textarea) {
        term.textarea.addEventListener('focus', settle);
        term.textarea.addEventListener('blur', settle);
      }
    }
  }

  // Subscribe to PTY events for this session BEFORE spawning
  session.unlistenData = await listen(`pty-data-${ptyId}`, (event) => {
    term.write(event.payload, codexCursorSettled
      ? () => { resyncScrollArea(); codexCursorSettled(); }
      : resyncScrollArea);
  });
  session.unlistenExit = await listen(`pty-exit-${ptyId}`, () => {
    closeSession(session);
  });

  try { fitAddon.fit(); } catch (e) {}
  const cols = term.cols || 80;
  const rows = term.rows || 24;

  // Spawn the PTY (the Rust command keys PTYs by this id; the param is still
  // named tabId over there from the 1-pane-per-tab days).
  try {
    await invoke('pty_spawn', {
      tabId: ptyId,
      profileKey,
      command: spawn.command,
      args: spawn.args,
      cwd: spawn.cwd,
      env: spawn.env,
      cols,
      rows,
    });
  } catch (err) {
    term.write(`\r\n\x1b[31mFailed to start shell: ${err}\x1b[0m\r\n`);
    return session;
  }

  term.onData((data) => {
    invoke('pty_write', { tabId: ptyId, data }).catch((err) => console.warn('pty_write failed:', err));
  });
  term.onResize(({ cols, rows }) => {
    invoke('pty_resize', { tabId: ptyId, cols, rows }).catch((err) => console.warn('pty_resize failed:', err));
  });

  return session;
}

// Tear down one session's PTY/terminal/DOM. Layout and tab-shell cleanup are
// the caller's job (closeSession vs closeTab differ there).
function destroySession(session) {
  try { invoke('pty_kill', { tabId: session.ptyId }); } catch (e) {}
  if (session.unlistenData) try { session.unlistenData(); } catch (e) {}
  if (session.unlistenExit) try { session.unlistenExit(); } catch (e) {}
  try { session.term.dispose(); } catch (e) {}
  session.cell.remove();
}

function closeSession(session) {
  const tab = tabs.find((t) => t.id === session.tabId);
  if (!tab) return;
  const idx = tab.sessions.indexOf(session);
  if (idx === -1) return; // already closed (e.g. pty-exit raced a manual close)
  destroySession(session);
  tab.sessions.splice(idx, 1);
  if (!tab.sessions.length) {
    removeTabShell(tab);
    return;
  }
  tab.tree = pruneLeaf(tab.tree, session.ptyId);
  renderTree(tab);
  updatePaneSuffix(tab);
  if (tab.activeSessionId === session.ptyId) {
    focusSession(tab.sessions[Math.min(idx, tab.sessions.length - 1)],
      { skipTermFocus: tab.id !== activeTabId });
  }
  saveWorkspace(tab); // the workspace tracks its current shape
}

function switchTab(id) {
  activeTabId = id;
  for (const t of tabs) {
    t.view.classList.toggle('active', t.id === id);
    t.btn.classList.toggle('active', t.id === id);
  }
  syncActivePaneClass();
  const t = tabs.find((t) => t.id === id);
  if (t) {
    if (t.label) document.title = t.label;
    if (t.kind === 'sessions') {
      setTimeout(() => {
        fitTab(t);
        const s = getActiveSession();
        if (s && renamingTabId === null) {
          try { s.term.focus(); } catch (e) {} // don't blur an active rename
        }
      }, 0);
    }
  }
}

function closeTab(id) {
  const tab = tabs.find((t) => t.id === id);
  if (!tab) return;
  if (typeof tab.dispose === 'function') {
    try { tab.dispose(); } catch (e) { console.warn('tab dispose failed:', e); }
  }
  for (const s of tab.sessions.slice()) destroySession(s);
  tab.sessions.length = 0;
  removeTabShell(tab);
}

function cycleTab(dir) {
  if (tabs.length < 2) return;
  const idx = tabs.findIndex(t => t.id === activeTabId);
  let next = idx + dir;
  if (next < 0) next = tabs.length - 1;
  if (next >= tabs.length) next = 0;
  switchTab(tabs[next].id);
}

function cyclePane(dir) {
  const tab = getActiveTab();
  if (!tab || tab.kind !== 'sessions' || tab.sessions.length < 2) return;
  const cur = getActiveSession();
  const idx = tab.sessions.indexOf(cur);
  let next = idx + dir;
  if (next < 0) next = tab.sessions.length - 1;
  if (next >= tab.sessions.length) next = 0;
  focusSession(tab.sessions[next]);
}

// Keep the "+N" extra-pane suffix on the tab label in step with the session
// count (unless the user renamed the tab — their name wins).
function updatePaneSuffix(tab) {
  if (tab.userNamed || !tab.label) return;
  const base = tab.label.replace(/ \+\d+$/, '');
  const n = tab.sessions.length;
  setTabLabel(tab, n > 1 ? `${base} +${n - 1}` : base);
}

// Add a tile to the active tab. profileKey picks the harness (defaults to the
// focused pane's — a plain split); the new pane inherits the focused pane's
// folder so "same project, different harness" is one click. prefer 'h'/'v'
// (the split hotkeys) splits the FOCUSED pane in that direction; omitted →
// SMART AUTO-TILE: the largest tile is split along its longer axis, keeping
// the layout balanced no matter how many tiles there are. No pane cap.
async function addTileToActiveTab(profileKey, prefer) {
  const tab = getActiveTab();
  if (!tab || tab.kind !== 'sessions') {
    showToast('No terminal tab to add a tile to', false);
    return;
  }
  const src = getActiveSession();
  if (!src) return;
  const nextProfile = profileKey || src.profile;
  const blocked = unavailableHarness(nextProfile);
  if (blocked) {
    showToast(`${blocked.name} is unavailable: ${blocked.detail}`, false);
    return null;
  }
  if (RETIRED_PROFILE_KEYS.has(nextProfile)) {
    showToast(`${config.profiles?.[nextProfile]?.name || nextProfile} is no longer supported`, false);
    return null;
  }
  const spec = { profile: nextProfile, cwd: src.cwd };
  if (prefer) {
    spec._prefer = prefer;
    spec._target = src.ptyId;
  }
  const session = await createSession(tab, spec);
  updatePaneSuffix(tab);
  if (session) focusSession(session);
  saveWorkspace(tab);
}

// Split the focused pane: the new pane clones its harness + folder.
function splitActivePane(prefer) {
  const src = getActiveSession();
  return addTileToActiveTab(src ? src.profile : null, prefer);
}

function closeActivePane() {
  const tab = getActiveTab();
  if (!tab) return;
  if (tab.kind !== 'sessions' || tab.sessions.length <= 1) {
    closeTab(tab.id);
    return;
  }
  const s = getActiveSession();
  if (s) closeSession(s);
}

async function toggleFullscreen() {
  const isFull = await appWindow.isFullscreen();
  await appWindow.setFullscreen(!isFull);
}

// --- Tile drag & rearrange ---
// Long-press a tile (350ms without moving) — or grab its ⠿ grip — and drag it
// over a sibling tile to swap their slots; the displaced tile FLIPs into place
// (applyLayout skips the dragged cell, which is pinned to the pointer). Release
// glides the tile back into its (possibly new) slot. Escape also drops it.
let tileDragActive = false;

const tileDrag = (() => {
  let drag = null;  // { session, tab, grabDX, grabDY, slotLeft, slotTop, lastSwapAt }
  let press = null; // pending long-press { session, x, y, timer }

  // The dragged cell's transform is relative to its (untransformed) grid slot;
  // re-measure the slot after every swap so the tile stays under the pointer.
  function measureSlot() {
    const cell = drag.session.cell;
    const prev = cell.style.transform;
    cell.style.transform = '';
    const r = cell.getBoundingClientRect();
    cell.style.transform = prev;
    drag.slotLeft = r.left;
    drag.slotTop = r.top;
  }

  function pin(x, y) {
    drag.session.cell.style.transform =
      `translate(${x - drag.grabDX - drag.slotLeft}px, ${y - drag.grabDY - drag.slotTop}px)`;
  }

  function start(session, x, y) {
    if (drag) return;
    const tab = tabs.find((t) => t.id === session.tabId);
    if (!tab || tab.kind !== 'sessions' || tab.sessions.length < 2) return;
    // Close out xterm's in-flight mouse state from the initiating press so the
    // drag doesn't read as a wild text selection (or a held button to a
    // mouse-mode TUI).
    try {
      session.cell.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: x, clientY: y, button: 0 }));
    } catch (e) {}
    try { session.term.clearSelection(); } catch (e) {}

    const r = session.cell.getBoundingClientRect();
    drag = {
      session,
      tab,
      grabDX: x - r.left,
      grabDY: y - r.top,
      slotLeft: r.left,
      slotTop: r.top,
      lastSwapAt: 0,
    };
    tileDragActive = true;
    session.cell.classList.add('dragging');
    document.body.classList.add('tile-dragging');
    focusSession(session, { skipTermFocus: true });
    pin(x, y);
    window.addEventListener('mousemove', onMove, true);
    window.addEventListener('mouseup', onUp, true);
    window.addEventListener('keydown', onKey, true);
  }

  function onMove(e) {
    if (!drag) return;
    e.preventDefault();
    e.stopPropagation();
    pin(e.clientX, e.clientY);
    // Wait out the 220ms FLIP after a swap — a tile gliding through the
    // pointer would otherwise re-trigger swaps and thrash.
    if (Date.now() - drag.lastSwapAt < 240) return;
    const over = sessionFromElement(document.elementFromPoint(e.clientX, e.clientY));
    if (!over || over === drag.session || over.tabId !== drag.tab.id) return;
    const arr = drag.tab.sessions;
    const a = arr.indexOf(drag.session);
    const b = arr.indexOf(over);
    if (a === -1 || b === -1) return;
    [arr[a], arr[b]] = [arr[b], arr[a]];
    // Position lives in the layout tree now — swap the two leaves' panes.
    const la = treeFind(drag.tab.tree, drag.session.ptyId, null, -1);
    const lb = treeFind(drag.tab.tree, over.ptyId, null, -1);
    if (la && lb) {
      la.node.pty = over.ptyId;
      lb.node.pty = drag.session.ptyId;
    }
    drag.lastSwapAt = Date.now();
    renderTree(drag.tab); // FLIPs the displaced tile; skips the dragged one
    measureSlot();
    pin(e.clientX, e.clientY);
  }

  function onUp(e) {
    if (!drag) return;
    e.preventDefault();
    e.stopPropagation();
    end();
  }

  function onKey(e) {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      end();
    }
  }

  function end() {
    if (!drag) return;
    const { session, tab } = drag;
    drag = null;
    tileDragActive = false;
    window.removeEventListener('mousemove', onMove, true);
    window.removeEventListener('mouseup', onUp, true);
    window.removeEventListener('keydown', onKey, true);
    document.body.classList.remove('tile-dragging');
    const cell = session.cell;
    cell.classList.remove('dragging');
    cell.style.transition = 'transform 0.18s var(--ease)'; // glide into the slot
    cell.style.transform = '';
    setTimeout(() => { cell.style.transition = ''; }, 220);
    fitTab(tab);
    saveWorkspace(tab); // the new tile order is part of the workspace
    try { session.term.focus(); } catch (e) {}
  }

  // Long-press arming — called from the global mousedown listener for plain
  // left presses inside a pane. Movement or release before the threshold
  // cancels (that's a click/selection, not a drag).
  function armMove(e) {
    if (!press) return;
    if (Math.abs(e.clientX - press.x) > 6 || Math.abs(e.clientY - press.y) > 6) disarm();
  }

  function disarm() {
    if (press) {
      clearTimeout(press.timer);
      press = null;
    }
    window.removeEventListener('mousemove', armMove, true);
    window.removeEventListener('mouseup', disarm, true);
  }

  function arm(session, x, y) {
    disarm();
    const tab = tabs.find((t) => t.id === session.tabId);
    if (!tab || tab.kind !== 'sessions' || tab.sessions.length < 2) return;
    press = {
      session, x, y,
      timer: setTimeout(() => {
        press = null;
        window.removeEventListener('mousemove', armMove, true);
        window.removeEventListener('mouseup', disarm, true);
        start(session, x, y);
      }, 350),
    };
    window.addEventListener('mousemove', armMove, true);
    window.addEventListener('mouseup', disarm, true);
  }

  return { start, arm };
})();

function startTileDrag(session, x, y) {
  tileDrag.start(session, x, y);
}

// --- Workspace history ---
// A workspace = the shape of a session tab: layout + (harness, folder) per
// pane. Snapshotted into config.workspaces whenever a session tab is created,
// gains/loses a tile, or is renamed — double-clicking a tab to rename it names
// the WORKSPACE, and that name comes back the next time the same shape is
// launched. The sidebar History panel and the launcher's "Recent workspaces"
// reopen one with the same snap grid + same projects in one click.
const WS_CAP = 12;

function canonicalCwd(cwd) {
  return String(cwd || '')
    .trim()
    .replace(/\//g, '\\')
    .replace(/[\\]+$/, '')
    .toLowerCase();
}

function templateSignature(tpl) {
  if (typeof tpl === 'number') return '#';
  return tpl.d + '(' + tpl.k.map(templateSignature).join(',') + ')';
}

function paneSignature(panes) {
  return panes.map((pane) => `${pane.profile}@${canonicalCwd(pane.cwd)}`).join(';');
}

// Saved layout trees are config data, not trusted program state. Validate the
// complete shape before any recursive renderer/helper sees it: bounded depth,
// legal directions, unique in-range pane leaves, sane child counts and sizes.
function sanitizeTreeTemplate(input, paneCount) {
  if (!Number.isInteger(paneCount) || paneCount < 1 || paneCount > 64) return null;
  const seenLeaves = new Set();
  const seenObjects = new WeakSet();
  let nodeCount = 0;

  const walk = (node, depth) => {
    if (depth > 32 || ++nodeCount > paneCount * 2 + 8) return { ok: false };
    if (typeof node === 'number') {
      if (!Number.isInteger(node) || node < 0 || node >= paneCount || seenLeaves.has(node)) {
        return { ok: false };
      }
      seenLeaves.add(node);
      return { ok: true, value: node };
    }
    if (!node || typeof node !== 'object' || Array.isArray(node) || seenObjects.has(node)) {
      return { ok: false };
    }
    seenObjects.add(node);
    if ((node.d !== 'h' && node.d !== 'v') || !Array.isArray(node.k) || node.k.length < 2 || node.k.length > paneCount) {
      return { ok: false };
    }
    const kids = [];
    for (const child of node.k) {
      const next = walk(child, depth + 1);
      if (!next.ok) return { ok: false };
      kids.push(next.value);
    }

    let sizes = kids.map(() => 1 / kids.length);
    if (Object.prototype.hasOwnProperty.call(node, 's')) {
      if (!Array.isArray(node.s) || node.s.length !== kids.length ||
          node.s.some((value) => typeof value !== 'number' || !Number.isFinite(value) || value <= 0)) {
        return { ok: false };
      }
      const total = node.s.reduce((sum, value) => sum + value, 0);
      if (!(total > 0)) return { ok: false };
      sizes = node.s.map((value) => Math.round((value / total) * 1000) / 1000);
    }
    return { ok: true, value: { d: node.d, k: kids, s: sizes } };
  };

  const result = walk(input, 0);
  return result.ok && seenLeaves.size === paneCount ? result.value : null;
}

function sanitizeWorkspaceEntry(raw, rawIndex) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Array.isArray(raw.panes)) return null;
  if (typeof raw.id !== 'string' || !raw.id.trim() || raw.panes.length < 1 || raw.panes.length > 64) return null;

  const panes = [];
  for (const pane of raw.panes) {
    if (!pane || typeof pane !== 'object' || Array.isArray(pane) ||
        typeof pane.profile !== 'string' ||
        RETIRED_PROFILE_KEYS.has(pane.profile) ||
        !config.profiles || !config.profiles[pane.profile]) {
      return null;
    }
    if (pane.cwd != null && typeof pane.cwd !== 'string') return null;
    panes.push({ profile: pane.profile, cwd: pane.cwd && pane.cwd.trim() ? pane.cwd.trim() : null });
  }

  let tree = null;
  if (Object.prototype.hasOwnProperty.call(raw, 'tree')) {
    tree = sanitizeTreeTemplate(raw.tree, panes.length);
  } else if (typeof raw.layout === 'string' && LAYOUTS[raw.layout] && LAYOUTS[raw.layout].cells === panes.length) {
    tree = sanitizeTreeTemplate(presetTemplateFor(raw.layout, panes.length), panes.length);
  }
  if (tree == null) return null;

  const lastUsed = typeof raw.lastUsed === 'number' && Number.isFinite(raw.lastUsed) && raw.lastUsed >= 0
    ? raw.lastUsed
    : 0;
  const name = typeof raw.name === 'string' ? cleanTitle(raw.name).slice(0, 160) : '';
  const customNamed = raw.customNamed === true && !!name;
  const sig = `${templateSignature(tree)}|${paneSignature(panes)}`;
  return {
    id: raw.id.trim(),
    customNamed,
    name: name || baseName(panes[0].cwd) || 'Workspace',
    tree,
    panes,
    sig,
    lastUsed,
    _rawIndex: rawIndex,
  };
}

async function sanitizeStoredWorkspaces() {
  const rawList = Array.isArray(config.workspaces) ? config.workspaces : [];
  const valid = rawList
    .map((entry, index) => sanitizeWorkspaceEntry(entry, index))
    .filter(Boolean)
    .sort((a, b) => (b.lastUsed - a.lastUsed) || (a._rawIndex - b._rawIndex));

  const groups = new Map();
  for (const entry of valid) {
    if (!groups.has(entry.sig)) groups.set(entry.sig, []);
    groups.get(entry.sig).push(entry);
  }

  const cleaned = [];
  for (const entries of groups.values()) {
    const newest = entries[0];
    const custom = entries.find((entry) => entry.customNamed && entry.name);
    cleaned.push({
      id: newest.id,
      customNamed: !!custom,
      name: custom ? custom.name : newest.name,
      tree: newest.tree,
      panes: newest.panes,
      sig: newest.sig,
      lastUsed: newest.lastUsed,
    });
  }
  cleaned.sort((a, b) => b.lastUsed - a.lastUsed);
  cleaned.splice(WS_CAP);

  const changed = !Array.isArray(config.workspaces) || JSON.stringify(rawList) !== JSON.stringify(cleaned);
  if (changed) await persistPatch({ workspaces: cleaned });
}

function wsList() {
  return Array.isArray(config.workspaces) ? config.workspaces : [];
}

// Identity = tree STRUCTURE (not sizes — resizing a gutter must update the
// same workspace, not fork a new one) + the profile@folder list.
function wsSignature(tab, panes) {
  return treeSig(tab.tree) + '|' + paneSignature(panes);
}

function saveWorkspace(tab, opts = {}) {
  if (!tab || tab.kind !== 'sessions' || !tab.sessions.length) return;
  if (!tabs.includes(tab)) return; // tab already closed
  const panes = tab.sessions.map((s) => ({ profile: s.profile, cwd: s.cwd || null }));
  const sig = wsSignature(tab, panes);
  const list = wsList().slice();
  let entry = tab.workspaceId ? list.find((w) => w.id === tab.workspaceId) : null;
  if (!entry) entry = list.find((w) => w.sig === sig); // same shape → same workspace
  if (!entry) {
    entry = {
      id: 'ws-' + Date.now().toString(36) + '-' + Math.floor(Math.random() * 1e6).toString(36),
      customNamed: false,
    };
    list.push(entry);
  }
  tab.workspaceId = entry.id;
  if (opts.renamed) {
    entry.name = tab.label;
    entry.customNamed = true;
  } else if (entry.customNamed && entry.name && !tab.userNamed) {
    // The workspace already carries a user-chosen name — put it on the tab.
    // Counts as a user name so OSC titles / pane suffixes can't clobber it.
    setTabLabel(tab, entry.name);
    tab.userNamed = true;
  } else if (!entry.customNamed) {
    entry.name = tab.label;
  }
  // The tree template (structure + sizes, pane-index leaves) is the workspace's
  // shape; entry.layout is only read from PRE-tree entries as a preset hint.
  entry.tree = treeTemplate(tab.tree, (pty) => tab.sessions.findIndex((s) => s.ptyId === pty));
  entry.panes = panes;
  entry.sig = sig;
  // The crew rides with the workspace, so reopening a saved shape brings back the
  // same workers — but it is deliberately NOT part of `sig`: re-crewing a tab
  // must update its entry, not fork a duplicate workspace.
  if (tab.crew && (tab.crew.target || tab.crew.model)) entry.crew = { ...tab.crew };
  else delete entry.crew;
  entry.lastUsed = Date.now();
  const rest = list.filter((w) => w !== entry);
  persistPatch({ workspaces: [entry, ...rest].slice(0, WS_CAP) });
}

function deleteWorkspace(id) {
  persistPatch({ workspaces: wsList().filter((w) => w.id !== id) });
}

function wsTemplate(entry) {
  const n = (entry.panes || []).length;
  return sanitizeTreeTemplate(entry.tree, n);
}

function workspaceUnavailableHarness(entry) {
  if (!entry || !Array.isArray(entry.panes)) return null;
  return entry.panes.map((pane) => unavailableHarness(pane.profile)).find(Boolean) || null;
}

function openWorkspace(entry) {
  const panes = entry && Array.isArray(entry.panes) ? entry.panes : [];
  const tree = entry ? wsTemplate(entry) : null;
  if (!panes.length || tree == null) {
    showToast('This workspace is damaged and cannot be opened', false);
    return Promise.resolve(null);
  }
  const blocked = workspaceUnavailableHarness(entry);
  if (blocked) {
    showToast(`${blocked.name} is unavailable: ${blocked.detail}`, false);
    return Promise.resolve(null);
  }
  // Pass the saved tree template (structure + sizes) and the entry id so the
  // reopened tab updates THIS workspace instead of forking a new one (legacy
  // entries have a different sig format).
  return createSessionTab(
    panes.map((p) => ({ profile: p.profile, cwd: p.cwd })),
    null,
    { tree, wsId: entry.id, crew: entry.crew || null }
  );
}

// Miniature preview of a workspace — the tree rendered as nested flex boxes,
// one cell per pane, tinted with the pane's harness color.
function wsPreviewEl(entry) {
  const panes = entry.panes || [];
  const mini = el('span', 'ws-mini');
  const build = (tpl) => {
    if (typeof tpl === 'number') {
      const c = el('i');
      const col = profileColor((panes[tpl] || {}).profile);
      if (col) {
        c.style.background = col;
        c.style.opacity = '0.55';
      }
      return c;
    }
    const box = el('span', 'ws-mini-box' + (tpl.d === 'h' ? ' h' : ' v'));
    tpl.k.forEach((k, i) => {
      const kidEl = build(k);
      kidEl.style.flexGrow = String(((tpl.s && tpl.s[i]) || 1 / tpl.k.length) * 100);
      box.appendChild(kidEl);
    });
    return box;
  };
  mini.appendChild(build(wsTemplate(entry)));
  return mini;
}

// --- Launcher (landing page) ---
// The Terminal profile's home: pick a tiled layout, a harness + folder per
// pane, and launch — the tab then becomes the chosen setup.
function defaultFolder() {
  const recents = Array.isArray(config.recentFolders) ? config.recentFolders : [];
  return recents[0] || config.defaultCwd || '';
}

function createLauncherTab() {
  const shell = makeTabShell('Start', 'tab-view launcher-view');
  const tab = {
    ...shell,
    kind: 'launcher',
    sessions: [],
    activeSessionId: null,
    userNamed: true, // OSC titles never apply here
  };
  tabs.push(tab);
  buildLauncher(tab);
  switchTab(tab.id);
  return tab;
}

function buildLauncher(tab) {
  const initialHarnesses = harnessList();
  const firstReady = initialHarnesses.find((h) => h.available) || initialHarnesses[0];
  const state = {
    layout: '1',
    panes: [{ profile: firstReady ? firstReady.key : 'default', cwd: defaultFolder() }],
    crew: seedCrew(),
  };

  const root = el('div', 'launcher');
  root.setAttribute('aria-label', 'AI workspace launcher');
  tab.view.appendChild(root);

  let launchInFlight = false;
  let launchBtn = null;
  const launchActions = new Set();
  const registerLaunchAction = (button) => {
    button.classList.add('lc-launch-action');
    launchActions.add(button);
    return button;
  };
  const runLauncherAction = async (source, action) => {
    if (launchInFlight || (source && source.disabled)) return null;
    launchInFlight = true;
    root.classList.add('is-launching');
    const disabledBefore = new Map();
    for (const button of launchActions) {
      disabledBefore.set(button, button.disabled);
      button.disabled = true;
    }
    const oldLaunchText = launchBtn ? launchBtn.textContent : '';
    if (launchBtn) {
      launchBtn.setAttribute('aria-busy', 'true');
      launchBtn.textContent = 'Opening workspace...';
    }
    try {
      return await action();
    } catch (err) {
      console.error('launcher action failed:', err);
      showToast('Could not open the workspace', false);
      return null;
    } finally {
      launchInFlight = false;
      root.classList.remove('is-launching');
      for (const [button, wasDisabled] of disabledBefore) button.disabled = wasDisabled;
      if (launchBtn) {
        launchBtn.removeAttribute('aria-busy');
        launchBtn.textContent = oldLaunchText;
      }
    }
  };

  // Hero
  const hero = el('div', 'lc-hero');
  const mark = el('div', 'lc-mark', '>_');
  mark.setAttribute('aria-hidden', 'true');
  const heroText = el('div', 'lc-hero-copy');
  heroText.appendChild(el('div', 'lc-kicker', 'Local multi-model console'));
  heroText.appendChild(el('h1', null, 'Start where you left off.'));
  heroText.appendChild(el('p', null, 'Reopen a workspace in one click, or compose a fresh terminal grid for the project in front of you.'));
  heroText.appendChild(el('div', 'lc-keyline', 'Enter  launch workspace   /   Ctrl+N  new launcher'));
  const heroLead = el('div', 'lc-hero-lead');
  heroLead.append(mark, heroText);

  const readiness = el('section', 'lc-readiness');
  readiness.setAttribute('aria-label', 'Agent readiness');
  const readinessHead = el('div', 'lc-readiness-head');
  readinessHead.append(
    el('span', 'lc-command', '$ agents --status'),
    el('span', 'lc-readiness-mode', availabilityDetectionDegraded ? 'configured fallback' : 'local check')
  );
  readiness.appendChild(readinessHead);
  const readinessList = el('div', 'lc-agent-list');
  readiness.appendChild(readinessList);
  hero.append(heroLead, readiness);
  root.appendChild(hero);

  function renderReadiness() {
    const harnesses = harnessList();
    readinessList.textContent = '';
    for (const h of harnesses) {
      const agent = el('div', `lc-agent ${h.available ? 'ready' : 'unavailable'}`);
      agent.dataset.profile = h.key;
      agent.dataset.status = h.available ? 'ready' : 'unavailable';
      agent.style.setProperty('--provider', h.color);
      agent.title = h.detail || '';
      const signal = el('span', 'lc-agent-signal');
      signal.setAttribute('aria-hidden', 'true');
      const agentCopy = el('span', 'lc-agent-copy');
      agentCopy.append(el('strong', null, h.name), el('span', 'lc-agent-detail', h.detail));
      agent.append(signal, agentCopy, el('span', 'lc-agent-state', h.available ? 'Ready' : 'Unavailable'));
      readinessList.appendChild(agent);
    }
  }

  const content = el('div', 'lc-content');
  const composer = el('section', 'lc-composer');
  const composerHead = el('div', 'lc-section-head');
  const composerHeadCopy = el('div');
  composerHeadCopy.append(el('div', 'lc-kicker', 'New workspace'), el('h2', null, 'Compose the session'));
  composerHead.append(composerHeadCopy, el('p', null, 'Choose the terminal shape, then assign an agent and project folder to each pane.'));
  composer.appendChild(composerHead);

  const recent = el('aside', 'lc-recent');
  const recentHead = el('div', 'lc-section-head compact');
  const recentHeadCopy = el('div');
  recentHeadCopy.append(el('div', 'lc-kicker', 'Continue'), el('h2', null, 'Recent workspaces'));
  recentHead.appendChild(recentHeadCopy);
  recent.appendChild(recentHead);

  // Recent workspaces — one click reopens the same snap grid + projects.
  const workspaces = wsList();
  if (workspaces.length) {
    const harnessesForRecent = harnessList();
    const wsRow = el('div', 'lc-workspaces');
    for (const w of workspaces.slice(0, 6)) {
      const n = (w.panes || []).length;
      const profiles = [...new Set((w.panes || []).map((p) => {
        const h = harnessesForRecent.find((item) => item.key === p.profile);
        return h ? h.name : p.profile;
      }))];
      const blocked = workspaceUnavailableHarness(w);
      const card = el('button', 'lc-ws');
      card.type = 'button';
      card.dataset.status = blocked ? 'unavailable' : 'ready';
      if (blocked) {
        card.disabled = true;
        card.classList.add('unavailable');
      }
      const text = el('span');
      text.className = 'lc-ws-copy';
      const name = el('span', 'ws-name', w.name || 'Workspace');
      const meta = el('span', 'ws-meta', blocked
        ? `${blocked.name} unavailable`
        : `${n} pane${n > 1 ? 's' : ''}  /  ${profiles.join(' + ')}`);
      const folder = el('span', 'ws-path', (w.panes || [])[0]?.cwd || 'Profile default folder');
      text.append(name, meta, folder);
      card.append(wsPreviewEl(w), text);
      card.title = blocked
        ? blocked.detail
        : (w.panes || []).map((p) => `${p.profile}: ${p.cwd || ''}`).join('\n');
      registerLaunchAction(card);
      card.addEventListener('click', async () => {
        await runLauncherAction(card, async () => {
          const opened = await openWorkspace(w);
          if (opened) closeTab(tab.id);
          return opened;
        });
      });
      wsRow.appendChild(card);
    }
    recent.appendChild(wsRow);
  } else {
    const empty = el('div', 'lc-empty');
    empty.append(el('span', 'lc-empty-prompt', '>_'), el('p', null, 'Your launched sessions will appear here with their pane layout and project folders.'));
    recent.appendChild(empty);
  }

  // Layout picker — tiles are miniatures of the real grids.
  const layoutBlock = el('div', 'lc-compose-block');
  layoutBlock.appendChild(el('div', 'lc-label', 'Terminal layout'));
  const layoutRow = el('div', 'lc-layouts');
  const layoutTiles = new Map();
  for (const [lid, ly] of Object.entries(LAYOUTS)) {
    const tile = el('button', 'lc-layout');
    tile.type = 'button';
    tile.title = `${ly.cells} pane${ly.cells > 1 ? 's' : ''}`;
    tile.setAttribute('aria-label', tile.title);
    tile.style.gridTemplateColumns = ly.cols;
    tile.style.gridTemplateRows = ly.rows;
    tile.style.gridTemplateAreas = ly.areas;
    for (let i = 0; i < ly.cells; i++) {
      const mini = el('i');
      mini.style.gridArea = AREA_NAMES[i];
      tile.appendChild(mini);
    }
    tile.addEventListener('click', () => {
      state.layout = lid;
      const want = LAYOUTS[lid].cells;
      while (state.panes.length < want) {
        const prev = state.panes[state.panes.length - 1];
        state.panes.push({ profile: prev.profile, cwd: prev.cwd });
      }
      state.panes.length = want;
      renderTiles();
      renderPanes();
    });
    layoutTiles.set(lid, tile);
    layoutRow.appendChild(tile);
  }
  layoutBlock.appendChild(layoutRow);
  composer.appendChild(layoutBlock);

  function renderTiles() {
    for (const [lid, tile] of layoutTiles) {
      const selected = lid === state.layout;
      tile.classList.toggle('on', selected);
      tile.setAttribute('aria-pressed', String(selected));
    }
  }

  // Recent-folder suggestions shared by every pane's folder input.
  const datalist = document.createElement('datalist');
  datalist.id = `lc-recents-${tab.id}`;
  for (const p of (Array.isArray(config.recentFolders) ? config.recentFolders : [])) {
    const opt = document.createElement('option');
    opt.value = p;
    datalist.appendChild(opt);
  }
  composer.appendChild(datalist);

  // Pane cards
  const panesBlock = el('div', 'lc-compose-block lc-panes-block');
  panesBlock.appendChild(el('div', 'lc-label', 'Pane assignments'));
  const panesWrap = el('div', 'lc-panes');
  panesBlock.appendChild(panesWrap);
  composer.appendChild(panesBlock);

  function selectPaneProfile(pane, key, paneSummary, chipRow) {
    const harnesses = harnessList();
    const h = harnesses.find((item) => item.key === key);
    pane.profile = key;
    for (const c of chipRow.querySelectorAll('.lc-h-chip')) {
      const on = c.dataset.profile === key;
      c.classList.toggle('on', on);
      c.setAttribute('aria-pressed', String(on));
      if (on && h) {
        c.style.borderColor = h.color;
        c.style.boxShadow = `inset 0 0 0 1px ${h.color}33`;
      } else {
        c.style.borderColor = '';
        c.style.boxShadow = '';
      }
    }
    if (paneSummary) paneSummary.textContent = h ? h.name : key;
  }

  function refreshHarnessUi(selectKey) {
    // If a deleted custom agent was selected, fall back to the first ready one.
    const harnesses = harnessList();
    const fallback = (harnesses.find((h) => h.available) || harnesses[0] || {}).key || 'default';
    for (const pane of state.panes) {
      if (!harnesses.some((h) => h.key === pane.profile)) {
        pane.profile = selectKey && harnesses.some((h) => h.key === selectKey)
          ? selectKey
          : fallback;
      } else if (selectKey) {
        // Newly saved agent: assign it to the pane that triggered the dialog
        // only when the caller passed a selectKey and this pane already had it
        // or we re-render after add — handled by the caller setting pane.profile.
      }
    }
    renderReadiness();
    renderPanes();
    if (launchBtn) {
      const anyReady = harnesses.some((h) => h.available);
      launchBtn.disabled = !anyReady;
      launchBtn.title = anyReady ? '' : 'No configured provider is ready to launch.';
    }
  }
  // So a reorder in the sidebar (or another launcher tab) can refresh us.
  tab._refreshHarnesses = () => refreshHarnessUi();

  function openAddCustom(pane) {
    openCustomProfileDialog({
      onSaved: (key) => {
        pane.profile = key;
        refreshHarnessUi(key);
      },
      onDeleted: () => refreshHarnessUi(),
    });
  }

  function openEditCustom(key, pane) {
    openCustomProfileDialog({
      editKey: key,
      onSaved: (savedKey) => {
        if (pane) pane.profile = savedKey;
        refreshHarnessUi(savedKey);
      },
      onDeleted: (deletedKey) => {
        for (const p of state.panes) {
          if (p.profile === deletedKey) p.profile = null;
        }
        refreshHarnessUi();
      },
    });
  }

  function renderPanes() {
    const harnesses = harnessList();
    panesWrap.textContent = '';
    panesWrap.classList.toggle('single', state.panes.length === 1);
    state.panes.forEach((pane, i) => {
      // Keep selection valid if a custom agent was removed elsewhere.
      if (!harnesses.some((h) => h.key === pane.profile)) {
        const fb = harnesses.find((h) => h.available) || harnesses[0];
        pane.profile = fb ? fb.key : 'default';
      }
      const card = el('div', 'lc-pane');
      const head = el('div', 'lc-pane-head');
      const selectedHarness = harnesses.find((h) => h.key === pane.profile);
      const paneNumber = el('span', 'lc-pane-number', `Pane ${String(i + 1).padStart(2, '0')}`);
      const paneSummary = el('span', 'lc-pane-summary', selectedHarness ? selectedHarness.name : pane.profile);
      head.append(paneNumber, paneSummary);
      card.appendChild(head);

      const chipRow = el('div', 'lc-harness');
      for (const h of harnesses) {
        const on = pane.profile === h.key;
        const chip = el('button', 'lc-h-chip' + (on ? ' on' : '') + (h.custom ? ' custom' : ''));
        chip.type = 'button';
        const dot = el('span', 'dot');
        dot.style.background = h.color;
        chip.append(dot, el('span', null, h.name));
        if (!h.available) chip.appendChild(el('span', 'lc-h-state', 'Unavailable'));
        markHarnessControl(chip, h);
        chip.setAttribute('aria-pressed', String(on));
        if (on) {
          chip.style.borderColor = h.color;
          chip.style.boxShadow = `inset 0 0 0 1px ${h.color}33`;
        }
        chip.addEventListener('click', (e) => {
          // A just-finished drag sets data-dragged so we don't also select.
          if (chip.dataset.dragged === '1') {
            delete chip.dataset.dragged;
            e.preventDefault();
            return;
          }
          if (!h.available) return;
          selectPaneProfile(pane, h.key, paneSummary, chipRow);
        });
        if (h.custom) {
          chip.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            openEditCustom(h.key, pane);
          });
        }
        chipRow.appendChild(chip);
      }
      // Plus chip — add any custom instruction (e.g. claude --continue) with its own color.
      const addBtn = el('button', 'lc-h-add');
      addBtn.type = 'button';
      addBtn.title = 'Add custom agent / instruction';
      addBtn.setAttribute('aria-label', 'Add custom agent');
      addBtn.appendChild(el('span', null, '+'));
      addBtn.addEventListener('click', () => openAddCustom(pane));
      chipRow.appendChild(addBtn);
      wireHarnessReorder(chipRow);
      card.appendChild(chipRow);

      const folderRow = el('div', 'lc-folder');
      const input = document.createElement('input');
      input.type = 'text';
      input.placeholder = config.defaultCwd || 'Working folder';
      input.value = pane.cwd || '';
      input.setAttribute('aria-label', `Pane ${i + 1} working folder`);
      input.spellcheck = false;
      input.setAttribute('list', datalist.id);
      input.addEventListener('input', () => {
        pane.cwd = input.value.trim();
        input.classList.remove('invalid');
      });
      const browse = el('button', 'lc-browse', 'Browse…');
      browse.type = 'button';
      browse.addEventListener('click', async () => {
        if (browse.disabled) return;
        browse.disabled = true;
        try {
          const picked = await invoke('pick_folder', { initial: pane.cwd || config.defaultCwd || null });
          if (picked) {
            pane.cwd = picked;
            input.value = picked;
            input.classList.remove('invalid');
          }
        } catch (e) {
          console.warn('pick_folder failed:', e);
        } finally {
          browse.disabled = false;
        }
      });
      folderRow.append(input, browse);
      card.appendChild(folderRow);
      pane._input = input;
      panesWrap.appendChild(card);
    });
  }

  // Crew and workspace name share one row: both are small session-metadata
  // controls, and pairing them is what keeps every setting on one screen at
  // 1366x768 (see the short-screen block in styles.css).
  const metaRow = el('div', 'lc-compose-block lc-meta-row');
  composer.appendChild(metaRow);

  // Crew — the only worker decision that is genuinely the user's: which provider
  // and model their subagents run on. Everything else about a delegation (how
  // many workers, their roles, their briefs, the meeting) is the lead's job and
  // is never asked for here. Two controls, on purpose.
  const crewBlock = el('div', 'lc-meta-cell lc-crew-block');
  crewBlock.appendChild(el('div', 'lc-label', 'Crew  /  who your workers run on'));
  // "None" is a real choice and the default one, not an empty state: hire
  // nobody and this tab's harness runs on its own, exactly as it always has.
  const CREW_NONE = '__none__';
  const crewChips = el('div', 'lc-crew-chips');
  crewChips.setAttribute('role', 'group');
  crewChips.setAttribute('aria-label', 'Worker provider');
  const crewModelRow = el('div', 'lc-crew-model');
  const crewModel = document.createElement('input');
  crewModel.type = 'text';
  crewModel.className = 'lc-crew-model-input';
  crewModel.spellcheck = false;
  crewModel.setAttribute('aria-label', 'Worker model');
  const crewModelList = document.createElement('datalist');
  crewModelList.id = 'lc-crew-models';
  crewModel.setAttribute('list', crewModelList.id);
  let crewModelDirty = false;
  crewModel.addEventListener('input', () => {
    crewModelDirty = true;
    state.crew.model = crewModel.value.trim();
  });
  const crewNote = el('div', 'lc-crew-note');
  crewModelRow.append(el('span', 'lc-crew-model-label', 'Model'), crewModel, crewModelList);
  crewBlock.append(crewChips, crewModelRow, crewNote);
  metaRow.appendChild(crewBlock);

  function renderCrew() {
    const targets = crewTargets();
    crewChips.textContent = '';

    // None leads the row and is always selectable — it is the default state,
    // and picking it back is how you un-hire without hunting for a reset.
    const noneOn = !state.crew.target;
    const noneChip = el('button', 'lc-crew-chip lc-crew-none' + (noneOn ? ' on' : ''));
    noneChip.type = 'button';
    noneChip.dataset.crew = CREW_NONE;
    noneChip.append(el('span', 'dot'), el('span', null, 'None'));
    noneChip.setAttribute('aria-pressed', String(noneOn));
    noneChip.addEventListener('click', () => {
      state.crew.target = null;
      crewModelDirty = false;
      state.crew.model = '';
      renderCrew();
    });
    crewChips.appendChild(noneChip);

    if (!targets.length && workerTargetsLoaded) {
      crewChips.appendChild(el('div', 'lc-crew-empty', 'No worker provider is installed.'));
    }
    for (const target of targets) {
      const on = state.crew.target === target.id;
      const chip = el('button', 'lc-crew-chip' + (on ? ' on' : ''));
      chip.type = 'button';
      const dot = el('span', 'dot');
      dot.style.background = profileColor(target.profileKey || target.id);
      chip.append(dot, el('span', null, target.displayName || target.id));
      chip.setAttribute('aria-pressed', String(on));
      if (!target.available) {
        chip.disabled = true;
        chip.classList.add('off');
        chip.title = target.detail || 'This provider cannot take worker jobs.';
        chip.appendChild(el('span', 'lc-h-state', 'Unavailable'));
      } else if (on) {
        const color = profileColor(target.profileKey || target.id);
        chip.style.borderColor = color;
        chip.style.boxShadow = `inset 0 0 0 1px ${color}33`;
      }
      chip.addEventListener('click', () => {
        if (!target.available) return;
        state.crew.target = target.id;
        // Switching provider re-seeds the model — a model id belongs to exactly
        // one provider, so carrying a typed one across would only be rejected.
        crewModelDirty = false;
        state.crew.model = defaultModelFor(target.id);
        renderCrew();
      });
      crewChips.appendChild(chip);
    }

    const picked = targets.find((target) => target.id === state.crew.target);
    if (!crewModelDirty) {
      state.crew.model = state.crew.target ? defaultModelFor(state.crew.target) : '';
      crewModel.value = state.crew.model || '';
    }
    crewModel.placeholder = picked?.defaultModel || 'provider default';
    crewModel.disabled = !picked || !picked.available;
    crewModelList.textContent = '';
    if (picked?.defaultModel) {
      const option = document.createElement('option');
      option.value = picked.defaultModel;
      crewModelList.appendChild(option);
    }
    if (!state.crew.target) {
      crewNote.textContent = 'No workers: this tab’s harness does the work itself, on its own models. Hire an agent only if you want it to delegate.';
    } else if (picked && !picked.available) {
      crewNote.textContent = picked.detail || 'This provider cannot take worker jobs.';
    } else {
      crewNote.textContent = 'Leave the model empty to let the provider choose. Your lead reads this and staffs the work itself.';
    }
    crewNote.classList.toggle('warn', !!(picked && !picked.available));
  }

  // Only re-render once the real targets are known. Deliberately no "land on
  // the first available provider" rescue: an unhired tab must stay unhired.
  loadWorkerTargets().then(renderCrew);

  // Workspace name (optional) — becomes the tab label and names the saved
  // workspace, exactly like a double-click rename.
  const nameBlock = el('div', 'lc-meta-cell lc-name-block');
  nameBlock.appendChild(el('div', 'lc-label', 'Workspace name  /  optional'));
  const nameInput = document.createElement('input');
  nameInput.type = 'text';
  nameInput.className = 'lc-name';
  nameInput.placeholder = 'e.g. API + UI review';
  nameInput.setAttribute('aria-label', 'Workspace name');
  nameInput.spellcheck = false;
  nameBlock.appendChild(nameInput);
  metaRow.appendChild(nameBlock);

  // Launch — its own control under the Recent workspaces card (right column),
  // not boxed inside that card. Sits in the empty foot of the side column.
  launchBtn = el('button', 'lc-launch', 'Launch workspace');
  launchBtn.type = 'button';
  registerLaunchAction(launchBtn);
  if (!harnessList().some((h) => h.available)) {
    launchBtn.disabled = true;
    launchBtn.title = 'No configured provider is ready to launch.';
  }
  const side = el('div', 'lc-side');
  side.append(recent, launchBtn);

  content.append(composer, side);
  root.appendChild(content);

  async function doLaunch() {
    return runLauncherAction(launchBtn, async () => {
      // Validate typed folders up front — pty_spawn would only fail later,
      // inside the new pane, which is a worse place to find a typo.
      for (const pane of state.panes) {
        if (!pane.cwd) continue;
        let ok = false;
        try { ok = await invoke('dir_exists', { path: pane.cwd }); } catch (e) { ok = true; }
        if (!ok) {
          if (pane._input) pane._input.classList.add('invalid');
          showToast(`Folder not found: ${pane.cwd}`, false);
          return null;
        }
      }
      const specs = state.panes.map((p) => ({ profile: p.profile, cwd: p.cwd || null }));
      for (const p of state.panes) if (p.cwd) addRecentFolder(p.cwd);
      const crew = { target: state.crew.target || null, model: state.crew.model || null };
      const opened = await createSessionTab(specs, state.layout, {
        name: nameInput.value.trim(),
        crew,
      });
      // Deliberately NOT remembered as a global lastCrew: every launcher opens
      // on None, so a crew is always a decision you made for THIS tab.
      if (opened) closeTab(tab.id);
      return opened;
    });
  }

  launchBtn.addEventListener('click', doLaunch);
  tab.view.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      doLaunch();
    }
  });

  renderTiles();
  renderReadiness();
  renderPanes();
  renderCrew();
}

// --- Hotkeys ---
// Combos: Ctrl+N (new), Ctrl+W (close tab), Ctrl+Shift+W (close pane),
// Ctrl+Shift+D / Ctrl+Shift+E (split right / down), Ctrl+Alt+Left/Right (cycle
// panes), Ctrl+, (open config), Alt+Right/Left (cycle tabs), F11.
// Single-tap: AltRight = next tab, AltLeft = prev (only if tapped alone).
let altState = null; // { code, downAt, usedAsModifier }

document.addEventListener('keydown', (e) => {
  if (e.code === 'AltLeft' || e.code === 'AltRight') {
    if (!altState) {
      altState = { code: e.code, downAt: Date.now(), usedAsModifier: false };
    }
  } else if (altState) {
    altState.usedAsModifier = true;
  }

  const lowerKey = typeof e.key === 'string' ? e.key.toLowerCase() : e.key;
  if (e.ctrlKey && e.shiftKey && !e.altKey) {
    if (lowerKey === 'd') { e.preventDefault(); splitActivePane('h'); return; }
    if (lowerKey === 'e') { e.preventDefault(); splitActivePane('v'); return; }
    if (lowerKey === 'w') { e.preventDefault(); closeActivePane(); return; }
  }
  if (e.ctrlKey && !e.shiftKey && !e.altKey) {
    if (lowerKey === 'n') {
      e.preventDefault();
      newTab(profile);
      return;
    }
    if (lowerKey === 'w') {
      e.preventDefault();
      if (activeTabId !== null) closeTab(activeTabId);
      return;
    }
    if (e.key === ',') {
      e.preventDefault();
      invoke('open_config');
      return;
    }
  }
  if (e.ctrlKey && e.altKey && !e.shiftKey) {
    if (e.key === 'ArrowRight') { e.preventDefault(); cyclePane(1); return; }
    if (e.key === 'ArrowLeft') { e.preventDefault(); cyclePane(-1); return; }
  }
  if (e.altKey && !e.ctrlKey && !e.shiftKey) {
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      cycleTab(1);
      if (altState) altState.usedAsModifier = true;
      return;
    }
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      cycleTab(-1);
      if (altState) altState.usedAsModifier = true;
      return;
    }
  }
  if (e.key === 'F11') {
    e.preventDefault();
    toggleFullscreen();
    return;
  }
});

document.addEventListener('keyup', (e) => {
  if (e.code === 'AltLeft' || e.code === 'AltRight') {
    if (altState && altState.code === e.code) {
      const held = Date.now() - altState.downAt;
      const wasTap = held < 450 && !altState.usedAsModifier;
      const which = altState.code;
      altState = null;
      if (wasTap) {
        e.preventDefault();
        if (which === 'AltRight') cycleTab(1);
        else cycleTab(-1);
      }
    }
  }
});

// Make sure losing focus resets alt tracking so we don't false-trigger on return
window.addEventListener('blur', () => { altState = null; });
// Alt+click is a modifier use, not a tap — don't cycle tabs on Alt release
window.addEventListener('mousedown', () => { if (altState) altState.usedAsModifier = true; });

// --- Auto-hide titlebar ---
// Global mousemove listener fires regardless of which element is under the cursor,
// so this bypasses xterm's internal stacking that was eating mouseenter events.
const titlebar = document.getElementById('titlebar');
let titlebarVisible = false;

function showTitlebar() {
  if (!titlebarVisible) {
    titlebar.classList.remove('hidden');
    titlebarVisible = true;
  }
}

function hideTitlebar() {
  if (titlebarVisible) {
    titlebar.classList.add('hidden');
    titlebarVisible = false;
  }
}

window.addEventListener('mousemove', (e) => {
  if (e.clientY <= 6) {
    showTitlebar();
  } else if (titlebarVisible && e.clientY > 44) {
    hideTitlebar();
  }
  // Left edge reveals the sidebar (not while autoscroll owns the pointer).
  if (e.clientX <= 4 && !autoScrollActive) {
    showSidebar();
  }
}, { passive: true });

titlebar.addEventListener('mouseleave', hideTitlebar);

// Title bar buttons (the new-tab + moved to the sidebar rail — #sb-new below)
document.getElementById('min-btn').addEventListener('click', () => appWindow.minimize());
document.getElementById('close-btn').addEventListener('click', () => appWindow.close());

// Maximize / restore toggle. Glyph + tooltip reflect the current state:
// □ = maximize (currently windowed), ❐ = restore (currently maximized).
const maxBtn = document.getElementById('max-btn');
async function refreshMaxBtn() {
  try {
    const maximized = await appWindow.isMaximized();
    maxBtn.innerHTML = maximized ? '&#x2750;' : '&#x25A1;';
    maxBtn.title = maximized ? 'Restore' : 'Maximize';
  } catch (e) {}
}
maxBtn.addEventListener('click', async () => {
  try { await appWindow.toggleMaximize(); } catch (e) {}
  refreshMaxBtn();
});
refreshMaxBtn();

// --- Sidebar (Zen-style, left-edge hover) ---
// A 56px rail slides in when the pointer touches the left edge. Hovering a rail
// icon opens its flyout panel; panels re-render on every open so they always
// show live config/usage state. The whole thing hides shortly after the pointer
// leaves it.
const sidebar = document.getElementById('sidebar');
let sidebarVisible = false;
let sbHideTimer = null;
let sbActivePanel = null;

function showSidebar() {
  clearTimeout(sbHideTimer);
  if (!sidebarVisible) {
    sidebar.classList.remove('hidden');
    sidebarVisible = true;
    usageOnSidebarShow(); // tick countdowns + refetch if stale
  }
}

function hideSidebar() {
  clearTimeout(sbHideTimer);
  if (!sidebarVisible) return;
  sidebar.classList.add('hidden');
  sidebarVisible = false;
  closeSbPanel();
}

function scheduleSidebarHide() {
  clearTimeout(sbHideTimer);
  sbHideTimer = setTimeout(hideSidebar, 260);
}

sidebar.addEventListener('mouseenter', () => clearTimeout(sbHideTimer));
sidebar.addEventListener('mouseleave', scheduleSidebarHide);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && sidebarVisible) hideSidebar();
});

function openSbPanel(panelId) {
  // Already open — leave it alone. A re-render here would rebuild the panel DOM
  // (and replay its bar animations) every time the pointer re-enters the icon.
  if (sbActivePanel === panelId) return;
  const renderer = SB_PANELS[panelId];
  const panel = document.getElementById(panelId);
  if (renderer && panel) renderer(panel);
  for (const btn of sidebar.querySelectorAll('.sb-icon')) {
    btn.classList.toggle('active', btn.dataset.panel === panelId);
  }
  for (const p of sidebar.querySelectorAll('.sb-panel')) {
    p.classList.toggle('open', p.id === panelId);
  }
  // Flyout is CENTERED on its rail icon — the icon lines up with the middle of
  // the open panel, not its top corner (so the panel reads as anchored to what
  // you're hovering). Clamped to the viewport; the island rail is vertically
  // centered, so the clamped viewport Y is converted into the panel container's
  // own coordinate space.
  if (panel) {
    const icon = sidebar.querySelector(`.sb-icon[data-panel="${panelId}"]`);
    const iconRect = icon ? icon.getBoundingClientRect() : null;
    const iconMid = iconRect ? iconRect.top + iconRect.height / 2 : window.innerHeight / 2;
    const ph = panel.offsetHeight;
    const maxTop = Math.max(10, window.innerHeight - ph - 10);
    const viewportTop = Math.min(Math.max(10, iconMid - ph / 2), maxTop);
    const containerTop = panel.parentElement.getBoundingClientRect().top;
    panel.style.top = (viewportTop - containerTop) + 'px';
  }
  sbActivePanel = panelId;
}

function closeSbPanel() {
  for (const btn of sidebar.querySelectorAll('.sb-icon')) btn.classList.remove('active');
  for (const panel of sidebar.querySelectorAll('.sb-panel')) panel.classList.remove('open');
  sbActivePanel = null;
}

for (const btn of sidebar.querySelectorAll('.sb-icon')) {
  // Action icons (no data-panel) close any open flyout instead of opening one.
  btn.addEventListener('mouseenter', () => (btn.dataset.panel ? openSbPanel(btn.dataset.panel) : closeSbPanel()));
}
// Clicking the New-session icon opens the main launcher page in a new tab
// (user call 2026-07-09); its hover panel still offers per-harness quick tabs.
document.getElementById('sb-home').addEventListener('click', () => {
  createLauncherTab();
  hideSidebar();
});
document.getElementById('sb-workers').addEventListener('click', () => {
  createMeetingRoomTab();
  hideSidebar();
});
// The at-a-glance usage stack is read-only — the full panel opens from the
// usage icon above it ONLY (user call 2026-07-09: glance-hover opening it too
// made the flyout pop from both spots).

// Panel renderers — called on every open so content is always current.
function sbPanelHeader(panel, title, extraEl) {
  panel.textContent = '';
  const head = el('div', 'sb-title');
  head.appendChild(el('span', null, title));
  if (extraEl) head.appendChild(extraEl);
  panel.appendChild(head);
  return head;
}

function renderHomePanel(panel) {
  sbPanelHeader(panel, 'New session');
  for (const h of harnessList()) {
    const row = el('button', 'sb-row-btn' + (h.custom ? ' custom' : ''));
    const dot = el('span', 'dot');
    dot.style.background = h.color;
    row.append(dot, el('span', 'grow', h.name), el('span', 'hint', h.available ? 'new tab' : 'unavailable'));
    markHarnessControl(row, h);
    if (h.custom) {
      row.title = (h.detail ? h.detail + '\n' : '') + 'Right-click to edit or delete.';
      row.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        openCustomProfileDialog({
          editKey: h.key,
          onSaved: () => renderHomePanel(panel),
          onDeleted: () => renderHomePanel(panel),
        });
      });
    }
    row.addEventListener('click', () => {
      if (!h.available || row.disabled) return;
      createSessionTab([{ profile: h.key }]);
      hideSidebar();
    });
    panel.appendChild(row);
  }
  const addCustom = el('button', 'sb-row-btn');
  addCustom.append(el('span', 'grow', '+ Add custom agent'), el('span', 'hint', 'instruction'));
  addCustom.addEventListener('click', () => {
    openCustomProfileDialog({
      onSaved: (key) => {
        createSessionTab([{ profile: key }]);
        hideSidebar();
      },
    });
  });
  panel.appendChild(addCustom);
  const lp = el('button', 'sb-row-btn');
  lp.append(el('span', 'grow', 'Open launcher page…'), el('span', 'hint', 'layouts'));
  lp.addEventListener('click', () => {
    createLauncherTab();
    hideSidebar();
  });
  panel.appendChild(lp);
  panel.appendChild(el('div', 'sb-note', `New tabs open in ${config.defaultCwd || 'the profile folder'}. Use the launcher or Projects for a specific folder. Custom agents run as PowerShell instructions (e.g. claude --continue).`));
}

// (focusedHarness / onFocusHarnessMaybeChanged were removed 2026-07-11 with
// the "panel follows the focused tile" behavior — the Usage panel now always
// shows both wired providers, Claude then Grok. The app still never injects
// model/effort flags — each CLI's /model rules.)

function renderProjectsPanel(panel) {
  sbPanelHeader(panel, 'Projects');
  const harnesses = harnessList();
  const sel = document.createElement('select');
  sel.className = 'sb-select';
  for (const h of harnesses) {
    const opt = document.createElement('option');
    opt.value = h.key;
    opt.textContent = h.available ? `Open with ${h.name}` : `${h.name} — unavailable`;
    opt.disabled = !h.available;
    sel.appendChild(opt);
  }
  panel.appendChild(sel);

  const recents = Array.isArray(config.recentFolders) ? config.recentFolders : [];
  panel.appendChild(el('div', 'sb-sub', 'Recent folders'));
  if (!recents.length) {
    panel.appendChild(el('div', 'sb-note', 'Folders you launch land here.'));
  }
  for (const p of recents) {
    const row = el('button', 'sb-row-btn');
    row.append(el('span', 'grow', baseName(p) || p), el('span', 'hint', p));
    row.title = p;
    row.addEventListener('click', () => {
      createSessionTab([{ profile: sel.value, cwd: p }]);
      addRecentFolder(p);
      hideSidebar();
    });
    panel.appendChild(row);
  }

  const browse = el('button', 'sb-row-btn');
  browse.append(el('span', 'grow', 'Browse for folder…'));
  browse.addEventListener('click', async () => {
    try {
      const picked = await invoke('pick_folder', { initial: defaultFolder() || null });
      if (picked) {
        addRecentFolder(picked);
        createSessionTab([{ profile: sel.value, cwd: picked }]);
        hideSidebar();
      }
    } catch (e) { console.warn('pick_folder failed:', e); }
  });
  panel.appendChild(browse);
}

// The + flyout: one chip per harness, each adding a tile of that tool to the
// current tab (smart auto-tile direction, focused pane's folder). Replaced the
// Split & layout panel 2026-07-09 (user call) — splitting stays on the
// Ctrl+Shift+D/E/W hotkeys.
function renderNewTilePanel(panel) {
  sbPanelHeader(panel, 'New tile');
  const tab = getActiveTab();
  const isSessions = tab && tab.kind === 'sessions';
  const count = isSessions ? tab.sessions.length : 0;
  const canAdd = isSessions; // no pane cap — the split tree holds any number

  const addRow = el('div', 'sb-chip-row');
  for (const h of harnessList()) {
    const chip = el('button', 'lc-h-chip' + (h.custom ? ' custom' : ''));
    const dot = el('span', 'dot');
    dot.style.background = h.color;
    chip.append(dot, el('span', null, h.name));
    if (!h.available) chip.appendChild(el('span', 'lc-h-state', 'Unavailable'));
    markHarnessControl(chip, h);
    // Dim chips when there's no session tab to tile into — still reorderable.
    if (!canAdd) chip.style.opacity = '0.4';
    if (h.custom) {
      chip.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        openCustomProfileDialog({
          editKey: h.key,
          onSaved: () => renderNewTilePanel(panel),
          onDeleted: () => renderNewTilePanel(panel),
        });
      });
    }
    chip.addEventListener('click', async (e) => {
      if (chip.dataset.dragged === '1') {
        delete chip.dataset.dragged;
        e.preventDefault();
        return;
      }
      if (!canAdd || !h.available || chip.getAttribute('aria-disabled') === 'true') return;
      await addTileToActiveTab(h.key); // no direction = smart auto-tile
      hideSidebar();                   // show the new tile immediately
    });
    addRow.appendChild(chip);
  }
  const addBtn = el('button', 'lc-h-add');
  addBtn.type = 'button';
  addBtn.title = 'Add custom agent / instruction';
  addBtn.setAttribute('aria-label', 'Add custom agent');
  addBtn.appendChild(el('span', null, '+'));
  addBtn.addEventListener('click', () => {
    openCustomProfileDialog({
      onSaved: async (key) => {
        if (canAdd) {
          await addTileToActiveTab(key);
          hideSidebar();
        } else {
          renderNewTilePanel(panel);
          showToast('Custom agent saved — open a terminal tab to add a tile.');
        }
      },
      onDeleted: () => renderNewTilePanel(panel),
    });
  });
  addRow.appendChild(addBtn);
  wireHarnessReorder(addRow);
  panel.appendChild(addRow);

  panel.appendChild(el('div', 'sb-note',
    isSessions
      ? `Adds a tile to this tab (${count} now, no limit) in the focused pane's folder. Drag the boundary between tiles to resize. Ctrl+Shift+D/E split right/down, Ctrl+Shift+W closes a pane, Ctrl+Alt+←/→ moves focus. Use + to add a custom PowerShell instruction.`
      : 'Open a terminal tab first — the launcher page can start a multi-pane layout directly.'));
}

function renderHistoryPanel(panel) {
  sbPanelHeader(panel, 'Workspaces');
  const list = wsList();
  if (!list.length) {
    panel.appendChild(el('div', 'sb-note',
      'Every tab you launch lands here as a workspace — its snap grid, harnesses and folders. Double-click a tab to name its workspace.'));
    return;
  }
  for (const w of list) {
    const n = (w.panes || []).length;
    const blocked = workspaceUnavailableHarness(w);
    const row = el('div', 'sb-row');
    const btn = el('button', 'sb-row-btn');
    btn.append(
      wsPreviewEl(w),
      el('span', 'grow', w.name || baseName((w.panes || [])[0]?.cwd) || 'Workspace'),
      el('span', 'hint', blocked ? 'unavailable' : `${n} pane${n > 1 ? 's' : ''}`)
    );
    btn.title = blocked
      ? blocked.detail
      : (w.panes || []).map((p) => `${p.profile}: ${p.cwd || ''}`).join('\n');
    if (blocked) {
      btn.disabled = true;
      btn.classList.add('unavailable');
      btn.dataset.status = 'unavailable';
    }
    btn.addEventListener('click', () => {
      openWorkspace(w);
      hideSidebar();
    });
    const rm = el('button', 'rm', '×');
    rm.title = 'Remove from history';
    rm.addEventListener('click', (e) => {
      e.stopPropagation();
      deleteWorkspace(w.id);
      renderHistoryPanel(panel);
    });
    row.append(btn, rm);
    panel.appendChild(row);
  }
  panel.appendChild(el('div', 'sb-note',
    'Click one to reopen the same snap grid with the same projects. Double-click a tab to rename its workspace.'));
}

function renderSettingsPanel(panel) {
  sbPanelHeader(panel, 'Settings');

  panel.appendChild(el('div', 'sb-sub', 'Font size'));
  const stepper = el('div', 'sb-stepper');
  const minus = el('button', 'sb-btn', '−');
  const val = el('span', 'val', String(config.fontSize || 14));
  const plus = el('button', 'sb-btn', '+');
  const setFont = (delta) => {
    const size = Math.max(8, Math.min(28, (Number(config.fontSize) || 14) + delta));
    persistPatch({ fontSize: size });
    val.textContent = String(size);
    for (const t of tabs) {
      for (const s of t.sessions) {
        try { s.term.options.fontSize = size; } catch (e) {}
      }
    }
    fitTab(getActiveTab());
  };
  minus.addEventListener('click', () => setFont(-1));
  plus.addEventListener('click', () => setFont(1));
  stepper.append(minus, val, plus);
  panel.appendChild(stepper);

  panel.appendChild(el('div', 'sb-sub', 'Renderer'));
  const rendRow = el('div', 'sb-chip-row');
  const current = String(config.renderer || 'canvas').toLowerCase();
  for (const r of ['canvas', 'dom', 'webgl']) {
    const chip = el('button', 'sb-chip' + (current === r ? ' on' : ''), r);
    chip.addEventListener('click', () => {
      persistPatch({ renderer: r });
      renderSettingsPanel(panel);
      showToast(`Renderer: ${r} (new sessions)`);
    });
    rendRow.appendChild(chip);
  }
  panel.appendChild(rendRow);

  const workerSettings = config.workerMeeting || {};
  const workerDefaults = workerSettings.defaults || {};
  const saveWorker = (patch, message) => {
    persistPatch({ workerMeeting: patch });
    if (message) showToast(message);
  };
  // No default target, no worker-model default, and no fallback ladder here
  // (removed 2026-07-15): which agent works for you is chosen per tab on the
  // launcher, so a global default could only contradict it. What is left is
  // policy — limits and permissions — which no crew pick decides.
  panel.appendChild(el('div', 'sb-sub', 'Worker limits'));
  const workerGrid = el('div', 'wk-settings-grid');
  const numberSetting = (label, value, min, max, onChange) => {
    const wrap = el('label', 'wk-setting');
    const input = document.createElement('input');
    input.type = 'number'; input.min = String(min); input.max = String(max); input.value = String(value);
    input.addEventListener('change', () => onChange(Math.max(min, Math.min(max, Number(input.value) || min))));
    wrap.append(el('span', null, label), input);
    return wrap;
  };
  workerGrid.append(
    numberSetting('Meeting parallel', workerDefaults.maxParallel || 4, 1, workerSettings.maxConcurrency || 8,
      (value) => saveWorker({ defaults: { maxParallel: value } }, 'Worker parallelism saved')),
    numberSetting('Global workers', workerSettings.maxConcurrency || 8, 1, 32,
      (value) => saveWorker({ maxConcurrency: value }, 'Global worker limit saved')),
    numberSetting('Timeout sec', workerDefaults.timeoutSec || 3600, 1, 86400,
      (value) => saveWorker({ defaults: { timeoutSec: value } }, 'Worker timeout saved')),
    numberSetting('Maximum depth', workerSettings.maxDepth ?? 1, 1, 8,
      (value) => saveWorker({ maxDepth: value }, 'Worker depth saved')),
  );
  panel.appendChild(workerGrid);

  const isolation = mrSelect([
    { value: 'auto', label: 'Isolation: automatic' },
    { value: 'shared', label: 'Isolation: shared folder' },
    { value: 'worktree', label: 'Isolation: worktree when supported' },
  ], workerDefaults.isolation || 'auto');
  isolation.className = 'sb-select';
  isolation.addEventListener('change', () => saveWorker({ defaults: { isolation: isolation.value } }, 'Worker isolation saved'));
  panel.appendChild(isolation);

  panel.appendChild(el('div', 'sb-sub', 'Worker permissions'));
  const permissionGrid = el('div', 'wk-permission-grid');
  const permissions = workerSettings.permissions || {};
  for (const kind of ['research', 'review', 'testing', 'implementation']) {
    const wrap = el('label', 'wk-setting');
    const select = mrSelect([
      { value: 'readOnly', label: 'Read only' },
      { value: 'workspaceWrite', label: 'Workspace write' },
    ], permissions[kind] || (kind === 'research' || kind === 'review' ? 'readOnly' : 'workspaceWrite'));
    select.className = 'sb-select';
    select.addEventListener('change', () => saveWorker({ permissions: { [kind]: select.value } }, `${kind} permission saved`));
    wrap.append(el('span', null, kind), select);
    permissionGrid.appendChild(wrap);
  }
  panel.appendChild(permissionGrid);
  panel.appendChild(el('div', 'sb-note wk-separation-note', 'Worker-only settings, and they apply only once a tab hires a crew on the launcher. With no crew — the default — the harness runs on its own as usual. Interactive Claude, Codex, Grok, and OpenCode sessions keep their own CLI model and effort choices. Unrestricted approval is never enabled here.'));

  panel.appendChild(el('div', 'sb-sub', 'Config'));
  const openCfg = el('button', 'sb-row-btn');
  openCfg.append(el('span', 'grow', 'Open config.json'), el('span', 'hint', 'Ctrl+,'));
  openCfg.addEventListener('click', () => invoke('open_config'));
  panel.appendChild(openCfg);
  panel.appendChild(el('div', 'sb-note', 'Font size applies live; renderer and hand-edits apply to new sessions or on restart.'));
}

function renderKeysPanel(panel) {
  sbPanelHeader(panel, 'Shortcuts');
  const grid = el('div', 'sb-keys');
  const KEYS = [
    ['Ctrl+N', 'New tab / launcher'],
    ['Ctrl+W', 'Close tab'],
    ['Ctrl+Shift+D', 'Split pane right'],
    ['Ctrl+Shift+E', 'Split pane down'],
    ['Ctrl+Shift+W', 'Close pane'],
    ['Ctrl+Alt+←/→', 'Focus pane'],
    ['Long-press tile', 'Drag to rearrange'],
    ['Alt+←/→', 'Switch tab'],
    ['Ctrl+C', 'Copy selection / interrupt'],
    ['Ctrl+Shift+V', 'Paste (files/text/image)'],
    ['Shift+Enter', 'Newline (no submit)'],
    ['Middle-click', 'Autoscroll'],
    ['Shift+drag', 'Select inside TUIs'],
    ['Ctrl+,', 'Open config.json'],
    ['F11', 'Fullscreen'],
  ];
  for (const [k, d] of KEYS) {
    grid.appendChild(el('kbd', null, k));
    grid.appendChild(el('span', null, d));
  }
  panel.appendChild(grid);
}

const SB_PANELS = {
  'panel-new': renderNewTilePanel,
  'panel-home': renderHomePanel,
  'panel-usage': (panel) => renderUsage(panel),
  'panel-projects': renderProjectsPanel,
  'panel-history': renderHistoryPanel,
  'panel-workers': renderWorkersPanel,
  'panel-settings': renderSettingsPanel,
  'panel-keys': renderKeysPanel,
};

// --- Grok Workers panel (job ledger from list_worker_jobs) ---
// Local-only ledger the Rust side maintains for grok worker jobs. Running jobs
// sit in an Active section (spinner badge + per-second elapsed tick); finished
// ones drop to a dimmer Recent list, dismissible per row (hover ✕) or wholesale
// (Clear). Dismissals persist as config.workersHidden — ids only; the ledger
// FILES on disk are never touched (the /grok skill's report.ps1/jobs.ps1 read
// them). Expanding a row shows its REPORT; "Open in tile" resumes the session
// via createSessionTab + extraArgs --resume <sessionId>; Cancel (running rows
// only) goes through the backend's name-checked kill. The rail icon carries a
// pulsing amber badge whenever anything is running — activity is visible
// without opening the panel.
let workersExpandedId = null;
let workersReportCache = Object.create(null);
let workersRefreshTimer = null; // 5s data repaint (paused while a report is open)
let workersTickTimer = null;    // 1s text-only elapsed tick for running rows
let workersPaintGen = 0;
let workersScope = 'all';

async function workerBroker(operation, payload) {
  return invoke('worker_broker_call', { operation, payload: payload || {} });
}

// --- Crew ---------------------------------------------------------------
// A crew is a tab's standing answer to "who works for me": one provider + model
// for the workers its lead delegates to. It is deliberately NOT a model choice
// for the tile itself — interactive sessions stay profile-defined and never
// receive a model or effort flag. The pick is stamped into the tile's PTY
// environment as TERMINALAPP_SESSION_ID and resolved broker-side, so the lead
// can neither forge nor forget it.
let workerTargetsCache = null;
let workerTargetsLoaded = false;
let workerTargetsPromise = null;

// `fake` only exists behind an opt-in test env var; it must never be offerable.
function crewTargets() {
  return (workerTargetsCache || []).filter((target) => target.id !== 'fake');
}

async function loadWorkerTargets(force) {
  if (!force && workerTargetsLoaded) return workerTargetsCache || [];
  if (!workerTargetsPromise) {
    workerTargetsPromise = workerBroker('list_worker_targets')
      .then((targets) => {
        workerTargetsCache = Array.isArray(targets) ? targets : [];
        return workerTargetsCache;
      })
      .catch((err) => {
        console.warn('worker targets unavailable:', err);
        workerTargetsCache = workerTargetsCache || [];
        return workerTargetsCache;
      })
      .finally(() => {
        workerTargetsLoaded = true;
        workerTargetsPromise = null;
      });
  }
  return workerTargetsPromise;
}

function defaultModelFor(targetId) {
  const live = (workerTargetsCache || []).find((target) => target.id === targetId);
  if (live && live.defaultModel) return live.defaultModel;
  return config.workerMeeting?.adapters?.[targetId]?.defaultModel || '';
}

// Nobody, every time (user call 2026-07-15). A launcher never opens with an
// agent pre-hired: no last-pick memory, no configured default target, no
// "first available" guess. Hiring is an explicit, per-tab act — and until you
// make it, the harness behaves exactly as it did before workers existed.
function seedCrew() {
  return { target: null, model: '' };
}

function normalizeCrew(crew) {
  return {
    target: (crew && crew.target) || null,
    model: (crew && typeof crew.model === 'string' && crew.model.trim()) || null,
  };
}

function crewLabel(crew) {
  if (!crew || !crew.target) return 'no workers';
  const target = (workerTargetsCache || []).find((value) => value.id === crew.target);
  const name = target?.displayName || crew.target;
  return crew.model ? `${name} · ${crew.model}` : name;
}

// One id per TAB — the "instance" a crew belongs to. Panes of the same tab share
// it, so re-crewing the tab re-crews every lead inside it at once.
function newSessionId() {
  const raw = (crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`).replace(/[^a-zA-Z0-9]/g, '');
  return `tab_${raw}`;
}

async function pushCrew(sessionId, crew) {
  if (!sessionId) return null;
  try {
    return await workerBroker('set_session_crew', {
      sessionId,
      target: crew?.target || null,
      model: crew?.model || null,
    });
  } catch (err) {
    console.warn('could not set session crew:', err);
    return null;
  }
}

function normalizeWorkerJob(job) {
  const statusMap = { done: 'succeeded', timeout: 'timed_out' };
  const status = statusMap[job.status] || job.status || 'orphaned';
  return {
    ...job,
    status,
    provider: job.provider || 'grok',
    model: job.resolvedModel || job.model || '',
    sessionId: (job.session && job.session.id) || job.sessionId || '',
    startedAt: job.startedAt || job.createdAt || '',
    endedAt: job.endedAt || '',
    durationSec: job.durationSec,
    reportPresent: !!job.reportPresent,
    source: job.source || 'legacy-grok',
  };
}

async function listWorkerRecords(limit) {
  try {
    const jobs = await workerBroker('list_worker_jobs', { limit, includeLegacy: true });
    if (Array.isArray(jobs)) return jobs.map(normalizeWorkerJob);
  } catch (e) { /* older backend: use the original Grok ledger command */ }
  const jobs = await invoke('list_worker_jobs', { limit });
  return Array.isArray(jobs) ? jobs.map(normalizeWorkerJob) : [];
}

async function workerResult(job) {
  try {
    const result = await workerBroker('worker_result', { id: job.id });
    if (result && result.report != null) return String(result.report);
    if (job.source !== 'legacy-grok') return '';
    throw new Error('canonical worker broker unavailable');
  } catch (e) {
    const legacyId = String(job.id || '').replace(/^legacy-grok:/, '');
    const result = await invoke('get_worker_report', { id: legacyId });
    return result == null ? '' : String(result);
  }
}

function workerIsActive(job) {
  return ['queued', 'starting', 'running', 'cancel_requested'].includes(job.status);
}

function formatWorkerDuration(sec) {
  if (sec == null || !isFinite(sec)) return '';
  const s = Math.max(0, Math.floor(Number(sec)));
  if (s < 60) return s + 's';
  const m = Math.floor(s / 60);
  const r = s % 60;
  return m + 'm ' + r + 's';
}

function workerAgo(iso) {
  const t = Date.parse(iso);
  if (!isFinite(t)) return '';
  const s = (Date.now() - t) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return Math.floor(s / 60) + 'm ago';
  if (s < 86400) return Math.floor(s / 3600) + 'h ago';
  return Math.floor(s / 86400) + 'd ago';
}

function workerElapsedText(startedAt) {
  const t = Date.parse(startedAt);
  return isFinite(t) ? formatWorkerDuration((Date.now() - t) / 1000) : '';
}

function workerHint(job) {
  if (job.status === 'queued') return 'queued';
  if (job.status === 'starting') return 'starting';
  if (job.status === 'cancel_requested') return 'stopping';
  if (job.status === 'running') return workerElapsedText(job.startedAt);
  if (job.durationSec != null) return formatWorkerDuration(job.durationSec);
  return '';
}

// Second line under the name: designation + the real job label, then how it
// ended / how old. (The project folder lives in the row tooltip via cwd.)
function workerMeta(job) {
  const parts = [workerRole(job)];
  if (job.label) parts.push(job.label);
  if (job.status === 'orphaned') parts.push(job.source === 'legacy-grok' ? 'wrapper killed' : 'broker stopped');
  else if (job.status === 'failed') parts.push(job.exitCode != null ? 'exit ' + job.exitCode : 'failed');
  else if (job.status === 'timed_out') parts.push('timed out');
  else if (job.status === 'cancelled') parts.push('cancelled');
  if (!workerIsActive(job)) {
    const ago = workerAgo(job.endedAt || job.startedAt);
    if (ago) parts.push(ago);
  }
  return parts.join(' · ');
}

const WORKER_GLYPH = { succeeded: '✓', failed: '✕', timed_out: '✕', cancelled: '–', orphaned: '!' };

// Purely-cosmetic staff roster (user call 2026-07-12, "for my visual
// satisfaction"): every job gets a stable human name + a designation guessed
// from its label. The name hashes off the job id, so a worker keeps its
// identity across repaints and sessions; the real label stays in the meta
// line and tooltip — nothing functional reads these.
const WORKER_FIRST = ['Imogen', 'Casper', 'Wren', 'Bastian', 'Odette', 'Felix',
  'Marlowe', 'Sable', 'Quill', 'Ines', 'Roderick', 'Vesper', 'Hollis', 'Petra',
  'Lazlo', 'Mireille', 'Oswin', 'Thea', 'Corbin', 'Elowen'];
const WORKER_LAST = ['Hartley', 'Voss', 'Calloway', 'Thorne', 'Merrick',
  'Ashdown', 'Pemberton', 'Locke', 'Fairweather', 'Bramble', 'Hale',
  'Winterbourne', 'Cross', 'Duval', 'Ferris', 'Nightingale', 'Quimby',
  'Stroud', 'Vale', 'Mott'];
function workerName(job) {
  const s = String(job.id || job.label || '');
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return WORKER_FIRST[h % WORKER_FIRST.length] + ' ' +
    WORKER_LAST[(h >>> 5) % WORKER_LAST.length];
}
const WORKER_ROLES = [
  [/rust|backend|cmd|api/, 'Systems Engineer'],
  [/front|ui|panel|client|page|landing/, 'Frontend Engineer'],
  [/infra|server|shell|scaffold/, 'Infrastructure Engineer'],
  [/engine|sim/, 'Engine Programmer'],
  [/solver|logic|puzzle/, 'Logician'],
  [/audio|sfx|music|avfx|-fx|fx-/, 'A/V Artificer'],
  [/review|opinion|audit/, 'Code Reviewer'],
  [/test|verify|qa/, 'QA Engineer'],
  [/art|sprite|pixel|icon/, 'Pixel Artist'],
  [/doc|spec|writ/, 'Technical Writer'],
  [/explore|research|summar/, 'Field Researcher'],
  [/port|migrat|convert/, 'Migration Crew'],
];
function workerRole(job) {
  if (job.role) return String(job.role);
  const l = String(job.label || '').toLowerCase();
  for (const [re, role] of WORKER_ROLES) if (re.test(l)) return role;
  return 'General Contractor';
}

function workersHiddenIds() {
  return Array.isArray(config.workersHidden) ? config.workersHidden : [];
}

function hideWorkerJobs(ids) {
  // Ids accumulate forever, so cap the hidden list — anything old enough to
  // fall off it has also fallen out of the fetch window and stays invisible.
  const merged = [...new Set([...workersHiddenIds(), ...ids])].slice(-200);
  persistPatch({ workersHidden: merged });
}

// Rail badge: amber pulse on the workers icon while anything is running —
// one cheap ledger read per 20s, plus a refresh on every panel paint.
function setWorkersRailBadge(on) {
  const icon = document.getElementById('sb-workers');
  if (icon) icon.classList.toggle('wk-active', !!on);
}
async function pollWorkersRailBadge() {
  try {
    const res = await listWorkerRecords(10);
    setWorkersRailBadge(res.some(workerIsActive));
  } catch (e) { /* backend absent — leave the badge off */ }
}
pollWorkersRailBadge();
setInterval(pollWorkersRailBadge, 20000);

// openSbPanel early-returns when already open, so the intervals (not re-open)
// keep the content live: a 5s repaint for statuses — paused while a report is
// expanded so the reader isn't rug-pulled — and a 1s elapsed tick that only
// touches text nodes (no DOM rebuild under the pointer every second).
function renderWorkersPanel(panel) {
  if (workersRefreshTimer) {
    clearInterval(workersRefreshTimer);
    workersRefreshTimer = null;
  }
  if (workersTickTimer) {
    clearInterval(workersTickTimer);
    workersTickTimer = null;
  }
  workersExpandedId = null;
  // Don't wipe the report cache across refreshes of the same open — only on a
  // fresh open of the panel (this function). Keeps re-expand snappy.
  workersReportCache = Object.create(null);
  paintWorkersPanel(panel);
  workersRefreshTimer = setInterval(() => {
    if (!panel.classList.contains('open')) {
      clearInterval(workersRefreshTimer);
      workersRefreshTimer = null;
      return;
    }
    if (workersExpandedId === null) paintWorkersPanel(panel);
  }, 5000);
  workersTickTimer = setInterval(() => {
    if (!panel.classList.contains('open')) {
      clearInterval(workersTickTimer);
      workersTickTimer = null;
      return;
    }
    for (const h of panel.querySelectorAll('.wk-hint[data-start]')) {
      h.textContent = workerElapsedText(h.dataset.start);
    }
  }, 1000);
}

// "CREW · this tab" — retarget the focused tab's workers without relaunching it.
// The broker reads the crew fresh on every submit, so the next delegation picks
// this up with no respawn and no broker restart; already-running workers keep the
// crew they were hired under.
function crewSwitcher(panel) {
  const tab = getActiveTab();
  const row = el('div', 'wk-crew');
  if (!tab || tab.kind !== 'sessions' || !tab.sessionId) {
    row.appendChild(el('div', 'wk-crew-idle', 'Open a session tab to set its crew.'));
    return row;
  }
  const head = el('div', 'wk-crew-head');
  head.append(el('span', 'wk-crew-title', 'Crew'), el('span', 'wk-crew-scope', tab.label || 'this tab'));
  row.appendChild(head);

  const select = document.createElement('select');
  select.className = 'wk-crew-select';
  select.setAttribute('aria-label', 'Worker provider for this tab');
  const model = document.createElement('input');
  model.type = 'text';
  model.className = 'wk-crew-model';
  model.spellcheck = false;
  model.setAttribute('aria-label', 'Worker model for this tab');

  const paint = () => {
    const targets = crewTargets();
    select.textContent = '';
    select.disabled = false;
    // "None" is the default and always offered: un-hiring a tab is a normal
    // move, and with no crew the harness just runs on its own.
    const none = document.createElement('option');
    none.value = '';
    none.textContent = targets.length || workerTargetsLoaded
      ? 'None — harness runs on its own'
      : 'Checking…';
    none.selected = !tab.crew?.target;
    select.appendChild(none);
    for (const target of targets) {
      const option = document.createElement('option');
      option.value = target.id;
      option.textContent = target.available
        ? (target.displayName || target.id)
        : `${target.displayName || target.id} — unavailable`;
      option.disabled = !target.available;
      if (tab.crew?.target === target.id) option.selected = true;
      select.appendChild(option);
    }
    model.value = tab.crew?.model || '';
    model.placeholder = defaultModelFor(tab.crew?.target) || 'provider default';
    model.disabled = !tab.crew?.target;
  };

  const commit = async () => {
    tab.crew = normalizeCrew({ target: select.value || null, model: model.value });
    const registered = await pushCrew(tab.sessionId, tab.crew);
    saveWorkspace(tab); // the crew rides with the workspace entry
    // pushCrew swallows broker failures (returns null) — don't claim a crew
    // the broker never heard about.
    if (registered) showToast(`Crew: ${crewLabel(tab.crew)}`);
    else showToast('Crew not set — worker broker unreachable', false);
  };
  select.addEventListener('change', () => {
    // A model id belongs to one provider — re-seed rather than carry it across.
    // Un-hiring clears it outright; an empty crew is a clear, broker-side.
    model.value = select.value ? (defaultModelFor(select.value) || '') : '';
    model.disabled = !select.value;
    commit();
  });
  model.addEventListener('change', commit);

  const controls = el('div', 'wk-crew-controls');
  controls.append(select, model);
  row.appendChild(controls);
  loadWorkerTargets().then(paint);
  paint();
  return row;
}

async function paintWorkersPanel(panel) {
  const gen = ++workersPaintGen;
  let jobs = [];
  try {
    const res = await listWorkerRecords(30);
    if (Array.isArray(res)) jobs = res;
  } catch (e) {
    console.warn('list_worker_jobs failed:', e);
  }
  if (gen !== workersPaintGen) return;

  const activeTab = getActiveTab();
  const currentMeetingId = activeTab?.kind === 'meeting' ? activeTab.meetingId : null;
  if (workersScope === 'current' && !currentMeetingId) workersScope = 'all';
  if (workersScope === 'current') jobs = jobs.filter((job) => job.meetingId === currentMeetingId);
  const hidden = new Set(workersHiddenIds());
  const active = jobs.filter(workerIsActive);
  const finished = jobs.filter((j) => !workerIsActive(j) && !hidden.has(j.id));
  const recent = finished.slice(0, 10);
  setWorkersRailBadge(active.length > 0);

  const headActions = el('span', 'wk-head-actions');
  const scope = el('span', 'wk-scope');
  for (const value of ['current', 'all']) {
    const button = el('button', workersScope === value ? 'on' : '', value === 'current' ? 'Current' : 'All');
    button.disabled = value === 'current' && !currentMeetingId;
    button.addEventListener('click', () => { workersScope = value; paintWorkersPanel(panel); });
    scope.appendChild(button);
  }
  const openBtn = el('button', 'sb-btn', 'Open');
  openBtn.title = 'Open the Meeting Room';
  openBtn.addEventListener('click', () => { createMeetingRoomTab(); hideSidebar(); });
  const refreshBtn = el('button', 'sb-btn', 'Refresh');
  refreshBtn.addEventListener('click', () => paintWorkersPanel(panel));
  headActions.append(scope, openBtn, refreshBtn);
  sbPanelHeader(panel, 'Worker Meeting', headActions);

  panel.appendChild(crewSwitcher(panel));

  const settings = config.workerMeeting || {};
  const running = active.filter((job) => job.status === 'running').length;
  panel.appendChild(el('div', 'wk-summary', `${running}/${Number(settings.maxConcurrency) || 8} active`));

  if (!jobs.length) {
    panel.appendChild(el('div', 'sb-note', 'Nobody has been hired yet. Your lead hires the crew when it decides to delegate.'));
    return;
  }

  const aHead = el('div', 'wk-sec');
  aHead.append(
    el('span', 'wk-sec-name', 'On the clock'),
    el('span', 'wk-count' + (active.length ? ' on' : ''), String(active.length))
  );
  panel.appendChild(aHead);
  if (active.length) {
    for (const job of active) panel.appendChild(workerRow(panel, job));
  } else {
    panel.appendChild(el('div', 'sb-note wk-idle', 'Nobody on the clock.'));
  }

  const rHead = el('div', 'wk-sec');
  rHead.append(el('span', 'wk-sec-name', 'Clocked out'));
  if (finished.length) {
    const clear = el('button', 'wk-clear', 'Clear');
    clear.title = 'Hide these finished jobs (ledger files are kept)';
    clear.addEventListener('click', () => {
      hideWorkerJobs(finished.map((j) => j.id));
      paintWorkersPanel(panel);
    });
    rHead.appendChild(clear);
  }
  panel.appendChild(rHead);
  if (recent.length) {
    for (const job of recent) panel.appendChild(workerRow(panel, job));
  } else {
    panel.appendChild(el('div', 'sb-note', 'Nobody has clocked out yet.'));
  }

  // openSbPanel clamped the flyout's top while it was still just a header —
  // the rows above arrived async and grow it downward, so re-clamp or a full
  // ledger runs off the bottom of the viewport.
  if (panel.classList.contains('open')) {
    const rect = panel.getBoundingClientRect();
    const over = rect.bottom - (window.innerHeight - 10);
    if (over > 0) {
      const containerTop = panel.parentElement.getBoundingClientRect().top;
      const minTop = 10 - containerTop; // keep the top on-screen too
      panel.style.top = Math.max(minTop, (parseFloat(panel.style.top) || 0) - over) + 'px';
    }
  }
}

async function openWorkerInTile(job) {
  try {
    const spec = await workerBroker('open_spec', { id: job.id });
    await createSessionTab([{ profile: spec.profileKey || job.provider || 'default', cwd: spec.cwd || job.cwd || null, workerSpawn: spec }]);
    hideSidebar();
    return;
  } catch (e) { /* canonical sessions may be unavailable on an older backend */ }
  if (job.provider === 'grok') {
    await createSessionTab([{ profile: 'grok', cwd: job.cwd || null, extraArgs: job.sessionId ? ['--resume', job.sessionId] : [] }]);
    hideSidebar();
  } else {
    showToast('This worker session cannot be opened interactively', false);
  }
}

async function cancelWorkerById(job) {
  try {
    const result = await workerBroker('cancel_worker', { id: job.id, reason: 'Cancelled from Worker Meeting' });
    if (result != null) return true;
    if (job.source !== 'legacy-grok') return false;
    throw new Error('canonical worker broker unavailable');
  } catch (e) {
    if (job.source === 'legacy-grok' && job.pid != null) {
      try { return !!(await invoke('cancel_worker_job', { pid: job.pid })); } catch (err) { return false; }
    }
    return false;
  }
}

function workerRow(panel, job) {
  const wrap = el('div', 'wk-job wk-' + job.status + (workersExpandedId === job.id ? ' open' : ''));
  const row = el('button', 'sb-row-btn wk-row');
  const badge = el('span', 'wk-badge wk-b-' + job.status, WORKER_GLYPH[job.status] || '');
  const col = el('span', 'wk-col');
  const nameLine = el('span', 'wk-name-line');
  nameLine.appendChild(el('span', 'wk-label', workerName(job)));
  nameLine.appendChild(el('span', `wk-provider wk-p-${job.provider || 'unknown'}`, job.provider || 'worker'));
  if (job.model) nameLine.appendChild(el('span', 'wk-model', job.model));
  col.appendChild(nameLine);
  const meta = workerMeta(job);
  if (meta) col.appendChild(el('span', 'wk-meta', meta));
  const hint = el('span', 'hint wk-hint', workerHint(job));
  if (job.status === 'running') hint.dataset.start = job.startedAt;
  row.append(badge, col, hint);
  row.title = [job.id, job.cwd, job.status].filter(Boolean).join(' · ');
  if (!workerIsActive(job)) {
    const x = el('span', 'wk-x', '✕');
    x.title = 'Dismiss from this list (ledger file is kept)';
    x.addEventListener('click', (e) => {
      e.stopPropagation();
      hideWorkerJobs([job.id]);
      paintWorkersPanel(panel);
    });
    row.appendChild(x);
  }
  row.addEventListener('click', async () => {
    if (workersExpandedId === job.id) {
      workersExpandedId = null;
      paintWorkersPanel(panel);
      return;
    }
    workersExpandedId = job.id;
    if (workersReportCache[job.id] === undefined) {
      try {
        workersReportCache[job.id] = await workerResult(job);
      } catch (e) {
        workersReportCache[job.id] = '';
      }
    }
    paintWorkersPanel(panel);
  });
  wrap.appendChild(row);

  if (workersExpandedId === job.id) {
    const detail = el('div', 'wk-detail');
    const pre = el('pre', 'wk-report');
    const reportText = workersReportCache[job.id];
    pre.textContent = reportText === undefined ? 'Loading…' : (reportText || '(no report)');
    detail.appendChild(pre);

    const actions = el('div', 'wk-actions');
    const openBtn = el('button', 'sb-btn', 'Open in tile');
    openBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      await openWorkerInTile(job);
    });
    actions.appendChild(openBtn);

    if (workerIsActive(job)) {
      const cancelBtn = el('button', 'sb-btn wk-cancel', 'Cancel');
      cancelBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const ok = await cancelWorkerById(job);
        showToast(ok ? 'Worker cancellation requested' : 'Cancel failed', ok);
        paintWorkersPanel(panel);
      });
      actions.appendChild(cancelBtn);
    } else if (job.source !== 'legacy-grok') {
      const retryBtn = el('button', 'sb-btn', 'Retry');
      retryBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        try {
          await workerBroker('retry', { id: job.id });
          showToast('Worker re-hired');
          paintWorkersPanel(panel);
        } catch (err) { showToast(String(err), false); }
      });
      actions.appendChild(retryBtn);
    }
    detail.appendChild(actions);
    wrap.appendChild(detail);
  }
  return wrap;
}

// --- Full Meeting Room ----------------------------------------------------
let meetingRoomSerial = 0;

function createMeetingRoomTab(meetingId) {
  const existing = tabs.find((tab) => tab.kind === 'meeting' && tab.meetingId === (meetingId || null));
  if (existing) {
    switchTab(existing.id);
    return existing;
  }
  const shell = makeTabShell(meetingId ? 'Meeting' : 'Meetings', 'tab-view meeting-view');
  const tab = {
    ...shell,
    kind: 'meeting',
    sessions: [],
    activeSessionId: null,
    userNamed: true,
    meetingId: meetingId || null,
    meetingState: { id: ++meetingRoomSerial, targets: [], meetings: [], jobs: [], selectedJobId: null, generation: 0 },
  };
  tab.dispose = () => {
    if (tab.meetingState.pollTimer) clearInterval(tab.meetingState.pollTimer);
    tab.meetingState.generation++;
  };
  tabs.push(tab);
  renderMeetingRoom(tab);
  switchTab(tab.id);
  return tab;
}

async function renderMeetingRoom(tab) {
  const state = tab.meetingState;
  const gen = ++state.generation;
  if (state.pollTimer) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
  tab.view.textContent = '';
  const loading = el('div', 'mr-loading', 'Calling the meeting to order…');
  tab.view.appendChild(loading);
  try {
    const [targets, meetings] = await Promise.all([
      workerBroker('list_worker_targets', {}),
      workerBroker('list_worker_meetings', {}),
    ]);
    if (gen !== state.generation) return;
    state.targets = Array.isArray(targets) ? targets : [];
    state.meetings = Array.isArray(meetings) ? meetings : [];
    if (tab.meetingId) await paintExistingMeeting(tab, gen);
    else paintMeetingIndex(tab);
  } catch (e) {
    if (gen !== state.generation) return;
    tab.view.textContent = '';
    const fail = el('div', 'mr-empty');
    fail.append(el('div', 'mr-empty-mark', '!'), el('h2', null, 'Worker broker unavailable'), el('p', null, String(e)));
    const retry = el('button', 'mr-primary', 'Retry');
    retry.addEventListener('click', () => renderMeetingRoom(tab));
    fail.appendChild(retry);
    tab.view.appendChild(fail);
  }
}



function mrSelect(options, value) {
  const select = document.createElement('select');
  select.className = 'mr-select';
  for (const option of options) {
    const item = document.createElement('option');
    item.value = option.value;
    item.textContent = option.label;
    if (option.disabled) item.disabled = true;
    if (option.value === value) item.selected = true;
    select.appendChild(item);
  }
  return select;
}

// The meetings index. There is deliberately no composer here: briefs,
// assignments, roles and parallelism are the lead's job, and asking the user to
// type them was asking them to do the lead's homework (user call 2026-07-15).
// Meetings arrive from the lead's own delegate_worker call; this is where the
// work lands, not where it is ordered.
function paintMeetingIndex(tab) {
  const state = tab.meetingState;
  tab.view.textContent = '';
  const shell = el('div', 'mr-shell');
  const hero = el('header', 'mr-hero');
  const heroCopy = el('div');
  heroCopy.append(
    el('div', 'mr-kicker', 'Worker Meeting'),
    el('h1', null, 'Where the work lands.'),
    el('p', null, 'Your lead hires the crew, writes the briefs, and verifies the results. Watch it here — every worker, report, and artifact as it happens.')
  );
  const refresh = el('button', 'mr-ghost', 'Refresh');
  refresh.addEventListener('click', () => renderMeetingRoom(tab));
  hero.append(heroCopy, refresh);
  shell.appendChild(hero);

  if (!state.meetings.length) {
    const empty = el('div', 'mr-empty');
    empty.append(
      el('div', 'mr-empty-mark calm', '⚑'),
      el('h2', null, 'No meetings yet'),
      el('p', null, 'Ask the lead in any session tab to delegate something. It creates the meeting, staffs it from that tab’s crew, and it appears here.')
    );
    shell.appendChild(empty);
    tab.view.appendChild(shell);
    return;
  }

  const list = el('div', 'mr-index');
  for (const meeting of state.meetings) {
    const card = el('button', 'mr-index-card');
    const staff = Array.isArray(meeting.jobIds) ? meeting.jobIds.length : 0;
    const status = String(meeting.status || 'draft');
    card.append(
      el('span', `mr-index-dot mr-status-${status}`, ''),
      el('span', 'mr-index-title', meeting.title || 'Untitled meeting'),
      el('span', `mr-status-badge mr-status-${status}`, status.replaceAll('_', ' ')),
      el('span', 'mr-index-meta', `${staff} staff · ${workerAgo(meeting.updatedAt || meeting.createdAt) || 'just now'}`)
    );
    if (meeting.cwd) card.title = meeting.cwd;
    card.addEventListener('click', () => {
      tab.meetingId = meeting.id;
      tab.label = meeting.title || 'Meeting';
      tab.labelSpan.textContent = tab.label;
      renderMeetingRoom(tab);
    });
    list.appendChild(card);
  }
  shell.appendChild(list);
  tab.view.appendChild(shell);
}

async function paintExistingMeeting(tab, expectedGen) {
  const state = tab.meetingState;
  const [meeting, allJobs] = await Promise.all([
    workerBroker('get_worker_meeting', { id: tab.meetingId }),
    workerBroker('list_worker_jobs', { limit: 250, includeLegacy: false }),
  ]);
  if (expectedGen !== state.generation) return;
  state.meeting = meeting;
  const order = new Map((meeting.jobIds || []).map((id, index) => [id, index]));
  state.jobs = (Array.isArray(allJobs) ? allJobs : [])
    .map(normalizeWorkerJob)
    .filter((job) => job.meetingId === meeting.id)
    .sort((a, b) => (order.get(a.id) ?? 9999) - (order.get(b.id) ?? 9999));
  if (!state.jobs.some((job) => job.id === state.selectedJobId)) state.selectedJobId = state.jobs[0]?.id || null;
  tab.label = meeting.title || 'Meeting'; tab.labelSpan.textContent = tab.label;
  tab.view.textContent = '';

  const shell = el('div', 'mr-shell mr-existing');
  const header = el('header', 'mr-hero mr-meeting-head');
  const copy = el('div');
  copy.append(el('div', 'mr-kicker', `${String(meeting.status || '').replaceAll('_', ' ')} · ${state.jobs.length} staff`),
    el('h1', null, meeting.title || 'Worker meeting'), el('p', null, meeting.brief || meeting.cwd || ''));
  const headActions = el('div', 'mr-head-actions');
  const backBtn = el('button', 'mr-ghost', 'All meetings');
  backBtn.addEventListener('click', () => {
    tab.meetingId = null;
    tab.label = 'Meetings';
    tab.labelSpan.textContent = tab.label;
    renderMeetingRoom(tab);
  });
  const refresh = el('button', 'mr-ghost', 'Refresh');
  refresh.addEventListener('click', () => renderMeetingRoom(tab));
  headActions.append(backBtn, refresh);
  if (meeting.status === 'awaiting_verification') {
    const verify = el('button', 'mr-primary', 'Lead verified');
    verify.addEventListener('click', async () => {
      try {
        await workerBroker('verify_worker_meeting', { id: meeting.id, verifier: config.profiles?.[profile]?.name || profile, notes: 'Verified in TerminalApp Meeting Room' });
        showToast('Meeting verified'); renderMeetingRoom(tab);
      } catch (e) { showToast(String(e), false); }
    });
    headActions.appendChild(verify);
  }
  header.append(copy, headActions);

  const dashboard = el('div', 'mr-dashboard');
  const roster = el('section', 'mr-roster');
  const running = state.jobs.filter(workerIsActive).length;
  const rosterHead = el('div', 'mr-panel-head');
  rosterHead.append(el('span', null, 'Staff roster'), el('span', 'mr-concurrency', `${running}/${meeting.maxParallel || 1} active`));
  roster.appendChild(rosterHead);
  const lead = el('button', 'mr-roster-row mr-lead-row');
  lead.append(el('span', `mr-brand mr-brand-${meeting.orchestrator?.provider || profile}`, 'L'),
    el('span', 'mr-roster-copy', `${meeting.orchestrator?.displayName || 'Lead orchestrator'}\nArchitecture · integration · final verification`),
    el('span', 'mr-status-badge mr-status-lead', 'lead'));
  roster.appendChild(lead);
  for (const job of state.jobs) {
    const row = el('button', 'mr-roster-row' + (state.selectedJobId === job.id ? ' selected' : ''));
    const childMark = job.parentJobId ? '↳ ' : '';
    row.append(el('span', `mr-brand mr-brand-${job.provider}`, String(job.provider || '?').slice(0, 1).toUpperCase()),
      el('span', 'mr-roster-copy', `${childMark}${workerName(job)}\n${job.role || workerRole(job)} · ${job.label}`),
      el('span', `mr-status-badge mr-status-${job.status}`, job.status.replaceAll('_', ' ')));
    if (job.parentJobId) row.classList.add('mr-child-row');
    row.addEventListener('click', () => {
      state.selectedJobId = job.id;
      const inspector = tab.view.querySelector('.mr-inspector');
      for (const item of tab.view.querySelectorAll('.mr-roster-row')) item.classList.toggle('selected', item === row);
      if (inspector) paintMeetingInspector(tab, inspector);
    });
    roster.appendChild(row);
  }
  for (const childId of meeting.childMeetingIds || []) {
    const child = state.meetings.find((entry) => entry.id === childId);
    const row = el('button', 'mr-roster-row mr-child-meeting');
    row.append(el('span', 'mr-brand', 'M'),
      el('span', 'mr-roster-copy', `↳ ${child?.title || childId}\nChild meeting`),
      el('span', `mr-status-badge mr-status-${child?.status || 'active'}`, String(child?.status || 'active').replaceAll('_', ' ')));
    row.addEventListener('click', () => createMeetingRoomTab(childId));
    roster.appendChild(row);
  }

  const inspector = el('section', 'mr-inspector');
  dashboard.append(roster, inspector);
  shell.append(header, dashboard);
  tab.view.appendChild(shell);
  paintMeetingInspector(tab, inspector);

  if (state.pollTimer) clearInterval(state.pollTimer);
  state.pollTimer = setInterval(() => {
    if (!document.body.contains(tab.view)) return;
    const focused = document.activeElement;
    if (focused && tab.view.contains(focused) && focused.matches('input, textarea, select')) return;
    paintExistingMeeting(tab, state.generation).catch(() => {});
  }, 4000);
}

async function paintMeetingInspector(tab, inspector) {
  const state = tab.meetingState;
  const job = state.jobs.find((entry) => entry.id === state.selectedJobId);
  inspector.textContent = '';
  if (!job) {
    inspector.appendChild(el('div', 'mr-empty-small', 'No assignments in this meeting.'));
    return;
  }
  const head = el('div', 'mr-inspector-head');
  const title = el('div');
  title.append(el('div', 'mr-kicker', `${job.provider}${job.model ? ' · ' + job.model : ''}`), el('h2', null, job.label || workerName(job)));
  const actions = el('div', 'mr-head-actions');
  const open = el('button', 'mr-ghost', 'Open in tile');
  open.disabled = !job.sessionId;
  open.addEventListener('click', () => openWorkerInTile(job));
  actions.appendChild(open);
  if (workerIsActive(job)) {
    const cancel = el('button', 'mr-danger', 'Cancel');
    cancel.addEventListener('click', async () => { const ok = await cancelWorkerById(job); showToast(ok ? 'Cancellation requested' : 'Cancel failed', ok); });
    actions.appendChild(cancel);
  } else {
    const retry = el('button', 'mr-ghost', 'Retry');
    retry.addEventListener('click', async () => { try { await workerBroker('retry', { id: job.id }); showToast('Retry queued'); renderMeetingRoom(tab); } catch (e) { showToast(String(e), false); } });
    actions.appendChild(retry);
  }
  head.append(title, actions);
  const facts = el('div', 'mr-facts');
  const factValues = [
    ['Status', job.status.replaceAll('_', ' ')], ['Role', job.role || workerRole(job)], ['Working folder', job.actualCwd || job.cwd || ''],
    ['Permission', job.permissionPolicy || 'provider default'], ['Isolation', job.isolation || 'shared'], ['Session', job.sessionId || 'not captured'],
  ];
  for (const [label, value] of factValues) facts.append(el('span', 'mr-fact-label', label), el('span', 'mr-fact-value', String(value)));
  const task = el('div', 'mr-task');
  task.append(el('div', 'mr-section-title', 'Assignment'), el('pre', null, job.task || ''));

  const diagnostics = el('div', 'mr-diagnostics');
  if (job.error) {
    const error = el('div', 'mr-error-card');
    error.append(el('strong', null, job.error.kind || 'Worker error'),
      el('span', null, job.error.message || 'The provider did not complete the assignment.'),
      el('small', null, job.error.retryable ? 'Safe to retry or reassign before integration.' : 'Review the raw artifacts before retrying.'));
    diagnostics.appendChild(error);
  }
  if (Array.isArray(job.fallbackAttempts) && job.fallbackAttempts.length) {
    const attempts = el('details', 'mr-details');
    attempts.appendChild(el('summary', null, `Provider attempts · ${job.fallbackAttempts.length}`));
    for (const attempt of job.fallbackAttempts) {
      attempts.appendChild(el('div', 'mr-attempt', `${attempt.provider} · ${attempt.reason || (attempt.endedAt ? 'completed' : 'running')}${attempt.meaningfulOutput ? ' · produced output' : ''}`));
    }
    diagnostics.appendChild(attempts);
  }
  if (job.artifacts) {
    const artifacts = el('details', 'mr-details');
    artifacts.appendChild(el('summary', null, 'Ledger artifacts'));
    const artifactGrid = el('div', 'mr-artifact-grid');
    for (const key of ['request', 'prompt', 'stdout', 'stderr', 'report', 'events']) {
      if (job.artifacts[key]) artifactGrid.append(el('span', null, key), el('code', null, job.artifacts[key]));
    }
    artifacts.appendChild(artifactGrid);
    diagnostics.appendChild(artifacts);
  }

  const reportBox = el('div', 'mr-report-box');
  const reportHead = el('div', 'mr-report-head');
  reportHead.appendChild(el('div', 'mr-section-title', 'Worker report'));
  const copy = el('button', 'mr-ghost mr-small-btn', 'Copy report');
  copy.disabled = !job.reportPresent;
  reportHead.appendChild(copy);
  const report = el('pre', 'mr-report', job.reportPresent ? 'Loading report…' : (workerIsActive(job) ? 'Worker is still on the clock.' : 'No normalized report was produced.'));
  copy.addEventListener('click', async () => {
    const ok = await clipboardWriteText(report.textContent || '');
    showToast(ok ? 'Report copied' : 'Copy failed', ok);
  });
  reportBox.append(reportHead, report);

  inspector.append(head, facts, task);
  if (diagnostics.children.length) inspector.appendChild(diagnostics);
  inspector.appendChild(reportBox);

  if (!workerIsActive(job) && job.source !== 'legacy-grok') {
    const followup = el('div', 'mr-followup');
    followup.appendChild(el('div', 'mr-section-title', 'Lead follow-up'));
    const followTask = document.createElement('textarea');
    followTask.className = 'mr-textarea';
    followTask.rows = 3;
    followTask.placeholder = job.session?.resumable
      ? 'Ask this worker to address review notes in its existing session.'
      : 'Describe a revised assignment, then reassign it to another provider.';
    const followActions = el('div', 'mr-follow-actions');
    if (job.session?.resumable) {
      const resume = el('button', 'mr-primary', 'Resume worker');
      resume.addEventListener('click', async () => {
        if (!followTask.value.trim()) { followTask.focus(); return; }
        resume.disabled = true;
        try {
          await workerBroker('resume_worker', { id: job.id, task: followTask.value.trim() });
          showToast('Follow-up queued'); renderMeetingRoom(tab);
        } catch (e) { resume.disabled = false; showToast(String(e), false); }
      });
      followActions.appendChild(resume);
    }
    const targetOptions = state.targets.filter((target) => target.available && target.id !== job.provider)
      .map((target) => ({ value: target.id, label: `Reassign to ${target.displayName}` }));
    if (targetOptions.length) {
      const target = mrSelect(targetOptions, targetOptions[0].value);
      const reassign = el('button', 'mr-ghost', 'Reassign');
      reassign.addEventListener('click', async () => {
        reassign.disabled = true;
        try {
          await workerBroker('reassign', { id: job.id, provider: target.value, task: followTask.value.trim() || null });
          showToast(followTask.value.trim() ? 'Revised assignment queued' : 'Worker reassigned');
          renderMeetingRoom(tab);
        } catch (e) { reassign.disabled = false; showToast(String(e), false); }
      });
      followActions.append(target, reassign);
    }
    followup.append(followTask, followActions);
    inspector.appendChild(followup);
  }

  if (job.reportPresent) {
    try {
      const result = await workerResult(job);
      if (state.selectedJobId === job.id) report.textContent = result || '(empty report)';
    } catch (e) { report.textContent = String(e); }
  }
}

// --- Usage tracker (Claude + Codex + Grok — lives in the sidebar) ---
// Flyout panel shows all three wired providers, Claude → Codex → Grok:
//  - Claude: rate-limit windows via Rust `fetch_usage`
//    (~/.claude/.credentials.json → api.anthropic.com/api/oauth/usage).
//  - Codex: primary/secondary windows via `fetch_codex_usage`
//    (~/.codex/auth.json → chatgpt.com/backend-api/wham/usage).
//  - Grok: weekly limit via `fetch_grok_usage`
//    (cli-chat-proxy.grok.com/v1/billing?format=credits; log/legacy fallbacks).
// Rust also auto-refreshes each provider's OAuth token (writes new tokens back
// to the same CLI auth file) so meters keep moving when no harness is open.
// (The rail's at-a-glance micro-bar stack was removed 2026-07-11.)
let usageEnabled = false;
let usageLastFetch = 0;
let usageState = null; // Claude: { rows, plan, error, fetchedAt }
let codexState = null; // Codex:  { rows, plan, error, fetchedAt }
let grokState = null;  // Grok:   { rows, plan, error, fetchedAt }
let usageAnimPlayed = false; // 0→pct fill sweep plays on the FIRST panel render only

function setupUsage() {
  const cfg = config.usageBar || {};
  if (cfg.enabled === false) return;
  usageEnabled = true;
  refreshUsage(true);
  const secs = Math.max(30, Number(cfg.refreshSeconds) || 120);
  setInterval(() => refreshUsage(false), secs * 1000);
  // "resets in 40m" is computed at render time — re-render every 30s while the
  // sidebar is actually on screen so an open panel's countdowns stay honest.
  // No fetch, just text.
  setInterval(() => {
    if (usageEnabled && sidebarVisible && (usageState || codexState || grokState) && sbActivePanel === 'panel-usage') renderUsage();
  }, 30000);
}

function usageOnSidebarShow() {
  if (!usageEnabled) return;
  if (sbActivePanel === 'panel-usage') renderUsage();
  if (Date.now() - usageLastFetch > 60000) refreshUsage(false);
}

// Normalize the /api/oauth/usage response to display rows. The `limits` array
// is authoritative (kind: session | weekly_all | weekly_scoped w/ model scope);
// five_hour/seven_day kept as a fallback for older response shapes.
function mapUsage(body) {
  const rows = [];
  const seen = new Set();
  const push = (label, short, pct, resetsAt, severity, primary) => {
    if (typeof pct !== 'number' || seen.has(label)) return;
    seen.add(label);
    const t = resetsAt ? Date.parse(resetsAt) : NaN;
    rows.push({ label, short, pct, resetsAt: isFinite(t) ? t : null, severity: severity || 'normal', primary });
  };
  for (const l of Array.isArray(body.limits) ? body.limits : []) {
    if (l.kind === 'session' || l.group === 'session') {
      push('5h session', '5h', l.percent, l.resets_at, l.severity, true);
    } else if (l.kind === 'weekly_all') {
      push('Weekly (all)', 'Wk', l.percent, l.resets_at, l.severity, true);
    } else if (l.kind === 'weekly_scoped') {
      const m = l.scope && l.scope.model && l.scope.model.display_name;
      push('Weekly ' + (m || 'model'), null, l.percent, l.resets_at, l.severity, false);
    } else {
      push(String(l.kind || l.group || 'limit'), null, l.percent, l.resets_at, l.severity, false);
    }
  }
  if (!rows.length) {
    if (body.five_hour) push('5h session', '5h', body.five_hour.utilization, body.five_hour.resets_at, null, true);
    if (body.seven_day) push('Weekly (all)', 'Wk', body.seven_day.utilization, body.seven_day.resets_at, null, true);
  }
  const extra = body.extra_usage;
  if (extra && extra.is_enabled) push('Extra usage', null, extra.utilization, null, null, false);
  return rows;
}

function usageSevClass(row) {
  if (row.severity && row.severity !== 'normal') {
    return /crit|exceed|reject|max/i.test(row.severity) ? 'crit' : 'warn';
  }
  if (row.pct >= 90) return 'crit';
  if (row.pct >= 70) return 'warn';
  return '';
}

function fmtEta(ts) {
  const d = ts - Date.now();
  if (!isFinite(d)) return '';
  if (d <= 0) return 'now';
  const m = Math.round(d / 60000);
  if (m < 60) return 'in ' + m + 'm';
  const h = Math.floor(m / 60);
  if (h < 48) return 'in ' + h + 'h ' + (m % 60) + 'm';
  return 'in ' + Math.round(h / 24) + 'd';
}

// One limit as DOM (labels come from the API — always textContent, never HTML).
function usageRowEl(row) {
  const wrap = el('div', 'u-row');
  const top = el('div', 'u-row-top');
  top.append(el('span', 'u-name', row.label), el('span', 'u-pct', Math.round(row.pct) + '%'));
  wrap.appendChild(top);
  const track = el('span', 'u-track');
  const fill = el('span', 'u-fill' + (usageSevClass(row) ? ' ' + usageSevClass(row) : ''));
  const width = Math.max(0, Math.min(100, row.pct)) + '%';
  if (usageAnimPlayed) {
    // Re-renders (re-open, countdown tick, refresh) paint the bar directly —
    // replaying the 0→pct sweep on every open reads as jarring (user call
    // 2026-07-09: the animation should play once).
    fill.style.width = width;
  } else {
    // Two-step width so the bar animates from 0 on its first-ever paint.
    fill.style.width = '0%';
    requestAnimationFrame(() => { fill.style.width = width; });
  }
  track.appendChild(fill);
  wrap.appendChild(track);
  const sub = [];
  if (row.detail) sub.push(row.detail);
  if (row.resetsAt) sub.push('resets ' + fmtEta(row.resetsAt));
  if (sub.length) wrap.appendChild(el('div', 'u-reset', sub.join(' · ')));
  return wrap;
}

// Codex wham/usage → same row shape. primary_window / secondary_window carry
// used_percent + reset_at (unix sec) + limit_window_seconds; credits optional.
function mapCodexUsage(body) {
  const rows = [];
  const rl = (body && body.rate_limit) || {};
  const winLabel = (secs, fallback) => {
    const s = Number(secs) || 0;
    if (s >= 4 * 3600 && s <= 6 * 3600) return '5h session';
    if (s >= 6 * 86400 && s <= 8 * 86400) return 'Weekly';
    if (s >= 28 * 86400 && s <= 32 * 86400) return 'Monthly';
    if (s >= 3600) return Math.round(s / 3600) + 'h limit';
    if (s >= 60) return Math.round(s / 60) + 'm limit';
    return fallback;
  };
  const pushWin = (win, fallbackLabel, primary) => {
    if (!win || typeof win.used_percent !== 'number') return;
    const pct = win.used_percent;
    let resetsAt = null;
    if (typeof win.reset_at === 'number') resetsAt = win.reset_at * 1000;
    else if (typeof win.reset_after_seconds === 'number') resetsAt = Date.now() + win.reset_after_seconds * 1000;
    const label = winLabel(win.limit_window_seconds, fallbackLabel);
    let severity = 'normal';
    if (pct >= 90 || win.limit_reached) severity = 'critical';
    else if (pct >= 70) severity = 'warning';
    rows.push({ label, short: primary ? 'Pri' : 'Sec', pct, resetsAt, severity, primary });
  };
  pushWin(rl.primary_window, 'Primary limit', true);
  pushWin(rl.secondary_window, 'Secondary limit', false);
  // Optional credit balance when the plan actually has credits remaining.
  const credits = body && body.credits;
  if (credits && credits.has_credits && !credits.unlimited) {
    const bal = Number(credits.balance);
    if (isFinite(bal) && bal > 0) {
      rows.push({
        label: 'Credits',
        short: 'Cr',
        pct: 0,
        resetsAt: null,
        severity: 'normal',
        primary: false,
        detail: bal.toLocaleString() + ' remaining',
      });
    }
  }
  return rows;
}

// Normalize the Grok billing config to the same row shape mapUsage produces.
// Two shapes exist:
//  - unified billing (REST ?format=credits, or the CLI log):
//    currentPeriod{type: USAGE_PERIOD_TYPE_WEEKLY, end} + optional creditUsagePercent
//  - legacy REST shape: used/monthlyLimit credit counts + billingPeriodEnd.
//
// Gotcha (2026-07-14): after a weekly SuperGrok period rolls over with 0%
// used, the credits API *omits* creditUsagePercent entirely (not 0). Older
// code required a number and rendered SuperGrok with no bar — treat missing
// percent as 0 when the unified period shape is present.
function mapGrokUsage(body, meta) {
  const cfg = body && body.config;
  if (!cfg) return [];
  const unified = !!(cfg.currentPeriod || cfg.isUnifiedBillingUser);
  if (unified || typeof cfg.creditUsagePercent === 'number') {
    const period = cfg.currentPeriod || {};
    const label = /WEEKLY/i.test(period.type || '') ? 'Weekly limit'
      : /MONTHLY/i.test(period.type || '') ? 'Monthly limit' : 'Usage limit';
    const end = period.end || cfg.billingPeriodEnd;
    const t = end ? Date.parse(end) : NaN;
    const pct = typeof cfg.creditUsagePercent === 'number' ? cfg.creditUsagePercent : 0;
    const row = {
      label,
      short: 'Wk',
      pct,
      resetsAt: isFinite(t) ? t : null,
      severity: 'normal',
      primary: true,
    };
    // Log fallback only updates when the CLI happens to re-fetch — flag it
    // once the line is more than ~10 min old so a frozen % is obvious.
    const dataTs = meta && meta.dataTs ? Date.parse(meta.dataTs) : NaN;
    if (isFinite(dataTs) && Date.now() - dataTs > 10 * 60 * 1000) {
      row.detail = 'as of ' + new Date(dataTs).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    }
    return [row];
  }
  const limit = Number(cfg.monthlyLimit && cfg.monthlyLimit.val);
  const used = Number(cfg.used && cfg.used.val) || 0;
  if (!isFinite(limit) || limit <= 0) return [];
  const t = cfg.billingPeriodEnd ? Date.parse(cfg.billingPeriodEnd) : NaN;
  return [{
    label: 'Monthly credits',
    short: 'Cr',
    pct: (used / limit) * 100,
    resetsAt: isFinite(t) ? t : null,
    severity: 'normal',
    primary: true,
    detail: used.toLocaleString() + ' / ' + limit.toLocaleString(),
  }];
}

// Small Codex-only reminder for banked rate-limit resets (usable later
// without waiting for the weekly/5h window). Tracked via WHAM even when
// Codex itself is closed.
function codexBankedNote(banked) {
  if (!banked || typeof banked.available !== 'number') return null;
  const n = Math.max(0, Math.floor(banked.available));
  let text = n === 0 ? 'No banked limit resets'
    : n === 1 ? '1 banked limit reset'
    : n + ' banked limit resets';
  const exp = typeof banked.nextExpiresAt === 'number' ? banked.nextExpiresAt : null;
  if (n > 0 && exp && isFinite(exp)) {
    const eta = fmtEta(exp);
    if (eta) text += ' · next expires ' + eta;
  }
  const note = el('div', 'u-banked' + (n > 0 ? ' has' : ''));
  note.appendChild(el('span', 'u-banked-label', 'Resets'));
  note.appendChild(el('span', 'u-banked-val', text));
  note.title = n > 0
    ? 'Banked Codex rate-limit resets — spend later from Codex Settings. Tracked without opening Codex.'
    : 'No banked Codex rate-limit resets right now. Tracked live without opening Codex.';
  return note;
}

// One provider block in the usage panel: dot + name + plan chip, then its
// limit rows (or its fetch/auth error, inline).
function usageSection(panel, name, harnessKey, state) {
  const head = el('div', 'sb-group-head u-sec');
  const dot = el('span', 'dot');
  dot.style.background = HARNESS_COLORS[harnessKey] || '#8a93a3';
  head.append(dot, el('span', null, name));
  if (state && state.plan) {
    head.appendChild(el('span', 'u-plan', state.plan.charAt(0).toUpperCase() + state.plan.slice(1)));
  }
  panel.appendChild(head);
  if (!state) {
    panel.appendChild(el('div', 'sb-note', 'Fetching usage…'));
    return;
  }
  if (state.error) panel.appendChild(el('div', 'u-pop-err', state.error));
  for (const r of state.rows) panel.appendChild(usageRowEl(r));
  if (harnessKey === 'codex' && state.banked) {
    const note = codexBankedNote(state.banked);
    if (note) panel.appendChild(note);
  }
}

// The usage panel shows every provider with a wired usage API: Claude →
// Codex → Grok (Codex added 2026-07-13; still never follows the focused tile).
function renderUsage(panelArg) {
  const panel = panelArg || document.getElementById('panel-usage');
  if (!panel) return;
  sbPanelHeader(panel, 'Usage');

  if (!usageEnabled) {
    panel.appendChild(el('div', 'sb-note', 'Usage tracking is disabled (usageBar.enabled = false).'));
    return;
  }
  if (!usageState && !codexState && !grokState) {
    panel.appendChild(el('div', 'sb-note', 'Fetching usage…'));
    refreshUsage(false);
    return;
  }
  // Dim the whole panel only when ALL providers are stale; a single
  // provider's error is reported inline in its own section.
  const allStale =
    !!(usageState && usageState.error) &&
    !!(codexState && codexState.error) &&
    !!(grokState && grokState.error);
  panel.classList.toggle('stale', allStale);

  usageSection(panel, 'Claude', 'claude', usageState);
  usageSection(panel, 'Codex', 'codex', codexState);
  usageSection(panel, 'Grok', 'grok', grokState);
  if (
    (usageState && usageState.rows.length) ||
    (codexState && codexState.rows.length) ||
    (grokState && grokState.rows.length)
  ) usageAnimPlayed = true;

  const foot = el('div', 'u-foot');
  const fetchedAt = Math.max(
    (usageState && usageState.fetchedAt) || 0,
    (codexState && codexState.fetchedAt) || 0,
    (grokState && grokState.fetchedAt) || 0
  );
  const left = el('span', null, fetchedAt
    ? 'updated ' + new Date(fetchedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : '');
  const refreshBtn = el('button', 'sb-btn', 'Refresh');
  refreshBtn.addEventListener('click', () => {
    // 3s guard so a double-click can't hammer the APIs.
    if (Date.now() - usageLastFetch < 3000) return;
    refreshUsage(true).then(() => {
      showToast('Usage refreshed');
      if (sbActivePanel === 'panel-usage') renderUsage();
    });
  });
  foot.append(left, refreshBtn);
  panel.appendChild(foot);
}

async function refreshUsage(force) {
  if (!usageEnabled) return;
  const now = Date.now();
  if (!force && now - usageLastFetch < 15000) return; // throttle bursts
  usageLastFetch = now;

  // "in ~24m" from a retry-in-seconds hint (429 Retry-After via Rust).
  const fmtRetryIn = (secs) => {
    if (typeof secs !== 'number' || !isFinite(secs) || secs <= 0) return '';
    const m = Math.round(secs / 60);
    if (m < 2) return 'in ~1m';
    if (m < 60) return 'in ~' + m + 'm';
    return 'in ~' + Math.floor(m / 60) + 'h ' + (m % 60) + 'm';
  };
  // Rust served the shared disk cache through a lockout/outage
  // (meta.staleReason) — keep the bars, but say how old they are and when the
  // next live attempt happens. fetchedAt stays the attempt time; the age of
  // the DATA lives in this note.
  const staleNote = (meta) => {
    const when = typeof meta.cachedAtMs === 'number'
      ? ' — showing ' + new Date(meta.cachedAtMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) + ' data'
      : '';
    if (meta.staleReason === 'rate_limited') {
      const retry = fmtRetryIn(meta.retryInSeconds);
      return 'rate limited' + when + (retry ? ', retries ' + retry : '');
    }
    if (meta.staleReason === 'offline') return 'offline' + when;
    return null;
  };

  // Shared shape for every provider: invoke the fetch command, normalize to
  // { rows, plan, error, fetchedAt }; on a transient failure keep the last-
  // known rows (error reported inline) rather than blanking the readout.
  const pull = async (cmd, map, staleMsg, prev) => {
    let next;
    try {
      const res = await invoke(cmd, { force: !!force });
      const meta = (res && res.meta) || {};
      if (res && res.status === 200 && res.body && typeof res.body === 'object') {
        next = {
          rows: map(res.body, meta),
          plan: typeof meta.plan === 'string' ? meta.plan : '',
          banked: meta.bankedResets || null,
          error: staleNote(meta),
          fetchedAt: now,
        };
      } else if (res && (res.status === 401 || res.status === 403)) {
        next = { rows: [], plan: '', banked: null, error: staleMsg, fetchedAt: now };
      } else if (res && res.status === 429) {
        const retry = fmtRetryIn(meta.retryInSeconds);
        next = {
          rows: [], plan: '', banked: null,
          error: retry ? 'rate limited — retrying ' + retry : 'rate limited — auto-retries on the next cycle',
          fetchedAt: now,
        };
      } else {
        const why = res && res.error ? 'offline (' + res.error + ')' : 'HTTP ' + (res && res.status);
        next = { rows: [], plan: '', banked: null, error: why, fetchedAt: now };
      }
    } catch (err) {
      next = { rows: [], plan: '', banked: null, error: String(err), fetchedAt: now };
    }
    // Only backfill from the previous in-memory state when this cycle produced
    // no rows at all — disk-cached rows (stale note set) are already newest.
    if (next.error && !next.rows.length && prev && prev.rows.length) {
      next.rows = prev.rows;
      next.plan = prev.plan;
      if (prev.banked) next.banked = prev.banked;
    }
    return next;
  };

  const [claudeNext, codexNext, grokNext] = await Promise.all([
    pull('fetch_usage', mapUsage, 'sign-in stale — use claude once to re-login', usageState),
    pull('fetch_codex_usage', mapCodexUsage, 'sign-in stale — run codex once to re-login', codexState),
    pull('fetch_grok_usage', mapGrokUsage, 'sign-in stale — run grok once to re-login', grokState),
  ]);
  usageState = claudeNext;
  codexState = codexNext;
  grokState = grokNext;
  if (sbActivePanel === 'panel-usage') renderUsage();
}

// Test hooks (verify-usage.py): force-show the usage panel regardless of
// profile/creds, and read state.
window.__usage = {
  force() {
    usageEnabled = true;
    showSidebar();
    openSbPanel('panel-usage');
    return refreshUsage(true);
  },
  refresh: () => refreshUsage(true),
  state: () => usageState,
  codex: () => codexState,
  grok: () => grokState,
};

// Test hooks for the launcher/session model (CDP verify scripts).
window.__newSession = (profileKey, cwd) => createSessionTab([{ profile: profileKey, cwd: cwd || null }]);
window.__split = (prefer) => splitActivePane(prefer); // no arg = smart auto-tile
window.__addTile = (profileKey) => addTileToActiveTab(profileKey, 'h');
window.__launcher = () => createLauncherTab();
window.__workspaces = () => wsList();
window.__tabsInfo = () => tabs.map((t) => ({
  id: t.id, kind: t.kind, label: t.label,
  treeSig: t.tree ? treeSig(t.tree) : '',
  tree: t.tree ? treeTemplate(t.tree, (pty) => t.sessions.findIndex((s) => s.ptyId === pty)) : null,
  panes: t.sessions.map((s) => s.ptyId),
  profiles: t.sessions.map((s) => s.profile),
}));

// Window resize refit — every pane in the active tab.
window.addEventListener('resize', () => {
  fitTab(getActiveTab());
  refreshMaxBtn();
});

// --- Middle-click autoscroll ---
// Browser-style autoscroll: middle-click inside a terminal pane drops a scroll
// origin marker; moving the pointer up/down from that origin scrolls the buffer
// at a speed proportional to the distance (further = faster, direction follows
// the pointer — the mouse distance IS the speed control). Exit with any click, a
// keypress, the wheel, or losing focus. Also supports the press-hold-release
// gesture (hold middle, drag, release to stop).
let autoScrollActive = false;
let autoScrollExitAt = 0; // ms timestamp of last exit — lets the right-click
                          // handler suppress the paste that would otherwise fire
                          // when you exit autoscroll with the right button.

// --- File drag & drop → paste path(s) (added 2026-07-07) ---
// Tauri's native drag-drop handler (dragDropEnabled, on by default) swallows OS
// file drops before the page/xterm ever sees them and emits tauri://drag-* events
// instead — so without this listener, dropping a file (Explorer, Fableshot's
// floating capture card, …) did nothing. Mirror what a real terminal does: paste
// the quoted path(s) into the active PTY, same as the clipboard file-paste path.
function dropPathsIntoTerm(paths) {
  const term = getActiveTerm();
  if (!term || !Array.isArray(paths) || !paths.length) return false;
  term.paste(paths.map(quotePath).join(' '));
  showToast(paths.length === 1 ? 'Dropped file path' : `Dropped ${paths.length} file paths`);
  term.focus();
  return true;
}

(function setupFileDrop() {
  const overlay = document.getElementById('drop-overlay');
  const show = (v) => { if (overlay) overlay.classList.toggle('show', v); };
  try {
    listen('tauri://drag-enter', () => show(true));
    listen('tauri://drag-leave', () => show(false));
    listen('tauri://drag-drop', (e) => {
      show(false);
      const paths = (e && e.payload && e.payload.paths) || [];
      dropPathsIntoTerm(paths);
    });
  } catch (err) {
    console.error('drag-drop wiring failed', err);
  }
})();

// Test hooks (CDP verify): exercise the drop path without a real OLE drag,
// and read the active terminal's buffer (canvas renderer leaves no DOM text).
window.__dropTest = (paths) => dropPathsIntoTerm(paths);
window.__termBuffer = () => {
  const term = getActiveTerm();
  if (!term) return '';
  const b = term.buffer.active;
  const lines = [];
  for (let i = 0; i < b.length; i++) {
    const line = b.getLine(i);
    if (line) lines.push(line.translateToString(true));
  }
  return lines.join('\n');
};

// Documentation/verification hook: write deterministic, non-sensitive text to
// the visible terminals without touching a PTY. Used only by screenshot tests.
window.__writeDemo = (blocks = []) => {
  const tab = getActiveTab();
  if (!tab || tab.kind !== 'sessions') return false;
  tab.sessions.forEach((session, index) => {
    const text = Array.isArray(blocks) ? blocks[index] : '';
    if (text) session.term.write(String(text));
  });
  return true;
};

// --- Mouse-wheel scrolling ---
// With the DOM renderer, .xterm-rows give .xterm-screen real height so the screen
// covers the .xterm-viewport — and the viewport is the screen's SIBLING, not an
// ancestor of the rows the wheel lands on. The browser only auto-scrolls a
// scrollable ANCESTOR of the event target, so a physical wheel over the text
// scrolls nothing. (With WebGL the screen was a 0-height absolute <canvas>, so the
// wheel fell through to the viewport — which is why this wasn't needed before.
// The canvas renderer — now the default — puts real-height <canvas> layers in the
// screen like DOM does with rows, so the bridge applies to it too; verify-wheel PASS.)
// Forward the wheel delta to the viewport's scrollTop ourselves; xterm's own
// 'scroll' listener then syncs the buffer — the same pixel-smooth path a native
// wheel would take. Skipped for alt-screen / mouse-mode TUIs so xterm can forward
// the wheel to the app (e.g. Claude Code fullscreen). (Fixed 2026-06-30.)
// Capture phase + stopPropagation so WE are the sole scroller for the normal
// buffer — otherwise xterm's own wheel handler (on a descendant element) also
// fires during bubble and the buffer scrolls 2× per notch. Alt-screen / mouse-
// mode events early-return WITHOUT stopping propagation, so xterm still forwards
// them to the app. With split panes, the pane under the POINTER is the one that
// scrolls (not the focused pane) — same as a browser.
window.addEventListener('wheel', (e) => {
  if (autoScrollActive || (Date.now() - autoScrollExitAt) < 100) return; // autoscroll owns the wheel
  const paneEl = e.target && e.target.closest && e.target.closest('.terminal-pane');
  if (!paneEl) return;                                        // not over a terminal pane
  const session = sessionFromElement(paneEl);
  if (!session) return;
  const term = session.term;
  if (term.buffer.active.type !== 'normal') return;           // alt-screen: let xterm forward it
  const vp = paneEl.querySelector('.xterm-viewport');
  if (!vp) return;
  let px = e.deltaY;
  if (e.deltaMode === 1) {                                    // delta in lines → px
    let cell = 16;
    try { cell = term._core._renderService.dimensions.css.cell.height || 16; } catch (_) {}
    px = e.deltaY * cell;
  } else if (e.deltaMode === 2) {                             // delta in pages → px
    px = e.deltaY * vp.clientHeight;
  }
  vp.scrollTop += px;
  e.preventDefault();
  e.stopPropagation();
}, { capture: true, passive: false });

(function setupAutoScroll() {
  const origin = { x: 0, y: 0 };
  const pointer = { x: 0, y: 0 };
  let startTerm = null;
  let startTime = 0;
  let moved = false;
  let rafId = 0;
  let lastTs = 0;
  let accum = 0;        // fractional-line carry so slow speeds still scroll
  let indicator = null;
  let startPtyId = null;         // session's PTY id at gesture start (for pty_write)
  let startCol = 1, startRow = 1; // origin cell for the SGR wheel report (app mode)

  const DEAD_ZONE = 12; // px around the origin with no scrolling — lets a quick
                        // click toggle off without a jump.

  // A full-screen TUI (codex / grok / Claude fullscreen) runs in the ALT
  // screen buffer with mouse tracking ON: there is no terminal scrollback for
  // scrollLines() to move, and the app scrolls its OWN view from forwarded wheel
  // events. Detect that so the autoscroll drives the app instead of no-op'ing.
  function isAppScroll(term) {
    try {
      return term.buffer.active.type === 'alternate'
          && term.modes && term.modes.mouseTrackingMode
          && term.modes.mouseTrackingMode !== 'none';
    } catch (e) { return false; }
  }

  // Drive an alt-screen TUI's own scroll by writing mouse-wheel SGR reports to the
  // PTY — ESC[<64;col;rowM = up, ESC[<65;col;rowM = down. These are the exact bytes
  // xterm itself emits for a real wheel over a mouse-mode app,
  // so we replicate them rather than dispatch synthetic wheels (which would trip the
  // gesture's own stop-on-wheel listener). One report ≈ one wheel notch.
  function wheelToApp(lines) {
    if (startPtyId == null || lines === 0) return;
    const seq = '\x1b[<' + (lines < 0 ? 64 : 65) + ';' + startCol + ';' + startRow + 'M';
    let data = '';
    for (let i = 0, n = Math.min(Math.abs(lines), 8); i < n; i++) data += seq;
    invoke('pty_write', { tabId: startPtyId, data }).catch(() => {});
  }

  // Lines/second as a function of vertical deflection from the origin. Gentle
  // near the origin, accelerating with distance so you can both nudge and fling.
  function speedLps(dy) {
    const ad = Math.abs(dy) - DEAD_ZONE;
    if (ad <= 0) return 0;
    const norm = ad / 110;
    return Math.sign(dy) * (norm * norm * 70 + norm * 9);
  }

  function makeIndicator() {
    const el = document.createElement('div');
    el.id = 'autoscroll-marker';
    el.innerHTML =
      '<span class="as-arrow up">▲</span>' +
      '<span class="as-dot"></span>' +
      '<span class="as-arrow down">▼</span>';
    document.body.appendChild(el);
    return el;
  }

  function setDir(dy) {
    const b = document.body.classList;
    b.remove('as-up', 'as-down', 'as-idle');
    if (dy < -DEAD_ZONE) b.add('as-up');
    else if (dy > DEAD_ZONE) b.add('as-down');
    else b.add('as-idle');
    if (indicator) {
      indicator.querySelector('.up').classList.toggle('on', dy < -DEAD_ZONE);
      indicator.querySelector('.down').classList.toggle('on', dy > DEAD_ZONE);
    }
  }

  function tick(ts) {
    if (!autoScrollActive) return;
    if (!lastTs) lastTs = ts;
    const dt = Math.min(0.05, (ts - lastTs) / 1000); // clamp big gaps
    lastTs = ts;
    const dy = pointer.y - origin.y;
    accum += speedLps(dy) * dt;
    const whole = accum > 0 ? Math.floor(accum) : Math.ceil(accum);
    if (whole !== 0 && startTerm) {
      // +down / -up (dy>0, pointer below origin → down). On the normal buffer scroll
      // the scrollback; on an alt-screen TUI drive the app's own scroll via wheel.
      if (isAppScroll(startTerm)) wheelToApp(whole);
      else { try { startTerm.scrollLines(whole); } catch (e) {} }
      accum -= whole;
    }
    rafId = requestAnimationFrame(tick);
  }

  function start(e, session) {
    autoScrollActive = true;
    startTerm = session.term;
    startTime = e.timeStamp;
    moved = false;
    accum = 0;
    lastTs = 0;
    origin.x = pointer.x = e.clientX;
    origin.y = pointer.y = e.clientY;
    // Capture the session's PTY + the cell under the origin, for SGR wheel
    // reports if this turns out to be an alt-screen TUI (see wheelToApp).
    // Falls back to (1,1).
    startPtyId = session.ptyId;
    startCol = 1; startRow = 1;
    try {
      const screenEl = session.cell.querySelector('.xterm-screen');
      const cell = session.term._core._renderService.dimensions.css.cell;
      if (screenEl && cell && cell.width && cell.height) {
        const r = screenEl.getBoundingClientRect();
        startCol = Math.max(1, Math.min(session.term.cols, Math.floor((origin.x - r.left) / cell.width) + 1));
        startRow = Math.max(1, Math.min(session.term.rows, Math.floor((origin.y - r.top) / cell.height) + 1));
      }
    } catch (e) {}
    indicator = makeIndicator();
    indicator.style.left = origin.x + 'px';
    indicator.style.top = origin.y + 'px';
    setDir(0);
    window.addEventListener('mousemove', onMove, true);
    window.addEventListener('mouseup', onUp, true);
    window.addEventListener('wheel', stop, { capture: true, passive: true });
    window.addEventListener('keydown', stop, true);
    window.addEventListener('blur', stop, true);
    rafId = requestAnimationFrame(tick);
  }

  function stop() {
    if (!autoScrollActive) return;
    autoScrollActive = false;
    autoScrollExitAt = Date.now();
    cancelAnimationFrame(rafId);
    window.removeEventListener('mousemove', onMove, true);
    window.removeEventListener('mouseup', onUp, true);
    window.removeEventListener('wheel', stop, { capture: true });
    window.removeEventListener('keydown', stop, true);
    window.removeEventListener('blur', stop, true);
    document.body.classList.remove('as-up', 'as-down', 'as-idle');
    if (indicator) { indicator.remove(); indicator = null; }
    const t = startTerm;
    startTerm = null;
    try { if (t) t.focus(); } catch (e) {}
  }

  function onMove(e) {
    pointer.x = e.clientX;
    pointer.y = e.clientY;
    const dy = pointer.y - origin.y;
    if (Math.abs(dy) > DEAD_ZONE) moved = true;
    setDir(dy);
  }

  function onUp(e) {
    // Press-hold-release: if the middle button was held a beat or the pointer
    // left the dead zone, releasing it exits. A quick click-release in place
    // latches autoscroll on (toggle mode) — exit with another click.
    if (e.button !== 1) return;
    if (e.timeStamp - startTime > 350 || moved) {
      e.preventDefault();
      e.stopPropagation();
      stop();
    }
  }

  // One always-on capture listener. Starts on a middle-click inside a pane, and
  // swallows + exits on ANY click while active. Capture phase + stopPropagation
  // keep the click away from xterm so it can't start a selection or be forwarded
  // to a mouse-mode TUI (claude/codex/grok).
  window.addEventListener('mousedown', (e) => {
    if (autoScrollActive) {
      e.preventDefault();
      e.stopPropagation();
      stop();
      return;
    }
    if (e.button === 1 && e.target && e.target.closest && e.target.closest('.terminal-pane')) {
      const session = sessionFromElement(e.target);
      if (!session) return;
      e.preventDefault();
      e.stopPropagation();
      focusSession(session, { skipTermFocus: true });
      start(e, session);
      return;
    }
    // Right-button is OURS (copy-if-selection / else-paste, in the pane's
    // `contextmenu` handler) — it must never also reach xterm. When the running
    // TUI has mouse reporting ON (Claude Code's fullscreen mode, codex, grok),
    // xterm's "always on" mousedown forwards the right-button press to the app as
    // a mouse event; Claude Code maps that to its OWN paste, so the clipboard got
    // inserted TWICE (our contextmenu paste + Claude's mouse-driven paste).
    // Swallow it here in capture phase — stopPropagation ONLY (no preventDefault),
    // so the browser still emits `contextmenu`, which drives the single intended
    // paste. (Before fullscreen mode Claude had no mouse reporting, so xterm
    // never forwarded the button and only our paste ran — hence "started after I
    // enabled fullscreen".)
    if (e.button === 2 && e.target && e.target.closest && e.target.closest('.terminal-pane')) {
      e.stopPropagation();
      return;
    }
    // Left-click inside a pane: track which pane owns the keyboard (xterm does
    // its own focus() on the click; we only keep the bookkeeping in step), and
    // arm the long-press tile drag (movement/release before 350ms cancels it,
    // so clicks and selections are untouched).
    if (e.button === 0) {
      const session = sessionFromElement(e.target);
      if (session) {
        focusSession(session, { skipTermFocus: true });
        if (!(e.target.closest && e.target.closest('.pane-x, .pane-grip'))) {
          tileDrag.arm(session, e.clientX, e.clientY);
        }
      }
    }
  }, true);
})();

init();
