/**
 * stats.mjs — 발행한 쇼츠의 성과 수집
 *
 * 규격을 만들 때 남의 계정 조회수를 근거로 삼았습니다(§3-D).
 * 정작 우리 콘텐츠 성과가 어디에도 안 쌓이면 그 규격을 갱신할 수가 없습니다.
 * 이 파일이 그 고리를 잇습니다 — 수집해서 저장하고, 대본 프롬프트에 돌려줍니다.
 *
 * 실행:
 *   node src/stats.mjs            # published 인 것 전부 갱신
 *   node src/stats.mjs --top      # 성과 상위 목록만 출력 (수집 없이)
 *
 * 유튜브만 수집합니다. 인스타는 Graph API 권한이 따로 필요해서 나중에 붙입니다.
 * 토큰이 없으면 조용히 건너뛰고, 무엇이 없는지 알려줍니다.
 */
import 'dotenv/config';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import db from './db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TOKEN_PATH = path.resolve(__dirname, '..', 'google-token.json');

/* 별도 테이블에 쌓습니다. 같은 영상을 여러 번 재면 시계열이 되므로
   "올리고 하루 뒤 / 일주일 뒤" 를 비교할 수 있습니다. */
db.exec(`
  CREATE TABLE IF NOT EXISTS stats (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    short_id   INTEGER NOT NULL,
    platform   TEXT NOT NULL,
    views      INTEGER,
    likes      INTEGER,
    comments   INTEGER,
    checked_at TEXT DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_stats_short ON stats(short_id);
`);

/** 각 쇼츠의 가장 최근 수치 (없으면 빠짐) */
export function latestStats() {
  return db.prepare(`
    SELECT s.short_id, s.platform, s.views, s.likes, s.comments, s.checked_at
    FROM stats s
    JOIN (SELECT short_id, MAX(id) AS mx FROM stats GROUP BY short_id) t
      ON s.id = t.mx
  `).all();
}

/**
 * 성과 상위 목록. 대본 프롬프트에 넣어 "먹힌 것" 을 학습시킵니다.
 * 조회수가 없거나 표본이 적으면 빈 배열을 돌려줍니다 —
 * 근거 없는 걸 근거처럼 쓰지 않기 위해서입니다.
 */
export function topPerformers(limit = 5, minSamples = 3) {
  let rows = [];
  try {
    rows = db.prepare(`
      SELECT sh.title, sh.cta_type AS account, st.views
      FROM stats st
      JOIN (SELECT short_id, MAX(id) AS mx FROM stats GROUP BY short_id) t ON st.id = t.mx
      JOIN shorts sh ON sh.id = st.short_id
      WHERE st.views IS NOT NULL
      ORDER BY st.views DESC LIMIT ?
    `).all(limit);
  } catch { return []; }
  return rows.length >= minSamples ? rows : [];
}

async function collect() {
  const targets = db.prepare("SELECT id, youtube_id FROM shorts WHERE status='published' AND youtube_id IS NOT NULL").all();
  if (!targets.length) { console.log('[Stats] 발행된 쇼츠가 없습니다.'); return; }

  if (!fs.existsSync(TOKEN_PATH)) {
    console.log(`[Stats] 유튜브 토큰이 없습니다: ${TOKEN_PATH}`);
    console.log('        npm run auth:youtube 로 먼저 인증하세요.');
    return;
  }

  const { google } = await import('googleapis');
  const auth = new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID, process.env.GOOGLE_CLIENT_SECRET,
    process.env.GOOGLE_REDIRECT_URI || 'http://localhost:3456/oauth2callback');
  auth.setCredentials(JSON.parse(fs.readFileSync(TOKEN_PATH, 'utf-8')));
  const youtube = google.youtube({ version: 'v3', auth });

  const ins = db.prepare('INSERT INTO stats (short_id, platform, views, likes, comments) VALUES (?,?,?,?,?)');
  let n = 0;

  // 한 번에 50개까지 조회할 수 있습니다
  for (let i = 0; i < targets.length; i += 50) {
    const batch = targets.slice(i, i + 50);
    const res = await youtube.videos.list({ part: ['statistics'], id: batch.map(t => t.youtube_id) });
    for (const v of res.data.items || []) {
      const t = batch.find(x => x.youtube_id === v.id);
      if (!t) continue;
      const s = v.statistics || {};
      ins.run(t.id, 'youtube', Number(s.viewCount ?? 0), Number(s.likeCount ?? 0), Number(s.commentCount ?? 0));
      n++;
      console.log(`  #${t.id} 조회 ${s.viewCount ?? '?'} · 좋아요 ${s.likeCount ?? '?'}`);
    }
  }
  console.log(`[Stats] ${n}건 기록`);
}

// argv[1] 은 다른 모듈이 import 하거나 node -e 로 부를 때 없을 수 있습니다.
if (process.argv[1]?.endsWith('stats.mjs')) {
  if (process.argv.includes('--top')) {
    const top = topPerformers(10, 1);
    if (!top.length) console.log('아직 쌓인 성과가 없습니다. 발행 후 node src/stats.mjs 를 돌리세요.');
    top.forEach((r, i) => console.log(`${i + 1}. ${r.views.toLocaleString()}회 — ${r.title} (${r.account})`));
  } else {
    collect().catch(e => { console.error(e.message); process.exit(1); });
  }
}
