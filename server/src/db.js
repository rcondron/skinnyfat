const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new Database(path.join(DATA_DIR, 'keys.db'));
db.pragma('journal_mode = WAL');

db.exec(`
  CREATE TABLE IF NOT EXISTS api_keys (
    key TEXT PRIMARY KEY,
    ip TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
`);

const insertKeyStmt = db.prepare(
  'INSERT INTO api_keys (key, ip, created_at) VALUES (?, ?, ?)'
);
const findKeyStmt = db.prepare(
  'SELECT key, ip, created_at FROM api_keys WHERE key = ?'
);

function insertKey(key, ip) {
  insertKeyStmt.run(key, ip, Date.now());
}

function findKey(key) {
  return findKeyStmt.get(key);
}

module.exports = { insertKey, findKey };
