const path = require('path');
const fs = require('fs');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const dbPath = path.join(DATA_DIR, 'keys.db');

// sql.js is a pure-JS SQLite (WASM-based, no native compilation needed)
const initSqlJs = require('sql.js');
let db = null;

async function initialize() {
  const SQL = await initSqlJs();

  // Load existing DB from disk if present
  if (fs.existsSync(dbPath)) {
    const fileBuffer = fs.readFileSync(dbPath);
    db = new SQL.Database(fileBuffer);
  } else {
    db = new SQL.Database();
  }

  db.run(`
    CREATE TABLE IF NOT EXISTS api_keys (
      key TEXT PRIMARY KEY,
      ip TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);

  // Auto-save on changes
  save();
  console.log(`SQLite database initialized at ${dbPath}`);
}

function save() {
  if (!db) return;
  const data = db.export();
  const buffer = Buffer.from(data);
  fs.writeFileSync(dbPath, buffer);
}

function insertKey(key, ip) {
  if (!db) throw new Error('Database not initialized');
  db.run('INSERT INTO api_keys (key, ip, created_at) VALUES (?, ?, ?)', [key, ip, Date.now()]);
  save();
}

function findKey(key) {
  if (!db) throw new Error('Database not initialized');
  const stmt = db.prepare('SELECT key, ip, created_at FROM api_keys WHERE key = ?');
  stmt.bind([key]);
  if (stmt.step()) {
    const row = stmt.getAsObject();
    stmt.free();
    return row;
  }
  stmt.free();
  return undefined;
}

module.exports = { initialize, insertKey, findKey };