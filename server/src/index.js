const http = require('http');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { WebSocketServer } = require('ws');
const db = require('./db');
const { attachBridge, getRoom } = require('./bridge');

const PORT = parseInt(process.env.PORT || '3000', 10);
const REQUEST_TIMEOUT_MS = parseInt(process.env.REQUEST_TIMEOUT_MS || '180000', 10);
const MAX_BODY_SIZE = parseInt(process.env.MAX_BODY_SIZE || '50mb', 10);

const app = express();
app.set('trust proxy', true);
// Large body limit for multimodal responses (base64 images can be big)
app.use(express.json({ limit: MAX_BODY_SIZE }));
app.use(express.urlencoded({ limit: MAX_BODY_SIZE, extended: true }));

function clientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length > 0) {
    return forwarded.split(',')[0].trim();
  }
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

function generateKey() {
  return crypto.randomBytes(24).toString('base64url');
}

const { insertKey, findKey } = db;

app.get('/getkey', (req, res) => {
  const ip = clientIp(req);
  let key;
  for (let i = 0; i < 5; i++) {
    const candidate = generateKey();
    try {
      insertKey(candidate, ip);
      key = candidate;
      break;
    } catch (err) {
      if (err && err.code === 'SQLITE_CONSTRAINT_PRIMARYKEY') continue;
      throw err;
    }
  }
  if (!key) {
    return res.status(500).json({ error: 'could_not_generate_key' });
  }
  res.json({ key, ip });
});

app.post('/checkkey', (req, res) => {
  const key = req.body && req.body.key;
  if (typeof key !== 'string' || key.length === 0) {
    return res.status(400).json({ error: 'missing_key', exists: false });
  }
  const record = findKey(key);
  res.json({ exists: !!record });
});

// ── OpenAI-compatible endpoints ──────────────────────────────────────

const PENDING_REQUESTS = new Map();

function authenticate(req) {
  const authHeader = req.headers['authorization'] || '';
  const bearer = authHeader.replace(/^Bearer\s+/i, '');
  const apiKeyHeader = req.headers['x-api-key'] || '';
  const bodyKey = req.body?.key || '';
  const key = bearer || apiKeyHeader || bodyKey;
  if (!key) return null;
  const record = findKey(key);
  if (!record) return null;
  return key;
}

// POST /v1/chat/completions
app.post('/v1/chat/completions', async (req, res) => {
  const apiKey = authenticate(req);
  if (!apiKey) {
    return res.status(401).json({ error: { message: 'Invalid or missing API key', type: 'authentication_error' } });
  }

  const { messages, stream, model } = req.body;
  if (!Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ error: { message: 'messages is required and must be a non-empty array', type: 'invalid_request_error' } });
  }

  const room = getRoom(apiKey);
  if (!room || !room.provider || room.provider.readyState !== 1) {
    return res.status(503).json({ error: { message: 'No browser tab connected for this key. Open the extension and share a tab first.', type: 'provider_offline' } });
  }

  // Build the prompt payload to inject into the tab
  // Support multimodal: messages can have content as string or array of parts
  const lastMessage = messages[messages.length - 1];
  const promptContent = lastMessage.content;

  // Extract text and any image URLs for the tab
  let textPrompt = '';
  let imageUrls = [];
  if (typeof promptContent === 'string') {
    textPrompt = promptContent;
  } else if (Array.isArray(promptContent)) {
    for (const part of promptContent) {
      if (part.type === 'text') textPrompt += part.text + '\n';
      if (part.type === 'image_url' && part.image_url?.url) imageUrls.push(part.image_url.url);
    }
    textPrompt = textPrompt.trim();
  }

  if (!textPrompt && imageUrls.length === 0) {
    return res.status(400).json({ error: { message: 'No text or image content in the last message', type: 'invalid_request_error' } });
  }

  const requestId = crypto.randomBytes(16).toString('hex');
  const modelId = model || 'skinnyfat';

  // ── Streaming ──
  if (stream) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
    });

    const streamId = requestId;
    // Send initial role chunk
    res.write(`data: ${JSON.stringify({ id: streamId, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: modelId, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] })}\n\n`);

    let settled = false;
    const resolveStream = (result) => {
      if (settled) return;
      settled = true;
      const content = result.choices?.[0]?.message?.content;
      // content can be a string or array of parts
      if (typeof content === 'string') {
        if (content) {
          res.write(`data: ${JSON.stringify({ id: streamId, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: modelId, choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`);
        }
      } else if (Array.isArray(content)) {
        for (const part of content) {
          if (part.type === 'text' && part.text) {
            res.write(`data: ${JSON.stringify({ id: streamId, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: modelId, choices: [{ index: 0, delta: { content: part.text }, finish_reason: null }] })}\n\n`);
          } else if (part.type === 'image_url') {
            // Send image as a content part — clients can handle it
            res.write(`data: ${JSON.stringify({ id: streamId, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: modelId, choices: [{ index: 0, delta: { content: `[Image: ${part.image_url?.url?.substring(0, 80)}...]` }, finish_reason: null }] })}\n\n`);
          }
        }
      }
      res.write(`data: ${JSON.stringify({ id: streamId, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: modelId, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    };

    const rejectStream = (err) => {
      if (settled) return;
      settled = true;
      res.write(`data: ${JSON.stringify({ id: streamId, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: modelId, choices: [{ index: 0, delta: { content: `[Error] ${err.message || err}` }, finish_reason: 'stop' }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    };

    const timer = setTimeout(() => {
      PENDING_REQUESTS.delete(requestId);
      rejectStream(new Error('Request timed out waiting for browser response'));
    }, REQUEST_TIMEOUT_MS);

    PENDING_REQUESTS.set(requestId, { resolve: resolveStream, reject: rejectStream, timer, stream: true });

    // Send prompt to the provider (extension)
    room.provider.send(JSON.stringify({
      type: 'api.prompt',
      requestId,
      role: lastMessage.role || 'user',
      content: textPrompt,
      imageUrls,
      messages,
    }));

    req.on('close', () => {
      const pending = PENDING_REQUESTS.get(requestId);
      if (pending) { clearTimeout(pending.timer); PENDING_REQUESTS.delete(requestId); }
    });
    return;
  }

  // ── Non-streaming ──
  const resolveRequest = (result) => {
    const response = {
      id: `chatcmpl-${requestId}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: modelId,
      choices: [{
        index: 0,
        message: {
          role: 'assistant',
          content: result.choices?.[0]?.message?.content || result.text || result.content || '',
        },
        finish_reason: 'stop',
      }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    };
    res.json(response);
  };

  const rejectRequest = (err) => {
    res.status(504).json({ error: { message: err.message || 'Request timed out or failed', type: 'upstream_error' } });
  };

  const timer = setTimeout(() => {
    PENDING_REQUESTS.delete(requestId);
    rejectRequest(new Error('Request timed out waiting for browser response'));
  }, REQUEST_TIMEOUT_MS);

  PENDING_REQUESTS.set(requestId, { resolve: resolveRequest, reject: rejectRequest, timer, stream: false });

  // Send prompt to the provider (extension)
  room.provider.send(JSON.stringify({
    type: 'api.prompt',
    requestId,
    role: lastMessage.role || 'user',
    content: textPrompt,
    imageUrls,
    messages,
  }));

  req.on('close', () => {
    const pending = PENDING_REQUESTS.get(requestId);
    if (pending) { clearTimeout(pending.timer); PENDING_REQUESTS.delete(requestId); }
  });
});

// POST /v1/images/generations — proxy for image generation requests
app.post('/v1/images/generations', async (req, res) => {
  const apiKey = authenticate(req);
  if (!apiKey) {
    return res.status(401).json({ error: { message: 'Invalid or missing API key', type: 'authentication_error' } });
  }

  const room = getRoom(apiKey);
  if (!room || !room.provider || room.provider.readyState !== 1) {
    return res.status(503).json({ error: { message: 'No browser tab connected for this key.', type: 'provider_offline' } });
  }

  const { prompt, model, n, size, response_format } = req.body;
  if (!prompt) {
    return res.status(400).json({ error: { message: 'prompt is required', type: 'invalid_request_error' } });
  }

  const requestId = crypto.randomBytes(16).toString('hex');

  // Route as an image-generation prompt
  const resolveRequest = (result) => {
    // Expect result.images = [{ url, b64_json, revised_prompt }] or result.choices
    const images = result.images || [];
    if (images.length === 0 && result.choices?.[0]?.message?.content) {
      // Fallback: extract images from chat completion response
      const content = result.choices[0].message.content;
      const imageParts = Array.isArray(content) ? content.filter(p => p.type === 'image_url') : [];
      const response = {
        created: Math.floor(Date.now() / 1000),
        data: imageParts.length > 0
          ? imageParts.map(p => ({ url: p.image_url?.url || '', revised_prompt: prompt }))
          : [{ url: '', revised_prompt: prompt, error: 'no_image_captured' }],
      };
      res.json(response);
      return;
    }
    res.json({ created: Math.floor(Date.now() / 1000), data: images });
  };

  const rejectRequest = (err) => {
    res.status(504).json({ error: { message: err.message || 'Request timed out', type: 'upstream_error' } });
  };

  const timer = setTimeout(() => {
    PENDING_REQUESTS.delete(requestId);
    rejectRequest(new Error('Image generation timed out'));
  }, REQUEST_TIMEOUT_MS);

  PENDING_REQUESTS.set(requestId, { resolve: resolveRequest, reject: rejectRequest, timer, stream: false });

  room.provider.send(JSON.stringify({
    type: 'api.prompt',
    requestId,
    role: 'user',
    content: prompt,
    mode: 'image_generation',
    n: n || 1,
    size: size || '1024x1024',
    response_format: response_format || 'url',
  }));

  req.on('close', () => {
    const pending = PENDING_REQUESTS.get(requestId);
    if (pending) { clearTimeout(pending.timer); PENDING_REQUESTS.delete(requestId); }
  });
});

// GET /v1/models
app.get('/v1/models', (req, res) => {
  res.json({
    object: 'list',
    data: [
      { id: 'skinnyfat', object: 'model', created: Math.floor(Date.now() / 1000), owned_by: 'skinnyfat' },
    ],
  });
});

app.use(express.static(path.join(__dirname, '..', 'public')));

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 100 * 1024 * 1024 }); // 100MB for big images
attachBridge(wss, PENDING_REQUESTS);

db.initialize().then(() => {
  server.listen(PORT, () => {
    console.log(`SkinnyFat server listening on http://localhost:${PORT}`);
    console.log(`Chat completions: POST /v1/chat/completions (Bearer <key>)`);
    console.log(`Image generation:  POST /v1/images/generations (Bearer <key>)`);
    console.log(`Models:            GET /v1/models`);
  });
}).catch((err) => {
  console.error('Failed to initialize database:', err);
  process.exit(1);
});

module.exports = { PENDING_REQUESTS };