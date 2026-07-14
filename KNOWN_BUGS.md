# Known Bugs

## Fix status — 2026-07-14

**Fixed** (code changed; frontend typechecks clean, server files syntax-checked, Range + DB fixes verified at runtime):
- Plaza Start button routes all featured tiles (new `launchByAppName`/`launchSystemSettings`) — WelcomeScreen
- Plaza panel eShop / Miiverse / Profile buttons wired (`onEshop`/`onNotify`) — PlazaMiiPanel
- `message` handler now ignores messages not from a hosted iframe — WelcomeScreen
- Per-iframe Escape listeners bound once via a ref (no leak / no stale closure) — WelcomeScreen
- Reconnect no longer lets a stale socket clobber the live session — lobby.js
- JWT refuses the repo-default secret when `NODE_ENV=production` — auth.js
- DB: real transaction rollback + field-level merge on save (lost-update mitigation) + module-anchored store path — db.js
- Platform server: Range supports suffix ranges, clamps, and returns 416 — server.js *(verified: normal/suffix/open-ended → 206, unsatisfiable → 416)*
- mock-api: account base configurable via `window.ACCOUNT_BASE` (no hardcoded localhost); node-global shims no longer pollute top-level — mock-api.js / platform-config.js
- CustomCursor: observer scoped to `<head>` (no per-mutation churn) + load-listener cleanup keyed by iframe element — CustomCursor.tsx
- LoadingScreen: all audio fade intervals and autoplay-resume listeners cleared on unmount — LoadingScreen.tsx
- Software launch played a double sound (`select` from the button + `software-select` from the launcher). Removed the button-level `select` on every software-start path (GameIcon, home-menu/footer eShop, Mii Maker ×2); launchers now own the sound, so starting software always plays `software-select` only — WelcomeScreen.tsx

**Deferred (needs a decision / not code-fixable blind):**
- Stale pre-VFS endpoints (`/eshop/download`, `/system/installed_games`) — left in place; confirm no caller before removing.
- Client-authoritative balance/purchase — design choice for a fan/offline project; not changed.
- Catalog `kidnergarten 2` `src` — build-time only, source dir not in repo; unverified.

Details for each below.

## Plaza: hat outline not rendering

**Where:** `wii-u-menu/src/components/WelcomeScreen.tsx` — `buildOutline()` (Mii selection outline, color `#12e9e4`).

**Symptom:** When a Mii is clicked, the `#12e9e4` selection outline renders on the body, worn clothing, and head/face — but **not on 3D hats**.

**What we know:**
- Hats are separate models loaded from `public/assets/models/hat_models_bundle.zip` (`hat_01`–`hat_26`), added by the engine as a `HatScene` group **child of the Mii head** (`m.head`).
- The hat mesh passes the outline filter: `visible: true`, `shown: true`, `hasNormal: true`, `verts: 238`, `material.side: 2` (DoubleSide). So the backface-hull clone **is** built — it just doesn't show.
- Outline works by cloning each mesh, inflating along normals (`transformed += normalize(normal) * uThick`), drawing back faces in the outline color.
- `HatScene` has a different local→world scale than the FFL face meshes, so a constant local `uThick` collapses at the hat's scale. Attempted fix: rescale the hat hull's thickness to match the face's **world** rim (divide `uThick` by the mesh's world scale). **Did not fix it** — hat hull still invisible.

**Next suspects (untested):**
- Hat geometry normals may point inward / be unreliable → inflated hull lands inside the hat. Try `geometry.computeVertexNormals()` on a cloned hat geometry, or inflate along a center-out direction instead of `normal`.
- Hat material `side: DoubleSide` vs hull `BackSide` interaction; try `FrontSide` hull scaled up about the mesh center.
- Depth/render-order: hat may overdraw the hull. Try `depthTest: false` + lower `renderOrder` on hat hulls only.

**Severity:** low (cosmetic; body/head outline works).

## Plaza: Start button only launches Eaglercraft (eShop, Settings, Mii Maker, Browser tiles dead)

**Where:** `wii-u-menu/src/components/WelcomeScreen.tsx:4530` — `<PlazaMiiPanel onStart={...}>`.

**Symptom:** In Warawara Plaza, click a floating 3D app tile (eShop or System Settings), then click the **Start** button that appears in the detail panel beside the icon — nothing happens, the app never opens.

**Root cause (confirmed):** The panel's `onStart` handler only routes one app:
```tsx
onStart={() => { if (selectedPlazaMii.game === 'Eaglercraft') launchMinecraft(); }}
```
The plaza has **5 featured tiles** (`PLAZA_TILE_DEFS`, line 455): `Mii Maker`, `Eaglercraft`, `Nintendo eShop`, `Internet Browser`, `System Settings`. On a tile click, `handlePlazaPick` (line 821) sets `selectedPlazaMii = { name: bestT.name, game: bestT.name }` — so `game` is the tile's display name. Since `onStart` only matches `'Eaglercraft'`, **4 of the 5 tiles do nothing**. Only Eaglercraft launches. Bug is broader than the reported eShop/Settings.

**Fix direction (when we do it):** Route `onStart` by `selectedPlazaMii.game` to the existing launchers, which all already exist in this component:
- `'Nintendo eShop'` → `launchEshop()` (line 3192)
- `'System Settings'` → the settings-loading path (`setShowSystemSettingsLoading(true)` + `setShowSystemSettingsIframe(true)`, see line 3810)
- `'Mii Maker'` → `launchMiiMaker()`
- `'Internet Browser'` → `showToast("Internet Browser is loading...")` (matches the footer/home-menu stub behavior)
- `'Eaglercraft'` → `launchMinecraft()` (current behavior)

Consider a shared `launchByAppName(name)` helper so the plaza tiles, the app grid, the footer bar, and the HOME-menu overlay all dispatch through one place instead of duplicating per-callsite launch logic.

**Severity:** medium (core plaza interaction; two of the affected apps — eShop, Settings — are primary features).

## Plaza: "Nintendo eShop" shortcut button in the Mii/tile panel is dead

**Where:** `wii-u-menu/src/components/PlazaMiiPanel.tsx:101-108` — the orange-bordered `Nintendo eShop` button beside the Start icon.

**Symptom:** In the plaza detail panel, the large orange "Nintendo eShop" button styled to look pressable (`active:scale-95`, cursor-pointer) does nothing when clicked.

**Root cause:** The `<button>` has no `onClick` handler. It also always reads "Nintendo eShop" regardless of the selected app. On real Wii U this jumps to the selected title's eShop page.

**Fix direction:** Either wire it to `launchEshop()` (passed down as a prop alongside `onStart`), or remove it if not wanted. Same for the `Go to Miiverse` / `Go to Profile` list buttons (lines 117-128) — they also have no `onClick` and are currently decorative.

**Severity:** low (secondary shortcut; Start is the primary launch path — which is itself broken, see above).

## Server: reconnect clobbers the new connection's state (stale-socket close handler)

**Where:** `server/src/lobby.js` — duplicate-connection eviction (~line 99-107) vs the `socket.on('close')` handler (line 330).

**Symptom:** When a user opens a second WS connection (page refresh, reconnect, second tab), their live session gets silently corrupted: removed from `activeConnections`, DB status flipped to `offline`, and any lobby they host is torn down with the peer told `opponent_left`.

**Root cause:** On a new connection the server closes the old socket and `activeConnections.delete(userId)`, then `activeConnections.set(userId, newConn)`. The old socket's `close` event fires **later** (async) and runs the full cleanup keyed only on `userId`:
- line 338 `activeConnections.delete(userId)` → deletes the **new** connection's entry.
- line 341 sets DB status `offline` for a user who is actually online.
- lines 344-369 `findLobbyByUser(userId)` matches by userId (ignores which socket) → tears down the new session's lobby.

**Fix direction:** Guard every branch of the `close` handler so it only cleans up when the closing socket is still the current one:
```js
if (activeConnections.get(userId)?.socket !== socket) return; // superseded connection
```
and in the lobby-teardown, verify `lobby.host.socket === socket` / `lobby.client.socket === socket` before deleting/nulling.

**Severity:** medium (any refresh/reconnect can drop the user offline and kill an active lobby).

## Server: JWT falls back to a hardcoded secret when `JWT_SECRET` is unset

**Where:** `server/src/auth.js:4` — `const JWT_SECRET = process.env.JWT_SECRET || 'super_secret_fighting_game_platform_key';`

**Symptom / risk:** If the server runs without `JWT_SECRET` in the environment, every token is signed with a secret that is public in this repo. Anyone can forge a valid token for any `{ id, username }` and hit all JWT-protected routes (profile, match-result, balance, change-password).

**Fix direction:** Refuse to boot in production without `JWT_SECRET` set (throw on startup if `process.env.NODE_ENV === 'production'` and it's missing). Keep the dev default only for local dev.

**Severity:** medium (auth bypass) if ever deployed without the env var set.

## Server: stale pre-VFS endpoints + client-authoritative balance

**Where:** `server/src/routes.js` — `/api/eshop/download` (385), `/api/system/installed_games` (421), `/api/stats/balance` (310/333).

**Notes (verify callers before acting):**
- `installGame`/`installTitle` moved to a per-browser VFS via `/platform/download/:titleId` (see `wii-u-menu/src/lib/gameFS.ts` header). The two routes above still use the **old** "file exists in `wii-u-menu/public/games`" model — global + server-side. They now report install state that contradicts the real per-browser state, and `/eshop/download` reads `../../eshop apps/EaglercraftX...html` (a path with a space that doesn't appear to exist in the repo) so it likely 500s (ENOENT). Probably dead code — confirm nothing calls them, then remove.
- `/stats/balance` does `user.balance = amount` straight from the request body with no bounds; `/stats/purchase` records a title without deducting anything. The eShop economy is fully client-authoritative (a client can set any balance). Acceptable for a fan/offline project, but worth a note.

**Severity:** low (dead/legacy + non-exploited-in-practice economy).

## Server DB: fake transactions give no atomicity → partial writes survive errors

**Where:** `server/src/db.js:38-51` (mock `sequelize.transaction()` = no-op commit/rollback) used by `server/src/routes.js:131` `/stats/match-result`.

**Symptom:** `match-result` does `winner.save()` then `loser.save()` inside a "transaction". Each `save()` writes the whole JSON store to disk immediately (`db.js:86`). If `loser.save()` (or anything after the first save) throws, the code calls `transaction.rollback()` — which does **nothing** — so the winner's incremented `wins` is already persisted while the loser's `losses` is not. Data ends up inconsistent.

**Fix direction:** Either make the mock transaction real (snapshot `memoryUsers`, restore on rollback, single write on commit), or gather all mutations and write once at the end.

**Severity:** medium (stat corruption on any mid-op failure).

## Server DB: lost updates on concurrent read-modify-write

**Where:** `server/src/db.js` — `findByPk`/`findOne` return a fresh `User` copy; `save()` overwrites the whole row by id.

**Symptom:** Two overlapping requests for the same user (e.g. a balance update racing a Mii save) each read, mutate their own copy, and `save()` — last write wins, silently dropping the other change. Awaits in the handlers (bcrypt, file IO) make interleaving real even on single-threaded Node.

**Fix direction:** Apply field-level updates against the live `memoryUsers` record (like `User.update` does) instead of writing back a whole stale snapshot, or serialize writes.

**Severity:** low (small scale, but real).

## Server DB: store path is CWD-relative

**Where:** `server/src/db.js:4` — `DB_FILE = path.join(process.cwd(), 'database_json.json')`.

**Symptom:** The persistent store is resolved from the process working directory, not the module dir. Start the server from a different CWD (e.g. repo root vs `server/`, or a script that `cd`s) and it silently reads/creates a **different** DB file — users "disappear."

**Fix direction:** `path.join(__dirname, '..', 'database_json.json')` (or an absolute, configurable path).

**Severity:** low (data-loss surprise, easy to hit with `run-all.ps1`).

## Platform server: HTTP Range parsing breaks on suffix / unsatisfiable ranges

**Where:** `platform-server/src/server.js:54-80` `sendFile()`.

**Symptom:**
- Suffix ranges `Range: bytes=-500` (valid HTTP, used by some media/players): `parts[0]` is `''` → `parseInt('')` = `NaN` → `start=NaN`, `Content-Length = (end-NaN)+1 = NaN`, `createReadStream({start:NaN})` → error/hang.
- Out-of-range / reversed ranges (`start >= size`, `start > end`): no `416 Range Not Satisfiable`; emits a bogus negative/oversized `Content-Length`.

**Fix direction:** Parse both suffix and prefix forms, `isNaN`-guard, clamp `end` to `size-1`, and return `416` with `Content-Range: bytes */size` when unsatisfiable.

**Severity:** low-medium (breaks seeking/streaming of large game payloads for clients that send suffix ranges).

## mock-api.js: server base URL hardcoded to `http://localhost:8080`

**Where:** `public/mock-api.js:153,306,342`.

**Symptom:** The fetch interceptor forwards all real account/stats routes (register, login, profile, Mii sync) to `http://localhost:8080`. In any hosted build (the GitHub Pages deploy this repo targets), that points at the *visitor's own* machine — so login/register/profile silently fail (or 502) for everyone but a local dev.

**Fix direction:** Read the backend base from config (there's already `PLATFORM_BASE`/`platform-config.js` for the platform server — do the same for the account server) instead of a literal.

**Severity:** medium (accounts don't work in the deployed build).

## mock-api.js: top-level `const global`/`const process` pollute global scope

**Where:** `public/mock-api.js:1-2`.

**Symptom:** A classic (non-module) script declaring `const global = {}` and `const process = {...}` at top level creates real globals. Collides with any other script that references a real `process`/`global` (some bundled libs do) or that also declares them → `SyntaxError: Identifier 'process' has already been declared`, which aborts the whole script.

**Fix direction:** Scope these inside the IIFE, or namespace them; don't shadow well-known globals at script top level.

**Severity:** low (works today, fragile against load-order/library changes).

## CustomCursor: iframe MutationObserver re-runs on every DOM mutation

**Where:** `wii-u-menu/src/components/CustomCursor.tsx:82-83`.

**Symptom:** `iframeObserver.observe(doc.documentElement, { childList: true, subtree: true })` fires `injectStyle` on every subtree childList mutation inside the game iframe. Busy games (Eaglercraft, Unity WebGL) mutate the DOM constantly → steady observer/callback overhead for a style that's almost always already present.

**Fix direction:** Disconnect after the first successful inject, or debounce, or only observe `<head>`.

**Severity:** low (perf only).

## CustomCursor: iframe cleanup keyed on pre-load document → leaked listeners

**Where:** `wii-u-menu/src/components/CustomCursor.tsx:134-140`.

**Symptom:** `handleIframeAdd` stores its cleanup under `iframe.contentDocument || win?.document || {}` — the *pre-load* document (often `about:blank`) or a throwaway `{}` object. `setupIframe` later stores its cleanup under the *loaded* document (a different key). On iframe reload the pre-load-keyed cleanup is never reachable/overwritten correctly, so `load` listeners and observers can leak across app switches.

**Fix direction:** Track cleanups per `iframe` element (a `Map<HTMLIFrameElement, () => void>`), not per document.

**Severity:** low.

## LoadingScreen: audio fade intervals not cleared on unmount

**Where:** `wii-u-menu/src/components/LoadingScreen.tsx:179,204,269` (and siblings).

**Symptom:** Each phase's `setInterval` fade only self-clears when it reaches `steps`; the effect cleanups clear the `setTimeout` but not the interval. If the loading screen unmounts mid-fade, the interval keeps ticking ~800ms, mutating a `.volume` on an audio element the cleanup already `pause()`+`src=''`ed.

**Fix direction:** Capture the interval id and `clearInterval` it in the effect's cleanup.

**Severity:** low.

## LoadingScreen: autoplay-resume `click` listener never removed on unmount

**Where:** `wii-u-menu/src/components/LoadingScreen.tsx:74-77` and `166-169`.

**Symptom:** When autoplay is blocked, a `document` `click` listener is added to resume audio; it removes itself only if a click happens. If the component unmounts first (fast load), the listener leaks and can `audio.play()` on a detached element after unmount.

**Fix direction:** Track the handler and remove it in the effect cleanup.

**Severity:** low.

## WelcomeScreen: `message` handler has no origin check (untrusted iframes)

**Where:** `wii-u-menu/src/components/WelcomeScreen.tsx:3326` (`window.addEventListener('message', handleMessage)`).

**Symptom:** The handler acts on `event.data.type` with no `event.origin`/source validation. Types include `eshop-download` → `installTitle(event.data.id)` (triggers a download/install) and `game-ready` → dismisses the loading screen. The launched titles are third-party mirrored games running in iframes; any of them (or any embedding page) can post these messages to drive installs or UI state.

**Fix direction:** Validate `event.origin`/`event.source` against the known iframe before acting, and ignore unknown message shapes.

**Severity:** medium (untrusted third-party game code can trigger privileged app actions).

## WelcomeScreen: per-iframe-load `keydown` listeners never removed

**Where:** `wii-u-menu/src/components/WelcomeScreen.tsx:2783,2805,2831` (Mii/eShop/Minecraft iframe `onLoad`).

**Symptom:** Every iframe `load` attaches a fresh anonymous `keydown` Escape listener to `contentWindow` and never removes it. Each also closes over the `handleEscapePress` from that render (stale-closure risk). A title that reloads its own document, or reopening apps, re-attaches without cleanup.

**Fix direction:** Keep a reference to the handler and remove it on unload/close; or attach once via a stable ref that reads current state.

**Severity:** low.

## Catalog: suspicious `src` folder typo for Kindergarten 2 (build-time)

**Where:** `platform-server/src/catalog.js:75` — `src: 'kidnergarten 2'` ("kidnergarten").

**Symptom / risk:** `src` is the folder under the bundle-source root that `scripts/package-games.js` zips. If the real source folder is spelled `kindergarten 2`, repackaging title `20010000030004` fails to find it. The shipped `.zip` may already exist so runtime is unaffected — this only bites on a rebuild. Source dir isn't in-repo, so **unverified** — confirm against the packaging source tree.

**Severity:** low (build-time only, unverified).
