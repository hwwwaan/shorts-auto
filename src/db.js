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

  /* 뉴스 원장 (2026-08-03 추가).
     한 기사를 두 번 쓰지 않는 것이 핵심이라 hash 에 UNIQUE 를 건다.
     hash = 정규화한 제목 + 링크. 같은 기사가 여러 출처로 들어와도 한 번만 남는다.
     used_by 가 NULL 인 것만 쇼츠 소재로 뽑는다. */
  CREATE TABLE IF NOT EXISTS news (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    account      TEXT NOT NULL,
    query        TEXT NOT NULL,
    source       TEXT NOT NULL,
    publisher    TEXT,
    title        TEXT NOT NULL,
    summary      TEXT,
    link         TEXT NOT NULL,
    published_at TEXT,
    hash         TEXT NOT NULL,
    used_by      INTEGER REFERENCES shorts(id),
    fetched_at   TEXT DEFAULT (datetime('now'))
  );

  /* 정리 결과를 담는 열 (2026-08-03).
     수집(fetch)과 정리(curate)를 나눈 이유: 수집은 매일 돌지만 정리 기준은 자주 바뀐다.
     기준이 바뀔 때마다 다시 받으면 API 를 헛되이 두드린다. */
  CREATE TABLE IF NOT EXISTS news_meta (
    news_id    INTEGER PRIMARY KEY REFERENCES news(id) ON DELETE CASCADE,
    clean_title TEXT,      -- 언론사 꼬리를 뗀 제목
    press      TEXT,       -- 제목에서 뽑은 언론사
    published_ts TEXT,     -- ISO 로 정규화한 발행시각 (정렬·나이 계산용)
    age_days   INTEGER,    -- 오늘 기준 며칠 지났나
    readable   INTEGER,    -- 1이면 원문 본문을 받을 수 있는 주소
    cluster    TEXT,       -- 같은 사건끼리 같은 값
    curated_at TEXT DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_meta_cluster ON news_meta (cluster);

  /* 자동 리서치 결과 (2026-08-03).
     brief 는 JSON — 같은 사건 기사 목록 + 받아온 원문 본문.
     대본 생성기가 제목 한 줄만 보고 상상으로 채우는 것을 막으려는 것이다. */
  CREATE TABLE IF NOT EXISTS news_brief (
    news_id INTEGER PRIMARY KEY REFERENCES news(id) ON DELETE CASCADE,
    brief   TEXT NOT NULL,
    sources INTEGER,
    chars   INTEGER,
    made_at TEXT
  );

  /* ★ UNIQUE 를 (account, hash) 로 둔다 (2026-08-03 고침).
     예전엔 hash 만 UNIQUE 였다. 그래서 **여러 계정이 같은 RSS 를 공유하면
     먼저 수집한 계정이 기사를 다 가져가고 뒤 계정은 굶었다** —
     실측: team-ai.kr 이 rss 로 받은 것이 1건뿐이었다(다른 계정은 130~220건).
     같은 뉴스를 두 계정이 각자 관점으로 쓰는 것은 정상이므로 계정별로 센다. */
  CREATE UNIQUE INDEX IF NOT EXISTS idx_news_acct_hash ON news (account, hash);

  CREATE INDEX IF NOT EXISTS idx_news_pick
    ON news (account, used_by, published_at DESC);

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
  ['use_news',          'true'],   // 스케줄러가 뉴스를 소재로 쓸지
].forEach(([k, v]) => seed.run(k, v));

export default db;
