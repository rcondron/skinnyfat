// Tiny example monitor client.
// Usage: node examples/monitor.js <wsBaseUrl> <key>
// Example: node examples/monitor.js ws://localhost:3000/ws KEY

const WebSocket = require('ws');

const [, , base, key] = process.argv;
if (!base || !key) {
  console.error('Usage: node examples/monitor.js <wsBaseUrl> <key>');
  process.exit(1);
}

const url = `${base}?key=${encodeURIComponent(key)}&role=monitor`;
const ws = new WebSocket(url);

ws.on('open', () => {
  console.error(`[monitor] connected to ${url}`);
  setTimeout(() => {
    ws.send(
      JSON.stringify({
        object: 'chat.completion',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'Hello from monitor' },
            finish_reason: 'stop',
          },
        ],
      })
    );
  }, 1000);
});
ws.on('message', (raw) => {
  try {
    console.log(JSON.parse(raw.toString()));
  } catch (_) {
    console.log(raw.toString());
  }
});
ws.on('close', (code, reason) => {
  console.error(`[monitor] closed code=${code} reason=${reason}`);
});
ws.on('error', (err) => {
  console.error('[monitor] error', err.message);
});
