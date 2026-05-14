# Chat Bridge

A small web app + Chrome extension that lets you "share" a browser tab
behind an API key so any external client with that key can read and inject
chat messages over a WebSocket.

## Layout

```
server/      Node + Express + ws + SQLite. REST API and WebSocket relay.
extension/   Manifest V3 Chrome extension.
examples/    Small monitor client.
```

## Server

```bash
cd server
npm install
npm start    # listens on :3000
```

Endpoints (full docs at `/`):

- `GET /getkey`   — mints an API key, stores `(key, ip, created_at)`.
- `POST /checkkey` — `{ "key": "..." }` → `{ "exists": true|false }`.
- `WS /ws?key=<key>&role=<provider|monitor>` — see below.

Only one `provider` (the extension) may be connected per key; monitors are
unlimited. Provider messages fan out to monitors; monitor messages are
forwarded to the provider.

## Chrome extension

1. Load `extension/` as an unpacked extension at `chrome://extensions`.
2. Open the popup, click the gear, and set the server URL (default
   `http://localhost:3000`).
3. From the popup, "Generate new key" or "Add existing key", then click
   "Share tab" on the key while the chat tab is active.

Removing a key is final — the popup asks for confirmation.

## Monitor example

```bash
node examples/monitor.js ws://localhost:3000/ws KEY
```

The monitor prints inbound messages and, on startup, sends one injected
test message into the shared tab.
