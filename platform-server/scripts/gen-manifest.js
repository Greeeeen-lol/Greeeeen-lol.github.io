/**
 * gen-manifest.js — precompute the system-asset manifest.
 *
 * Walks platform-server/assets/ (EXCLUDING games/, which install on demand via
 * the eShop) and writes assets/asset-manifest.json:
 *
 *   {
 *     version, build, generatedAt, totalBytes,
 *     files: [ { path, size, sha256 }, ... ]   // path is /local-assets-relative
 *   }
 *
 * The client's install engine (public/system-install.js) reads this to know
 * what to download, size the progress bar (totalBytes), and diff for updates
 * (per-file sha256). `build` is a content hash of the whole file list, so it is
 * stable across runs and changes iff any asset changes.
 *
 * Hashing ~126M is too slow to do per-request, so it's precomputed here and the
 * server just serves the static JSON. Re-run whenever assets change:
 *
 *   node platform-server/scripts/gen-manifest.js   (or: npm run gen-manifest)
 *
 * Dependency-free (Node core only).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ASSETS_ROOT = path.resolve(__dirname, '../assets');
const GAMES_ROOT = path.join(ASSETS_ROOT, 'games');
const OUT_FILE = path.join(ASSETS_ROOT, 'asset-manifest.json');

// Never ship these into the manifest even though they live under assets/.
const SKIP_NAMES = new Set(['games', 'asset-manifest.json', '.DS_Store', 'Thumbs.db']);

// Version comes from the deployed version.json when present (dist/version.json),
// else defaults. Only the human-facing string; update detection is per-file.
function readVersion() {
  const candidates = [
    path.resolve(__dirname, '../../dist/version.json'),
    path.resolve(__dirname, '../../public/version.json'),
  ];
  for (const p of candidates) {
    try {
      const j = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (j && j.version) return j.version;
    } catch (_) { /* try next */ }
  }
  return '1.0.0';
}

function sha256File(fullPath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(fullPath));
  return hash.digest('hex');
}

/** Recursively collect files under `dir`, returning /local-assets-relative paths. */
function walk(dir, files) {
  for (const name of fs.readdirSync(dir)) {
    if (SKIP_NAMES.has(name)) continue;
    const full = path.join(dir, name);
    const stat = fs.statSync(full);
    if (stat.isDirectory()) {
      walk(full, files);
    } else if (stat.isFile()) {
      const rel = path.relative(ASSETS_ROOT, full).split(path.sep).join('/');
      files.push({ path: rel, size: stat.size, sha256: sha256File(full) });
    }
  }
}

function main() {
  if (!fs.existsSync(ASSETS_ROOT)) {
    console.error('[gen-manifest] assets root not found:', ASSETS_ROOT);
    process.exit(1);
  }
  const files = [];
  walk(ASSETS_ROOT, files);
  // Guard against accidentally including the games tree.
  const clean = files.filter((f) => !f.path.startsWith('games/'));
  clean.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const totalBytes = clean.reduce((n, f) => n + f.size, 0);
  // build = content hash of the ordered file list (path+size+sha256), so it is
  // deterministic and flips only when the asset set changes.
  const build = crypto
    .createHash('sha256')
    .update(clean.map((f) => `${f.path}:${f.size}:${f.sha256}`).join('\n'))
    .digest('hex');

  const manifest = {
    version: readVersion(),
    build,
    generatedAt: new Date().toISOString(),
    totalBytes,
    files: clean,
  };
  fs.writeFileSync(OUT_FILE, JSON.stringify(manifest));
  const mb = (totalBytes / (1024 * 1024)).toFixed(1);
  console.log(`[gen-manifest] ${clean.length} files, ${mb} MB → ${OUT_FILE}`);
  console.log(`[gen-manifest] build ${build.slice(0, 12)}…`);
}

main();
