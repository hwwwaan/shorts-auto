import Database from 'better-sqlite3';
import { fileURLToPath } from 'url';
import path from 'path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const db = new Database(path.join(__dirname, '..', 'shorts.db'));

db.pragma('journal_mode = WAL');

db.exec(`
  CREATE TABLE IF NOT EXISTS shorts (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    title          TEXT NOT NULL,
    topic          TEXT NOT NULL,
    cta_type       TEXT NOT NULL,
    script         TEXT NOT NULL,
    status         TEXT NOT NULL DEFAULT 'pending'
                   CHECK(status IN ('pending','approved','rendering','rendered','publishing','published','failed')),
    youtube_id     TEXT,
    instagram_id   TEXT,
    scheduled_date TEXT,
    error          TEXT,
    created_at     TEXT DEFAULT (datetime('now')),
    published_at   TEXT
  );

  CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`);

const seed = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
[
  ['publish_time',      '12:00'],
  ['auto_approve',      'false'],
  ['publish_youtube',   'true'],
  ['publish_instagram', 'true'],
].forEach(([k, v]) => seed.run(k, v));

export default db;
