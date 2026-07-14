# Phone as Wii U GamePad — Concept

**Status:** Concept only. Not scheduled. Captured 2026-07-13.

## Idea

Use a phone as a Wii U–style GamePad for the browser-based Wii U Menu OS.
Desktop browser = "TV". Phone browser = "GamePad". Connect by a short code
(scan QR / type it). No app install — phone runs in its browser.

## How the real Wii U does it (the model we copy)

- Console renders the game, encodes video (H.264, hardware), streams it over a
  proprietary 5 GHz WiFi link to the GamePad.
- GamePad is basically a dumb screen: decode + display, ~1 frame latency.
- GamePad sends input (buttons / touch / motion) back over the same link.

We replicate this with **WebRTC**:

- **Video track (SRTP)** = the "console → GamePad" pipe. Host renders, encodes,
  streams frames.
- **Data channel** = "GamePad → console" input. Small, low-latency.
- **Signaling handshake** (SDP/ICE swap via a code) = how the two peers find and
  connect to each other.

## Decisions locked in this session

| Question | Decision |
|---|---|
| Who renders frames? | **Host renders, phone is a dumb screen** (true Wii U model). |
| Video source | **Host = browser tab.** Grab frames with `canvas.captureStream()` (fallback `getDisplayMedia()`). No native code. |
| Network reach | **Same room / same WiFi only.** Direct host ICE candidates, **no TURN server**, near-zero latency. Internet play is out of scope for now. |
| What phone shows | **Mirror** the TV view (MVP). Distinct second-screen views come later, per-app. |
| Phone input | **Pointer + on-screen virtual buttons** (touch → cursor/tap, plus ABXY/dpad overlay for launched games). |

## Architecture (3 pieces)

### 1. Signaling — reuse existing `server/src/lobby.js` (more built than expected)
- It already has **4-letter room codes + host/client pairing** (exactly 2 peers)
  → that IS the GamePad pairing mechanism, already built. TV = host, phone = client.
- **The SDP/ICE relay already exists.** `lobby.js:286` handles a `signal` message
  type that forwards `payload.data` to the counterpart in the same lobby
  (`{ type:'signal', data, senderId }`). Server is already a dumb blob pipe. So no
  new `webrtc-signal` type is needed — reuse `signal`.
- Flow reuse: TV sends `create_lobby` → gets `lobby_created` + roomCode (show as
  code/QR). Phone sends `join_lobby` → `join_success` / host gets `player_joined`.
  Then both swap offer/answer/ICE over `signal`.
- **Wrinkle to resolve at build:** WS is JWT-gated (`lobby.js` rejects without a
  valid token, ~line 84). Phone joining by code needs a lightweight guest path —
  either mint a short-lived guest token on code-scan, or add a code-only join branch.
- **Also relevant:** the reconnect/stale-socket bug logged in `KNOWN_BUGS.md`
  affects this lobby code — fix it before leaning on it for the GamePad link, or a
  phone reconnect could tear down the TV's lobby.

### 2. TV / host (desktop browser)
- Create room → show **4-letter code + QR**.
- `canvas.captureStream(fps)` of the menu canvas → WebRTC video track.
  (`getDisplayMedia()` fallback if the menu isn't a single canvas.)
- `RTCPeerConnection`: add video track, open an `input` data channel, create offer.
- Receive input on the data channel → inject **synthetic pointer/key events** into
  the menu (this is how phone input drives the host UI).

### 3. GamePad / client (phone browser)
- `/gamepad` page. QR encodes this URL + room code → auto-join.
- `ontrack` → fullscreen `<video>`.
- Overlay on the video: a touch layer (touch → normalized 0..1 coords) **plus
  virtual buttons** (ABXY / dpad) shown per-app.
- Send input JSON over the data channel.

## Input protocol (data channel, JSON)

Normalized coords so any resolution maps cleanly:

```
{ "t": "ptr", "x": 0.42, "y": 0.88, "down": true }   // touch / cursor
{ "t": "btn", "id": "A", "down": true }               // virtual button
```

## Data flow

- **Signaling:** phone enters code → WS → host. Host offer → WS relay → phone.
  Phone answer + ICE → WS relay → host. ICE trickle relayed both ways.
- **Media:** host canvas → browser encoder (VP8/H264) → SRTP → phone `<video>`.
  One-way.
- **Input:** phone → data channel → host → synthetic events.
- Same-LAN → local-IP ICE candidates connect directly. STUN optional, **no TURN**.

## Error handling (sketch)

- Invalid code / room full → reject message to phone.
- Peer disconnect → phone shows "reconnect"; host frees the GamePad slot.
- ICE fail → surface "can't connect — same WiFi?" (no TURN fallback exists).
- `captureStream` / WebRTC unsupported → clear fallback message.

## Out of scope (for later)

- Distinct second-screen views (map / inventory / off-TV play) per-app.
- Internet play (STUN + self-hosted TURN).
- Audio to the GamePad (easy add: attach an audio track; MVP uses TV speakers).
- Motion / gyro input.

## Rough build order (when we pick this up)

1. Add `webrtc-signal` relay + guest-join to `lobby.js`.
2. Host module: room code/QR + `captureStream` + offer + input injection.
3. GamePad page: join + `<video>` + touch/button overlay + input send.
4. Test with two browsers on the same LAN (desktop + real phone).
