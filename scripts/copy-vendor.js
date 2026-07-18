const fs = require('fs');
const path = require('path');

const projectRoot = path.join(__dirname, '..');
const vendorDir = path.join(projectRoot, 'src', 'vendor');
fs.mkdirSync(vendorDir, { recursive: true });

const files = [
  ['@xterm/xterm/lib/xterm.js', 'xterm.js'],
  ['@xterm/xterm/css/xterm.css', 'xterm.css'],
  ['@xterm/addon-fit/lib/addon-fit.js', 'addon-fit.js'],
  ['@xterm/addon-webgl/lib/addon-webgl.js', 'addon-webgl.js'],
  ['@xterm/addon-canvas/lib/addon-canvas.js', 'addon-canvas.js'],
  ['@xterm/addon-unicode11/lib/addon-unicode11.js', 'addon-unicode11.js'],
];

for (const [src, dst] of files) {
  const srcPath = path.join(projectRoot, 'node_modules', src);
  const dstPath = path.join(vendorDir, dst);
  if (!fs.existsSync(srcPath)) {
    console.warn(`[copy-vendor] missing: ${srcPath} (skipping; run npm install)`);
    continue;
  }
  fs.copyFileSync(srcPath, dstPath);
  console.log(`[copy-vendor] ${src} -> src/vendor/${dst}`);
}
