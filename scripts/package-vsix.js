// Build the Marketplace .vsix.
//
//   node scripts/package-vsix.js [vsce package options]
//
// vsce refuses to package when both .vscodeignore and package.json `files` exist, and this
// repo needs both: `files` is the npm whitelist, .vscodeignore is the VSIX one. So `files` is
// taken out of the manifest while vsce runs and put back afterwards. The backup has the same
// name npm-manifest.js uses, so `node scripts/npm-manifest.js restore` also recovers a run
// that was killed halfway.
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const manifest = path.join(root, 'package.json');
const manifestBackup = path.join(root, '.package.json.original.bak');
const vsce = path.join(root, 'node_modules', '@vscode', 'vsce', 'vsce');

if (fs.existsSync(manifestBackup)) {
  throw new Error('A previous pack did not finish. Run `node scripts/npm-manifest.js restore` first.');
}

fs.copyFileSync(manifest, manifestBackup);
let status = 1;
try {
  const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  delete pkg.files;
  fs.writeFileSync(manifest, `${JSON.stringify(pkg, null, 2)}\n`);
  const result = spawnSync(process.execPath, [vsce, 'package', ...process.argv.slice(2)], { cwd: root, stdio: 'inherit' });
  if (result.error) throw result.error;
  status = result.status ?? 1;
} finally {
  fs.copyFileSync(manifestBackup, manifest);
  fs.rmSync(manifestBackup);
}
process.exit(status);
