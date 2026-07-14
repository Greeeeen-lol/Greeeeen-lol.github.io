/**
 * system-install.js — download-once / run-offline system installer.
 *
 * The hosted frontend normally fetches system assets (/local-assets/*) live
 * from the backend; when the backend is off the console hangs. This module
 * downloads every system asset (per /platform/asset-manifest) into a Cache
 * Storage bucket ('system-assets'), keyed by the same /local-assets/<path> URL
 * the app requests. The service worker (vfs-sw.js) then serves those cache-first
 * so the console boots fully offline. Games are NOT handled here.
 *
 * Single source of truth: loaded as a plain global by BOTH the React first-boot
 * wizard and the standalone System Settings iframe. Dependency-free on purpose
 * (matches vfs-sw.js).
 *
 * API — window.SystemInstall:
 *   getState()                         -> { installed, build, version, files }
 *   installSystem({ signal, onProgress })
 *   updateSystem({ signal, onProgress })
 *   uninstallSystem()
 *
 * onProgress({ phase, bytesDone, bytesTotal, filesDone, filesTotal, error })
 *   phase: 'manifest' | 'downloading' | 'finalizing' | 'done' | 'error'
 */
(function () {
  'use strict';

  var CACHE_NAME = 'system-assets';
  var RECORD_KEY = 'wiiu_system_install';
  var MANIFEST_URL = '/platform/asset-manifest';
  var ASSET_PREFIX = '/local-assets/';
  var CONCURRENCY = 6;
  var FILE_RETRIES = 3;

  /* ─── install record (localStorage) ─── */
  function readRecord() {
    try {
      var raw = localStorage.getItem(RECORD_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (_) { return null; }
  }
  function writeRecord(rec) {
    try { localStorage.setItem(RECORD_KEY, JSON.stringify(rec)); } catch (_) {}
  }
  function clearRecord() {
    try { localStorage.removeItem(RECORD_KEY); } catch (_) {}
  }

  function urlFor(path) {
    // Keep the raw path so the browser normalizes it identically to the app's
    // own request for the same asset — that's what makes the SW cache hit.
    return ASSET_PREFIX + path;
  }

  /* ─── manifest ─── */
  function fetchManifest(signal) {
    return fetch(MANIFEST_URL + '?_=' + Date.now(), {
      cache: 'no-store',
      signal: signal,
      headers: { 'ngrok-skip-browser-warning': 'true' },
    }).then(function (res) {
      if (!res.ok) throw new Error('manifest HTTP ' + res.status);
      return res.json();
    });
  }

  /* ─── one file, with retry ─── */
  function downloadOne(cache, file, signal) {
    var url = urlFor(file.path);
    var attempt = 0;
    function tryOnce() {
      attempt++;
      return fetch(url, {
        signal: signal,
        headers: { 'ngrok-skip-browser-warning': 'true' },
      }).then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status + ' for ' + file.path);
        return cache.put(url, res);
      }).catch(function (err) {
        if (signal && signal.aborted) throw err;
        if (attempt >= FILE_RETRIES) throw new Error('Failed: ' + file.path + ' (' + err.message + ')');
        // linear backoff
        return new Promise(function (r) { setTimeout(r, 300 * attempt); }).then(tryOnce);
      });
    }
    return tryOnce();
  }

  /* ─── bounded-concurrency download of a file list ─── */
  function downloadList(cache, files, signal, onFileDone) {
    var index = 0;
    function worker() {
      if (signal && signal.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
      if (index >= files.length) return Promise.resolve();
      var file = files[index++];
      return downloadOne(cache, file, signal).then(function () {
        onFileDone(file);
        return worker();
      });
    }
    var workers = [];
    for (var i = 0; i < Math.min(CONCURRENCY, files.length); i++) workers.push(worker());
    return Promise.all(workers);
  }

  function report(onProgress, obj) {
    if (typeof onProgress === 'function') { try { onProgress(obj); } catch (_) {} }
  }

  function recordFrom(manifest) {
    return {
      build: manifest.build,
      version: manifest.version || '1.0.0',
      totalBytes: manifest.totalBytes,
      files: manifest.files.map(function (f) {
        return { path: f.path, size: f.size, sha256: f.sha256 };
      }),
    };
  }

  /* ─── public: getState ─── */
  function getState() {
    var rec = readRecord();
    return Promise.resolve({
      installed: !!(rec && rec.build),
      build: rec ? rec.build : null,
      version: rec ? rec.version : null,
      files: rec && rec.files ? rec.files.length : 0,
    });
  }

  /* ─── public: installSystem ─── */
  function installSystem(opts) {
    opts = opts || {};
    var signal = opts.signal, onProgress = opts.onProgress;
    report(onProgress, { phase: 'manifest', bytesDone: 0, bytesTotal: 0, filesDone: 0, filesTotal: 0 });

    return fetchManifest(signal).then(function (manifest) {
      var files = manifest.files || [];
      var bytesTotal = manifest.totalBytes || files.reduce(function (n, f) { return n + f.size; }, 0);
      var filesTotal = files.length;

      return caches.open(CACHE_NAME).then(function (cache) {
        // Different build than a partial/previous install → start clean so we
        // never keep stale bytes. Same build → resume (skip cached files).
        var rec = readRecord();
        var fresh = !rec || rec.build !== manifest.build;
        var pre = fresh ? caches.delete(CACHE_NAME).then(function () { return caches.open(CACHE_NAME); })
                        : Promise.resolve(cache);

        return pre.then(function (c) {
          var bytesDone = 0, filesDone = 0;
          // Resume: skip files already cached.
          return filterUncached(c, files, signal).then(function (split) {
            bytesDone = split.cachedBytes; filesDone = split.cachedCount;
            report(onProgress, { phase: 'downloading', bytesDone: bytesDone, bytesTotal: bytesTotal, filesDone: filesDone, filesTotal: filesTotal });

            return downloadList(c, split.pending, signal, function (file) {
              bytesDone += file.size; filesDone += 1;
              report(onProgress, { phase: 'downloading', bytesDone: bytesDone, bytesTotal: bytesTotal, filesDone: filesDone, filesTotal: filesTotal });
            }).then(function () {
              report(onProgress, { phase: 'finalizing', bytesDone: bytesTotal, bytesTotal: bytesTotal, filesDone: filesTotal, filesTotal: filesTotal });
              writeRecord(recordFrom(manifest));
              report(onProgress, { phase: 'done', bytesDone: bytesTotal, bytesTotal: bytesTotal, filesDone: filesTotal, filesTotal: filesTotal });
              return { build: manifest.build, version: manifest.version, files: filesTotal };
            });
          });
        });
      });
    }).catch(function (err) {
      report(onProgress, { phase: 'error', error: errText(err) });
      throw err;
    });
  }

  /* Split a file list into already-cached vs pending. */
  function filterUncached(cache, files, signal) {
    var pending = [], cachedBytes = 0, cachedCount = 0;
    var i = 0;
    function step() {
      if (signal && signal.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
      if (i >= files.length) return Promise.resolve();
      var f = files[i++];
      return cache.match(urlFor(f.path)).then(function (hit) {
        if (hit) { cachedBytes += f.size; cachedCount += 1; }
        else pending.push(f);
        return step();
      });
    }
    return step().then(function () {
      return { pending: pending, cachedBytes: cachedBytes, cachedCount: cachedCount };
    });
  }

  /* ─── public: updateSystem — diff by hash, fetch only changes ─── */
  function updateSystem(opts) {
    opts = opts || {};
    var signal = opts.signal, onProgress = opts.onProgress;
    report(onProgress, { phase: 'manifest', bytesDone: 0, bytesTotal: 0, filesDone: 0, filesTotal: 0 });

    return fetchManifest(signal).then(function (manifest) {
      var rec = readRecord();
      // No prior install → this is really a fresh install.
      if (!rec || !rec.build) return installSystem(opts);

      var have = {};
      (rec.files || []).forEach(function (f) { have[f.path] = f.sha256; });
      var next = {};
      var changed = [];
      (manifest.files || []).forEach(function (f) {
        next[f.path] = true;
        if (have[f.path] !== f.sha256) changed.push(f);
      });
      var removed = (rec.files || []).filter(function (f) { return !next[f.path]; });

      var bytesTotal = changed.reduce(function (n, f) { return n + f.size; }, 0);
      var filesTotal = changed.length;

      if (!changed.length && !removed.length) {
        report(onProgress, { phase: 'done', bytesDone: 0, bytesTotal: 0, filesDone: 0, filesTotal: 0, upToDate: true });
        // Refresh version string even if bytes identical.
        writeRecord(recordFrom(manifest));
        return { build: manifest.build, version: manifest.version, files: (manifest.files || []).length, upToDate: true };
      }

      return caches.open(CACHE_NAME).then(function (cache) {
        var bytesDone = 0, filesDone = 0;
        report(onProgress, { phase: 'downloading', bytesDone: 0, bytesTotal: bytesTotal, filesDone: 0, filesTotal: filesTotal });
        return downloadList(cache, changed, signal, function (file) {
          bytesDone += file.size; filesDone += 1;
          report(onProgress, { phase: 'downloading', bytesDone: bytesDone, bytesTotal: bytesTotal, filesDone: filesDone, filesTotal: filesTotal });
        }).then(function () {
          // Drop entries no longer in the manifest.
          return Promise.all(removed.map(function (f) { return cache.delete(urlFor(f.path)); }));
        }).then(function () {
          report(onProgress, { phase: 'finalizing', bytesDone: bytesTotal, bytesTotal: bytesTotal, filesDone: filesTotal, filesTotal: filesTotal });
          writeRecord(recordFrom(manifest));
          report(onProgress, { phase: 'done', bytesDone: bytesTotal, bytesTotal: bytesTotal, filesDone: filesTotal, filesTotal: filesTotal });
          return { build: manifest.build, version: manifest.version, files: (manifest.files || []).length };
        });
      });
    }).catch(function (err) {
      report(onProgress, { phase: 'error', error: errText(err) });
      throw err;
    });
  }

  /* ─── public: uninstallSystem ─── */
  function uninstallSystem() {
    clearRecord();
    return caches.delete(CACHE_NAME).then(function () { return true; }, function () { return false; });
  }

  function errText(err) {
    if (!err) return 'Unknown error';
    if (err.name === 'AbortError') return 'Cancelled';
    return err.message || String(err);
  }

  window.SystemInstall = {
    getState: getState,
    installSystem: installSystem,
    updateSystem: updateSystem,
    uninstallSystem: uninstallSystem,
    CACHE_NAME: CACHE_NAME,
  };
})();
