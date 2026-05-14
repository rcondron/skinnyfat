const http = require('http');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { WebSocketServer } = require('ws');
const { insertKey, findKey } = require('./db');
const { attachBridge } = require('./bridge');

const PORT = parseInt(process.env.PORT || '3000', 10);

const app = express();
app.set('trust proxy', true);
app.use(express.json({ limit: '64kb' }));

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

app.use(express.static(path.join(__dirname, '..', 'public')));

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });
attachBridge(wss);

server.listen(PORT, () => {
  console.log(`Chat bridge server listening on http://localhost:${PORT}`);
});
