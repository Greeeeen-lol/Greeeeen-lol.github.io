# Offline System Install — Design

**Date:** 2026-07-14
**Status:** Approved (shape + key decisions)

## Problem

The hosted frontend (GitHub Pages) fetches system assets (`/local-assets/*`,
`/platform/assets/*`) live from the user's backend PC over ngrok. When the
backend is off, those requests 404 and the console hangs "loading" forever.

Game bundles already work offline: the eShop downloads a title into a per-title
Cache Storage cache (`vfs-<titleId>`) and the service worker serves `/vfs/*`
from cache. **System assets have no equivalent** — they are always proxied to
the backend.

## Goal

Make the console a download-once, run-offline Web OS (Wii U style):

1. Download all ~126M of **system** assets into Cache Storage once, during
   first-boot setup, behind a real progress bar.
2. Serve them cache-first so the console boots fully offline afterward and never
   hangs waiting on the backend.
3. Offer **Reinstall** in Settings.
4. Make the existing **System Update** flow real (currently a mock progress bar):
   diff the live manifest against what's installed and download only changed
   files.

**Out of scope:** game bundles. They keep their current on-demand eShop install
(~881M, already offline-capable via `/vfs/*`).

## Definitions

- **System assets** = everything under `platform-server/assets/` **except**
  `games/` (audio, mii-animation, warawara-sfx, load-splash, icons, models,
  plaza-floor, game-banners, load-jingles, cursor, background, …). Served today
  under `/local-assets/*` (which the SW/vite proxy maps to
  `/platform/assets/*`).
- **`system-assets` cache** = a single Cache Storage bucket holding installed
  system assets, keyed by their same-origin request URL (`/local-assets/<path>`).
- **build** = a content hash of the whole manifest; the version identity used
  for update detection.

## Architecture

Four pieces. Each has one job and a defined interface.

### 1. Asset manifest (backend, precomputed)

**Why precomputed:** hashing 126M on every request is slow and races with asset
changes. Precompute once, serve a static file.

- New script: `platform-server/scripts/gen-manifest.js`
  - Walks `ASSETS_ROOT` recursively, skipping the `games/` subtree.
  - For each file: record `{ path, size, sha256 }` where `path` is the
    `/local-assets`-relative path (e.g. `audio/hover.wav`).
  - Compute `build` = sha256 of the serialized `files` array (stable, order-
    independent — sort by `path` first).
  - Read `version` from a single source (reuse whatever `/version.json`
    already emits; default `"1.0.0"`).
  - Write `platform-server/assets/asset-manifest.json`:
    ```json
    {
      "version": "1.0.0",
      "build": "<sha256>",
      "generatedAt": "<iso8601>",
      "totalBytes": 132120576,
      "files": [ { "path": "audio/hover.wav", "size": 4096, "sha256": "…" }, … ]
    }
    ```
  - Add `"gen-manifest": "node scripts/gen-manifest.js"` to
    `platform-server/package.json` scripts. Run at deploy time / whenever assets
    change.

- New route in `platform-server/src/server.js`:
  - `GET /platform/asset-manifest` → serve `asset-manifest.json` (404 with a
    clear message if it hasn't been generated yet).

The manifest is fetched via the same `/local-assets`/`/platform` proxy path the
rest of the system uses, so no new SW rewrite rule is needed for it.

### 2. Install engine (`public/system-install.js`)

Dependency-free plain JS (same constraint as `vfs-sw.js`), so it can be imported
by **both** the React wizard and the standalone Settings iframe — single source
of truth, no duplicated download logic.

Exposes a global `window.SystemInstall` with:

- `async getState()` → `{ installed: boolean, build: string|null, version:
  string|null, files: number }` read from the persisted install record.
- `async installSystem({ signal, onProgress })`
  - Fetch `/local-assets/../asset-manifest` (see Manifest URL note below).
  - Open Cache Storage `system-assets`.
  - Download every file in the manifest into the cache, keyed by
    `/local-assets/<path>`. Concurrency limited to 6 in-flight requests.
  - `onProgress({ bytesDone, bytesTotal, filesDone, filesTotal, phase })` fired
    as bytes complete. `phase` ∈ `'manifest' | 'downloading' | 'finalizing'`.
  - On success, persist the install record (manifest `build`, `version`, file
    list with hashes) to `localStorage` under `wiiu_system_install`.
  - Aborting via `signal` leaves a partial cache; `getState()` still reports
    `installed:false` until a run completes, so a later run resumes cleanly
    (already-cached, hash-matching files are skipped).
- `async updateSystem({ signal, onProgress })`
  - Fetch the live manifest. Compare each file's `sha256` to the persisted
    install record.
  - Download only files that are new or whose hash changed; delete cache entries
    for files removed from the manifest.
  - Same `onProgress` shape, sized to the changed-file byte total.
  - Persist the new install record on success.
- `async uninstallSystem()` — delete the `system-assets` cache and clear the
  install record.

**Manifest URL note:** the manifest lives at `/platform/asset-manifest` on the
backend. From the frontend it is reached the same way other `/platform/*`
requests are — through the SW/vite proxy. The engine fetches
`/platform/asset-manifest`.

**Resumability / skip:** before downloading a file, check the cache; if a
response is present AND the install record shows a matching hash, skip it. Makes
Reinstall-after-partial and re-runs cheap and idempotent.

### 3. Service worker cache-first (`public/vfs-sw.js`)

Add one branch, ahead of the existing backend-proxy branch, for same-origin
`/local-assets/*` and `/platform/assets/*` requests:

```
try system-assets cache (caches.open('system-assets').match(request-url))
  hit  -> return it (instant, offline)
  miss -> fall through to existing backend proxy (rewrite + fetch)
```

This is what actually makes the console boot offline and removes the infinite-
loading behavior: once installed, system assets never touch the network.

The `/vfs/*` game-bundle branch and the general backend proxy are unchanged.

### 4. UI entry points (all call the engine)

**a. First-boot setup — final step**
`wii-u-menu/src/components/FirstBootSetup.tsx`. Add a new step **after** the
NNID step (current last step 6), titled "Preparing your console" / "Downloading
system software". Wii U styled progress bar bound to `onProgress`
(`bytesDone/bytesTotal`), with a MB counter. Rationale (from brainstorming):
put it last so users complete the engaging account/Mii steps first — the
wizard's own assets load live from the still-online backend during setup — and
only then wait on the bulk download, which reads as "installing, almost done."
On success, mark first-boot complete as today and continue. On failure/quit,
account + Mii are already saved and Settings → Reinstall can finish the job.

**b. Settings → Data Management → Reinstall System Software**
`public/wii_u_system_settings.html`. Add an entry alongside the existing
`delete-game-data` action, with the same Yes/No confirm pattern. Runs
`SystemInstall.uninstallSystem()` then `SystemInstall.installSystem()`, driving
the existing `.progress-track` / `.progress-fill` bar via `onProgress`.

**c. Settings → System Update — make it real**
`public/wii_u_system_settings.html`, `startSystemUpdate()` (currently mocks the
download with a random-increment interval). Keep the existing `/version.json`
check and all UI copy/markup. Replace the mock interval with
`SystemInstall.updateSystem({ onProgress })` driving `#upd-bar`. Keep the
existing `applyUpdate()` behavior (unregister SW, drop non-`vfs-` caches,
reload) — but note it must NOT drop the `system-assets` cache if the update
already refreshed it; adjust `applyUpdate` to preserve `system-assets` (treat it
like `vfs-*`) so an update doesn't wipe what it just downloaded.

## Data flow

```
Setup last step / Reinstall / Update
        |
        v
window.SystemInstall.installSystem|updateSystem({ onProgress })
        |  fetch /platform/asset-manifest
        |  for each (needed) file: fetch /local-assets/<path>  ---> backend
        |  cache.put(/local-assets/<path>, response)          ---> 'system-assets'
        |  onProgress(...) --> UI progress bar
        v
localStorage 'wiiu_system_install' = { build, version, files[] }

Later boot (backend off):
  page fetches /local-assets/foo
        |
        v
  vfs-sw.js: system-assets cache hit -> served offline, instant
```

## Persistence & storage

- **Cache Storage `system-assets`** — the asset bytes.
- **localStorage `wiiu_system_install`** — `{ build, version, files:[{path,
  sha256, size}] }`. The record of what's installed, for update diffing and
  `getState()`.
- Reuse existing keys where present: `wiiu_build` (already set by the update
  flow) stays as the applied-build marker; `wiiu_system_install.build` should
  track the same value.
- Storage budget: ~126M in Cache Storage. Within normal browser quota, but the
  engine should catch `QuotaExceededError` and surface a clear "Not enough
  storage" message rather than hanging.

## Error handling

- **Backend unreachable during install/update:** manifest fetch fails →
  `onProgress({ phase:'manifest', error })`; UI shows "Couldn't reach the
  server. Check your connection and try again," with a Retry. (Same failure copy
  the update flow already uses.)
- **Individual file fetch fails:** retry that file up to 3× with backoff; if it
  still fails, abort the run and report which file, leaving the partial cache for
  a resumable retry.
- **Quota exceeded:** stop, report "Not enough storage to install," keep partial
  cache.
- **Abort (user cancels / closes wizard):** honor `signal`; partial cache is
  retained; `getState().installed` stays false so nothing reads a half install.

## Testing

- **gen-manifest (backend, Node):** run against a small fixture asset tree;
  assert `games/` is excluded, every file has `size`+`sha256`, `build` is stable
  across runs and changes when a file changes.
- **Install engine (browser / integration):** with a mock manifest + a few
  fetchable assets, assert every file lands in `system-assets`, `onProgress`
  reaches `bytesTotal`, and the install record is written. Re-running skips
  cached hash-matching files.
- **Update engine:** change one file's hash in the manifest; assert only that
  file is re-fetched and removed files are deleted from cache.
- **Service worker:** with a populated `system-assets` cache and the backend
  proxy stubbed to fail, assert `/local-assets/*` is served from cache (offline
  boot). With an empty cache, assert fall-through to the proxy.
- **End-to-end manual:** fresh browser → run setup to the install step → watch
  the real bar → stop the backend → reload → console boots and navigates
  offline. Then Settings → Reinstall and Settings → System Update against a
  changed manifest.

## Files touched

- `platform-server/scripts/gen-manifest.js` (new)
- `platform-server/src/server.js` (+ `/platform/asset-manifest` route)
- `platform-server/package.json` (+ `gen-manifest` script)
- `public/system-install.js` (new, dependency-free)
- `public/vfs-sw.js` (+ system-assets cache-first branch)
- `wii-u-menu/src/components/FirstBootSetup.tsx` (+ final install step)
- `public/wii_u_system_settings.html` (Reinstall action; real System Update)
- Both `index.html` shells that need `system-install.js` loaded before use.

## Non-goals / YAGNI

- No download of game bundles in this flow.
- No background/standby auto-download (the Settings toggle stays a stored
  preference only, as today).
- No delta/patch compression — whole changed files are re-downloaded.
- No cross-device sync of install state (it's per-browser, inherent to Cache
  Storage).
