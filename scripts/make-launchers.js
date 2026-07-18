const fs = require('fs');
const path = require('path');
const { rcedit } = require('rcedit');

const projectRoot = path.join(__dirname, '..');
const packageJson = require(path.join(projectRoot, 'package.json'));
const srcExe = path.join(projectRoot, 'src-tauri', 'target', 'release', 'TerminalApp.exe');
const workerExe = path.join(projectRoot, 'src-tauri', 'target', 'release', 'terminalapp-worker.exe');
const iconsDir = path.join(projectRoot, 'src-tauri', 'icons');
const distDir = path.join(projectRoot, 'dist');

async function main() {
  if (!fs.existsSync(srcExe) || !fs.existsSync(workerExe)) {
    console.error(`[make-launchers] Required build output missing: ${!fs.existsSync(srcExe) ? srcExe : workerExe}`);
    console.error('Run `npm run build` first.');
    process.exit(1);
  }

  fs.mkdirSync(distDir, { recursive: true });

  // Clean up shunted-aside copies from previous runs (see EBUSY handling below).
  for (const f of fs.readdirSync(distDir)) {
    if (/\.exe\.old-\d+$/i.test(f)) {
      try { fs.unlinkSync(path.join(distDir, f)); } catch (e) {}
    }
  }

  const launchers = [
    { name: 'ClaudeCode.exe', icon: 'claude.ico', productName: 'Claude Code Terminal' },
    { name: 'Codex.exe',      icon: 'codex.ico',  productName: 'Codex Terminal' },
    { name: 'Grok.exe',       icon: 'grok.ico',   productName: 'Grok Terminal' },
    { name: 'OpenCode.exe',   icon: 'opencode.ico', productName: 'OpenCode Terminal' },
    { name: 'Terminal.exe',   icon: 'icon.ico',   productName: 'Terminal' },
  ];

  const skipped = [];
  for (const l of launchers) {
    const dst = path.join(distDir, l.name);
    try {
      fs.copyFileSync(srcExe, dst);
    } catch (err) {
      if (err.code === 'EBUSY' || err.code === 'EPERM') {
        // Windows can't overwrite a running exe, but it CAN rename one.
        // Shunt the locked file aside and copy fresh so launchers never
        // silently stay on a stale build (this is how ClaudeCode.exe got
        // stuck on the 2026-05-23 binary).
        try {
          const aside = `${dst}.old-${Date.now()}`;
          fs.renameSync(dst, aside);
          fs.copyFileSync(srcExe, dst);
          console.warn(`[make-launchers] ${l.name} was locked (running?) — replaced via rename. Old copy auto-cleans next run; restart the app to pick up the new build.`);
        } catch (err2) {
          console.warn(`[make-launchers] ${l.name} is locked and could not be replaced (${err2.code}) — STALE. Close it and re-run.`);
          skipped.push(l.name);
          continue;
        }
      } else {
        throw err;
      }
    }

    const iconPath = path.join(iconsDir, l.icon);
    const opts = {
      'file-version': packageJson.version,
      'product-version': packageJson.version,
      'version-string': {
        FileDescription: l.productName,
        ProductName: l.productName,
        OriginalFilename: l.name,
        InternalName: l.name.replace(/\.exe$/i, ''),
      },
    };
    if (fs.existsSync(iconPath)) {
      opts.icon = iconPath;
    } else {
      console.warn(`[make-launchers] icon missing: ${iconPath} (skipping icon patch)`);
    }

    await rcedit(dst, opts);
    console.log(`[make-launchers] -> dist/${l.name}  (icon: ${l.icon})`);
  }

  const workerDst = path.join(distDir, 'terminalapp-worker.exe');
  try {
    fs.copyFileSync(workerExe, workerDst);
  } catch (err) {
    if (err.code === 'EBUSY' || err.code === 'EPERM') {
      try {
        const aside = `${workerDst}.old-${Date.now()}`;
        fs.renameSync(workerDst, aside);
        fs.copyFileSync(workerExe, workerDst);
        console.warn('[make-launchers] terminalapp-worker.exe was locked — replaced via rename; the running broker will keep its old image until restarted.');
      } catch (err2) {
        console.error(`[make-launchers] terminalapp-worker.exe is locked and could not be replaced (${err2.code}) — STALE.`);
        skipped.push('terminalapp-worker.exe');
      }
    } else {
      throw err;
    }
  }
  if (!skipped.includes('terminalapp-worker.exe')) {
    console.log('[make-launchers] -> dist/terminalapp-worker.exe');
  }

  console.log('');
  if (skipped.length) {
    console.error(`[make-launchers] WARNING: ${skipped.join(', ')} still on a STALE build — close and re-run \`node scripts/make-launchers.js\`.`);
    process.exitCode = 1;
  }
  console.log('Done. Pin dist\\ClaudeCode.exe, dist\\Codex.exe, dist\\Grok.exe, dist\\OpenCode.exe or dist\\Terminal.exe to your taskbar.');
  console.log('If pinned icons still show the old image, unpin + re-pin or run:');
  console.log('  ie4uinit.exe -show');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
