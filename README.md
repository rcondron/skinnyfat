# SkinnyFat

A browser extension + server that bridges AI chat websites (ChatGPT, Grok, Claude, Gemini) to an **OpenAI-compatible API**, letting any AI agent use those services — including **image, audio, video, and file generation** — through the user's existing logged-in browser session.

## How It Works

```
┌──────────────┐     REST API      ┌──────────────┐    WebSocket    ┌──────────────────┐
│  OpenClaw /  │ ◄──────────────► │   SkinnyFat   │ ◄────────────► │  Chrome Extension │
│  Hermes Agent│  /v1/chat/       │    Server      │                │  (content.js)    │
│              │  completions     │                │                │  • inject prompts │
│              │  /v1/images/     │                │                │  • capture text   │
│              │  generations     │                │                │  • capture images │
└──────────────┘                   └──────────────┘                │  • capture audio  │
                                                                  │  • capture video  │
                                                                  │  • capture files  │
                                                                  └───────┬──────────┘
                                                                          │
                                                                  ┌───────▼──────────┐
                                                                  │  ChatGPT / Grok  │
                                                                  │  Claude / Gemini  │
                                                                  │  (browser tab)    │
                                                                  └──────────────────┘
```

1. User installs the extension, generates an API key, and shares a browser tab (e.g. chatgpt.com)
2. User gives that API key to their OpenClaw/Hermes agent configuration
3. Agent sends requests through the OpenAI-compatible API
4. Extension injects prompts into the chat tab and captures all response types
5. Server returns responses as standard OpenAI format — text, images, audio, video, and files

## Multimodal Capabilities

| Feature | Support | How It Works |
|---------|---------|-------------|
| **Text chat** | ✅ All sites | Injects prompts, captures text responses |
| **Image generation** | ✅ ChatGPT (DALL-E), Grok, Claude | Captures generated images as base64 |
| **Image input** | ✅ All sites | Uploads images via file input / drag-drop |
| **Audio generation** | ✅ Where available | Captures audio elements and blob URLs |
| **Video generation** | ✅ Where available | Captures video elements and blob URLs |
| **File downloads** | ✅ All sites | Captures download links and file attachments |
| **SVG diagrams** | ✅ All sites | Serializes inline SVGs |
| **Canvas renders** | ✅ All sites | Captures canvas elements as PNG |

### Multimodal Response Format

When the AI generates media, responses use OpenAI's content-parts format:

```json
{
  "choices": [{
    "message": {
      "role": "assistant",
      "content": [
        { "type": "text", "text": "Here's the image you requested:" },
        { "type": "image_url", "image_url": { "url": "data:image/png;base64,..." } },
        { "type": "audio", "audio": { "url": "data:audio/mpeg;base64,..." } },
        { "type": "video", "video": { "url": "data:video/mp4;base64,..." } },
        { "type": "file", "file": { "url": "data:...", "filename": "output.py" } }
      ]
    }
  }]
}
```

Text-only responses return `content` as a plain string for backward compatibility.

## Quick Start

### Server

```bash
cd server
npm install
npm start  # listens on :3000
```

### Extension

1. Open `chrome://extensions`, enable Developer Mode
2. Load `extension/` as an unpacked extension
3. Click the extension popup → gear icon → set server URL (default: `http://localhost:3000`)
4. Click "Generate new key"
5. Navigate to a chat site (chatgpt.com, grok.com, claude.ai), create a new chat
6. Click "Share tab" on the key

### Agent Configuration

Use the SkinnyFat server as an OpenAI-compatible provider:

```yaml
# OpenClaw config example
models:
  providers:
    skinnyfat:
      baseUrl: "http://localhost:3000/v1"
      api: openai-completions
      apiKey: "<your-key>"
      models:
        - id: skinnyfat
          name: SkinnyFat Bridge
```

Or via curl:

```bash
# Text chat
curl -X POST http://localhost:3000/v1/chat/completions \
  -H "Authorization: Bearer <key>" \
  -H "Content-Type: application/json" \
  -d '{"model":"skinnyfat","messages":[{"role":"user","content":"Hello!"}]}'

# Image generation
curl -X POST http://localhost:3000/v1/images/generations \
  -H "Authorization: Bearer <key>" \
  -H "Content-Type: application/json" \
  -d '{"prompt":"A cat wearing a top hat"}'

# Multimodal input (send image for analysis)
curl -X POST http://localhost:3000/v1/chat/completions \
  -H "Authorization: Bearer <key>" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "skinnyfat",
    "messages": [{
      "role": "user",
      "content": [
        {"type": "text", "text": "What is in this image?"},
        {"type": "image_url", "image_url": {"url": "data:image/png;base64,..."}}
      ]
    }]
  }'

# Streaming
curl -X POST http://localhost:3000/v1/chat/completions \
  -H "Authorization: Bearer <key>" \
  -H "Content-Type: application/json" \
  -d '{"model":"skinnyfat","messages":[{"role":"user","content":"Write a poem"}],"stream":true}'
```

## API Endpoints

| Endpoint | Method | Description |
|---|---|---|
| `/v1/chat/completions` | POST | OpenAI-compatible chat completions (text + multimodal) |
| `/v1/images/generations` | POST | OpenAI-compatible image generation |
| `/v1/models` | GET | List available models |
| `/getkey` | GET | Generate a new API key |
| `/checkkey` | POST | Verify an API key exists |
| `/ws` | WS | WebSocket relay (extension ↔ server) |

## Supported Sites

| Site | Text | Images | Audio | Video | Files |
|------|------|--------|-------|-------|-------|
| ChatGPT (chatgpt.com) | ✅ | ✅ DALL-E | ✅ | ✅ | ✅ |
| Grok (grok.com) | ✅ | ✅ | ✅ | ✅ | ✅ |
| Claude (claude.ai) | ✅ | ✅ | ✅ | ✅ | ✅ |
| Gemini (gemini.google.com) | ✅ | ✅ | ✅ | ✅ | ✅ |
| Any chat interface | ✅ | ✅ | ✅ | ✅ | ✅ |

## Smart Features

- **Site detection**: Auto-adapts selectors for ChatGPT, Claude, Grok, Gemini
- **Streaming detection**: Waits for the AI to finish generating before capturing
- **Response settling**: Buffers responses and waits for content to stop changing
- **Media deduplication**: Tracks seen media to avoid duplicates
- **File upload**: Supports image/file input via file input, drag-drop, or clipboard

## Architecture

- **server/** — Node + Express + ws + SQLite (sql.js). REST API and WebSocket relay.
- **extension/** — Manifest V3 Chrome extension. Site-aware prompt injection and multimodal capture.
- **examples/** — Monitor client for testing.

## Configuration

| Env Var | Default | Description |
|---|---|---|
| `PORT` | 3000 | Server listen port |
| `DATA_DIR` | `./data` | SQLite database directory |
| `REQUEST_TIMEOUT_MS` | 180000 | Max wait time for browser AI response (3 min) |
| `MAX_BODY_SIZE` | 50mb | Max request body size (for base64 media) |

## License

MIT