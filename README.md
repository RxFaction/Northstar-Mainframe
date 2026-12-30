# Project Northstar

Self-hostable P2P live streaming with WebRTC + WebSocket signaling. Zero CDN. Community-first.

> **Beta status:** Northstar currently provides one global, single-streamer broadcast for trusted self-hosting. User authentication, TURN relay support, and public-service hardening remain roadmap work.

<p align="center">
  <img width="438" alt="Animated Northstar logo" src="docs/assets/northstar-logo.gif" />
</p>

## Screenshots

![Northstar live desktop interface](docs/assets/screenshots/desktop-live.png)

## v1.2 Highlights
- **Modular client architecture:** Split the browser client from a single monolithic HTML file into dedicated modules under `Northstar/client/` (`styles.css`, `ui.js`, `ice-candidates.js`, `quality-controller.js`, `peer-manager.js`, `lifecycle.js`, and `signaling.js`).

- **Refined UI & branding:** Zero-asset inline SVG Dark Glass Emblem logo (crisp crystal star without the white center flare), bold topbar wordmark, clean non-pill controls, flat unboxed chat lines with color-coded senders, settings gear/panel anchored inside the stream window, hidden idle `LIVE` badge, and clear empty-state messages.
- **Viewer display names:** Clicking **Join as Viewer** prompts for a display name (sanitized server-side, up to 24 characters) to differentiate viewers in chat. Viewers can click their name in the chat header to update it anytime, while streamers appear with a `HOST` badge.
- **Viewer playback controls:** Frosted-glass control bar (Mute, Volume slider, Picture-in-Picture, Fullscreen with iOS fallback) plus a centered `Click to play` overlay when browsers block autoplay.
- **Mixed screen + mic audio:** When both system/tab audio and microphone commentary are captured, Northstar mixes them on the streamer via the Web Audio API into a single outbound track per viewer.
- **Hardened signaling server:** Plain-object message validation, `Origin` check against cross-site WebSocket hijacking (`ALLOWED_ORIGINS` supported for reverse proxies), `64 KB` payload cap, chat length/rate limits, role allowlist, `30s` `ping`/`pong` heartbeat, and role-scoped signaling relays.
- **Streamer slot lock:** While one streamer is live, other clients trying to go live receive `streamer-busy` instead of silently hijacking the broadcast. The slot frees immediately on stop, disconnect, or heartbeat timeout.
- **WebRTC resilience:** Automatic WebSocket reconnection with exponential backoff, per-peer ICE buffering with retired-generation pruning and FIFO eviction, serialized offer creation with dual generation IDs (`connectionId` / `negotiationId`), backed-off ICE restart recovery (capped at 5 attempts), and per-viewer adaptive quality.
- **Built-in tests:** Zero-dependency `node:test` regression suite covering server signaling and client WebRTC/lifecycle logic (`npm test`).

## Features

- High-quality live streaming over LAN and compatible WAN paths.
- Peer-to-peer WebRTC media with no CDN or media relay.
- Designed for small broadcasts of up to 10 concurrent viewers; actual capacity depends on host upload bandwidth, encoder performance, and viewer paths.
- All-in-one HTTP(S) and WebSocket signaling server with in-memory static caching and graceful shutdown.
- Real-time ephemeral chat with viewer display names, color-coded senders, offline send protection, and rate limiting.
- Selectable `1080p60`, `720p60`, and `720p30` streaming presets.
- Codec preference toggle (`Auto`, `VP9`, or `H.264`).
- Per-viewer ICE recovery and adaptive quality.
- Responsive desktop and mobile UI with safe-area padding and keyboard-aware chat.

## How It Works

- **Server (`Northstar/server/index.js`):** Serves the allowlisted browser client on port `3000` by default, assigns client IDs, enforces signaling rules, and relays offers, answers, ICE candidates, and chat.
- **Client (`Northstar/index.html` & `Northstar/client/`):** Captures the stream with `getDisplayMedia()` (plus optional `getUserMedia()` mic audio), mixes audio when both sources exist, creates WebRTC peer connections, and owns recovery, playback controls, and quality adaptation.
- **Single global session:** Northstar intentionally has no rooms. One active streamer publishes directly to every viewer through a separate peer connection.

Media never passes through the Node.js server. See [Architecture](docs/ARCHITECTURE.md) for the signaling protocol, recovery model, lifecycle invariants, and planned module boundaries.

## Setup (Windows 11)

1. Clone [this repository](https://github.com/RxFaction/Northstar-Mainframe.git) or download the latest release.
2. Install Node.js 18+ and verify `node -v` works.
3. Install server dependencies:

   ```powershell
   cd .\Northstar\server
   npm.cmd install
   ```

## Setup (macOS)

1. Clone [this repository](https://github.com/RxFaction/Northstar-Mainframe.git) or download the latest release.
2. Install Node.js 18+ and verify `node -v` works.
3. Install server dependencies:

   ```bash
   cd ./Northstar/server
   npm install
   ```

## One-time HTTPS setup

Every Northstar installation should generate its own certificate and private key. Never reuse or commit another host's private key. The generated `Northstar/server/certs/` directory is excluded by `.gitignore`.

From `Northstar/server`, run:

```powershell
npm run setup:https
```

If Windows PowerShell blocks `npm.ps1` because of its execution policy, use `npm.cmd run setup:https` instead.

The assistant lists detected IPv4 addresses (excluding `169.254.x.x` link-local addresses) and asks which address viewers will use. Choose the Northstar host computer's private LAN address (usually `192.168.x.x` or `10.x.x.x`), not a viewer's address. It finds OpenSSL, generates a unique certificate with Subject Alternative Names, verifies the result, and confirms that the private key is protected by `.gitignore` when run inside a Git clone.

Git for Windows includes a compatible copy of OpenSSL. On macOS, install OpenSSL first if needed. For non-interactive setup, pass the address directly:

```powershell
npm run setup:https -- --ip 192.168.1.50
```

To rotate an existing local certificate, add `--force`:

```powershell
npm run setup:https -- --ip 192.168.1.50 --force
```

If the host's LAN address changes, regenerate the certificate or reserve a stable address in your router. Self-signed certificates produce a browser warning until trusted. For a public deployment, use a domain and a certificate from a trusted certificate authority instead. To use certificates stored elsewhere, set `SSL_KEY` and `SSL_CERT`.

## Startup

From `Northstar/server`, start Northstar with `npm.cmd start` on Windows or `npm start` on macOS. The launcher automatically uses HTTPS when both local certificate files exist and prints the exact URLs to open (skipping `169.254.x.x` link-local addresses).

- Require HTTPS: `npm run start:https`
- Force HTTP: `npm run start:http`
- Custom port: `npm start -- --port 8080`

On Windows, substitute `npm.cmd` if PowerShell blocks `npm.ps1`. Accept the self-signed certificate on first visit when using HTTPS. On another LAN device, open the printed URL containing the Northstar host's LAN address.

### Using Northstar

- Click **Go Live** on the streaming device, or **Join as Viewer** on any receiving device and enter a display name for chat (click your name in the chat header anytime to change it).
- Allow the browser's screen and optional microphone capture prompts.
- Open the gear icon in the bottom-right of the stream window to pick a quality preset (`720p60` default, `1080p60`, or `720p30`).
- Choose **Smoother Motion** to protect frame rate or **Sharper Text** to protect resolution when bandwidth drops.
- **Auto** is the safest codec default. **VP9** often produces sharper text, while **H.264** usually lowers CPU load with hardware encoding across multiple viewers. Restart the stream after changing codec.
- Viewers get **Mute**, **Volume**, **Picture-in-Picture** (where supported), and **Fullscreen** controls in the bottom-left corner of the stream window.
- Viewers can refresh or reconnect mid-stream; the streamer automatically creates a fresh connection.
- Use **Stop** or the browser's native **Stop sharing** control to release all media tracks, audio contexts, and peer connections.

## Testing

From `Northstar/server`, run the built-in zero-dependency `node:test` suite:

```powershell
npm.cmd test
```

On macOS/Linux, run `npm test`. It covers HTTP allowlist rules, malformed/primitive message handling, `Origin` and payload caps, chat validation/rate limiting, role-scoped signaling, streamer slot locking, WebSocket reconnection, audio mixing, ICE candidate pruning, backoff logic, and viewer playback UX states.

## Network expectations

- Northstar creates one direct video sender per viewer. Upload bandwidth and browser encoding work grow approximately linearly with viewer count.
- At preset ceilings, three viewers may request up to roughly 21 Mbps at `720p60` or 36 Mbps at `1080p60`, plus audio and transport overhead. Per-viewer adaptation lowers those ceilings when WebRTC reports congestion.
- Northstar currently uses STUN without TURN. Restrictive NAT or firewall combinations can prevent WAN media even when the web page and signaling socket are reachable.
- For initial WAN testing, use `720p60` and add viewers one at a time while observing streamer CPU/GPU usage (or `chrome://webrtc-internals`) and upload bandwidth.

## Configuration

| Setting | Default | Purpose |
| --- | --- | --- |
| `PORT` / `--port` | `3000` | HTTP(S) and WebSocket listening port |
| `USE_HTTPS` | Launcher-controlled | Set to `1` or `true` when running `server/index.js` directly with TLS |
| `SSL_KEY` | `Northstar/server/certs/key.pem` | Optional private-key path override |
| `SSL_CERT` | `Northstar/server/certs/cert.pem` | Optional certificate path override |
| `ALLOWED_ORIGINS` | Empty (same-host check) | Optional comma-separated origins allowed for WebSocket upgrades behind a reverse proxy |

`npm start` accepts `--https`, `--http`, and `--port <number>`. Run `npm start -- --help` for launcher details and `npm run setup:https -- --help` for certificate options.

## Security scope

- Static serving exposes only `/`, `/index.html`, and the allowlisted `/client/` assets; server source, package files, setup scripts, tests, and TLS material are not web-accessible.
- WebSocket upgrades validate `Origin`, cap payloads at `64 KB`, validate message envelopes and chat lengths, rate-limit chat (`10` messages / `5s`), lock the active streamer slot, and restrict SDP/ICE relay strictly between the active streamer and viewers.
- Local private keys are ignored by Git.
- Northstar still has no user authentication or `STREAM_KEY` enforcement yet, so treat the Beta as a trusted private deployment until authentication is added. Use a domain and trusted certificate rather than a self-signed certificate for a public deployment.

## Roadmap

- Optional `STREAM_KEY` / user authentication and access control.
- Env-configured TURN relay for restrictive WAN paths.
- Enable strict CSP headers.
- Connection diagnostics HUD (codec, FPS, bitrate, RTT, `qualityLimitationReason`).
- Public deployment with trusted HTTPS and enforced Secure WebSockets.
- Persistent chat, authenticated accounts, and community features.

## Troubleshooting

- **No screen-share prompt on a remote device:** HTTPS is required for `getDisplayMedia()`. Run `npm run setup:https`, restart with `npm start`, and open the printed `https://` address.
- **No screen-share prompt on iOS Safari/Chrome:** Mobile iOS browsers do not support `getDisplayMedia()`. Use a desktop browser to broadcast and iOS to view.
- **"Another streamer is already live":** Only one streamer can broadcast at a time. Wait for the active streamer to click **Stop** or close their tab (or for the `30s` heartbeat to clear a dead socket).
- **"OpenSSL was not found":** Install OpenSSL or Git for Windows, or set `OPENSSL` to the executable path before running `npm run setup:https`.
- **"Failed to read SSL key/cert":** Run `npm run setup:https` from `Northstar/server`, or set `SSL_KEY` and `SSL_CERT` to existing certificate paths.
- **Can't connect from another device on LAN:** Confirm both devices are on the same network, the IP is correct, and port `3000` is allowed through the firewall.
- **Page and chat work over WAN, but video does not:** Signaling works, but direct ICE connectivity failed (after 5 backed-off retries Northstar notifies the viewer). A TURN server may be required.
- **Viewer sees black video or no audio:** Make sure the streamer clicked **Go Live** and granted screen and optional microphone permissions. If autoplay was blocked, click the centered **Click to play** button.
- **One viewer stutters while others remain smooth:** That viewer's route is adapting independently. Compare packet loss, RTT, browser, and Wi-Fi conditions on that device.
- **Every viewer stutters at once:** Check streamer CPU/GPU usage (or `chrome://webrtc-internals` `qualityLimitationReason`), try **H.264** and **Smoother Motion**, and verify total host upload bandwidth.
