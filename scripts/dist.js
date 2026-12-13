'use strict';
// Packages the app, or Asterism Server when the second argument is `server`. On an issue branch the
// build is labelled with the issue number, so it keeps its own settings and window and runs
// alongside the main build. ASTERISM_VARIANT overrides the label; set it empty for a plain build.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { detectVariant } = require('../src/main/variant');

const [platform, which = 'app'] = process.argv.slice(2);
const target = { linux: 'AppImage', win: 'portable' }[platform];
if (!target || !['app', 'server'].includes(which)) {
  console.error('usage: node scripts/dist.js linux|win [server]');
  process.exit(2);
}

const root = path.join(__dirname, '..');
const variant = process.env.ASTERISM_VARIANT ?? detectVariant(root);
const config = structuredClone(require('../package.json').build);
config.extraMetadata = {};

if (which === 'server') {
  const name = 'Asterism Server';
  Object.assign(config, { appId: 'dev.local.asterism.server', productName: name, asarUnpack: [] });
  // The server has no terminals, so it ships without the pane dependencies and their native code.
  config.files = [...config.files, '!node_modules/**', 'src/**/*', 'package.json'];
  Object.assign(config.extraMetadata, { main: 'src/server/main.js', name: 'asterism-server', productName: name, desktopName: 'asterism-server.desktop' });
  // A fixed folder keeps the Windows firewall's answer for the next time it opens.
  config.portable.unpackDirName = 'asterism-server';
  config.linux.executableName = 'asterism-server';
  config.linux.desktop.entry = { Name: name, Comment: 'Keeps save points for Asterism on your other PCs', StartupWMClass: 'asterism-server' };
}

const file = which === 'server' ? 'Asterism-Server' : '${productName}';
const label = variant ? `-issue-${variant}` : '';
config.linux.artifactName = config.portable.artifactName = `${file}-\${version}${label}.\${ext}`;
if (variant) {
  config.extraMetadata.asterismVariant = variant;
  console.log(`Building the issue #${variant} variant`);
}

const configFile = path.join(root, 'dist', `config-${which}.json`);
fs.mkdirSync(path.dirname(configFile), { recursive: true });
fs.writeFileSync(configFile, JSON.stringify(config, null, 2));
const args = ['electron-builder', `--${platform}`, target, '--x64', '--publish', 'never', '--config', configFile];
const r = spawnSync('npx', args, { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' });
process.exit(r.status ?? 1);
