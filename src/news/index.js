import 'dotenv/config';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import db from '../db.js';
import { newsHash } from './parse.js';
import { googleNews, directFeed, naverNews, isNetError } from './sources.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CONF = path.join(ROOT, 'news-queries.json');

export function loadQueries() {
  const raw = JSON.parse(readFileSync(CONF, 'utf8'));
  const common = raw['_공통제외'] || [];
  const accounts = {};
  for (const [k, v] of Object.entries(raw)) {
    if (k.startsWith('_')) continue;
    accounts[k] = {
      queries: v.queries || [],
      feeds: v.feeds || [],
      exclude: [...common, ...(v.exclude || [])],
    };
  }
  return accounts;
}

const clean = s => (s || '').replace(/\s+/g, ' ').trim();

/* ★ 피드 전용 관련성 필터 (2026-08-03).
   구글 뉴스·네이버는 **검색어로 받으므로** 이미 걸러져 있다. 그런데 언론사 RSS 는
   지면을 통째로 준다 — 사회면을 받으면 온열질환·화재가 다 들어오고, IT 면을 받으면
   게임 리뷰가 들어온다. 실측(2026-08-03): ggeulk 가 「전북소방 온열질환 출동」을,
   AI 계정이 「배틀그라운드」를 소재로 뽑았다.
   그래서 **피드로 들어온 것만** 계정 검색어의 낱말과 맞는지 본다. */
function keywordsOf(queries) {
  const ws = new Set();
  for (const q of queries) {
    for (const w of q.split(/\s+/)) {
      const k = w.replace(/[^가-힣A-Za-z0-9]/g, '');
      if (k.length >= 2) ws.add(k.toLowerCase());
    }
  }
  return [...ws];
}

const relevant = (text, keys) => {
  const t = text.toLowerCase();
  return keys.some(k => t.includes(k));
};

/** 하루치 수집. 실패한 출처는 건너뛰고 나머지를 계속 담는다. */
export async function fetchNews({ account, verbose = true } = {}) {
  const conf = loadQueries();
  const targets = account ? { [account]: conf[account] } : conf;
  const ins = db.prepare(`
    INSERT OR IGNORE INTO news (account, query, source, publisher, title, summary, link, published_at, hash)
    VALUES (@account, @query, @source, @publisher, @title, @summary, @link, @published_at, @hash)
  `);

  let added = 0, seen = 0, skipped = 0, offtopic = 0;
  // 재시도까지 다 쓴 망 오류가 연달아 나면 망이 내려간 것이다. 남은 수백 건을 40초씩 두드리지 않고 접는다.
  let netFails = 0;
  const NET_GIVEUP = 6;
  for (const [acct, c] of Object.entries(targets)) {
    if (netFails >= NET_GIVEUP) break;
    if (!c) { console.error(`[News] 모르는 계정: ${acct}`); continue; }
    const jobs = [
      ...c.queries.flatMap(q => [
        { q, run: () => googleNews(q) },
        { q, run: () => naverNews(q) },
      ]),
      ...c.feeds.map(f => ({ q: f, run: () => directFeed(f) })),
    ];
    const keys = keywordsOf(c.queries);
    for (const j of jobs) {
      let items = [];
      try { items = await j.run(); netFails = 0; }
      catch (e) {
        if (verbose) console.error(`  ⚠️ ${acct} "${j.q}" — ${e.message}`);
        if (isNetError(e) && ++netFails >= NET_GIVEUP) { console.error(`[News] 망 오류 ${NET_GIVEUP}번 연속 — 이번 수집은 여기서 접는다`); break; }
        continue;
      }
      const isFeed = c.feeds.includes(j.q);
      for (const it of items) {
        seen++;
        const title = clean(it.title);
        if (!title || !it.link) continue;
        if (c.exclude.some(w => title.includes(w))) { skipped++; continue; }
        // 피드는 지면 전체가 오므로 계정 주제와 맞는 것만 남긴다
        if (isFeed && keys.length && !relevant(title + ' ' + clean(it.summary), keys)) {
          offtopic++; continue;
        }
        const r = ins.run({
          account: acct, query: j.q, source: it.source,
          publisher: clean(it.publisher) || null,
          title, summary: clean(it.summary).slice(0, 600) || null,
          link: it.link, published_at: clean(it.published_at) || null,
          hash: newsHash(title, it.link),
        });
        if (r.changes) added++;
      }
    }
    if (verbose) console.log(`[News] ${acct} — 누적 ${db.prepare('SELECT COUNT(*) c FROM news WHERE account=?').get(acct).c}건`);
  }
  if (verbose) console.log(`[News] 훑음 ${seen} · 신규 ${added} · 제외어 ${skipped} · 주제 밖 ${offtopic}`);
  return { seen, added, skipped, offtopic };
}

/* 아직 안 쓴 기사 하나.
   ⚠️ 예전엔 `ORDER BY published_at DESC` 였는데 그 값은 "Sun, 03 Aug 2026 …" 같은
      RFC-822 문자열이라 **사전순으로 정렬됐다.** 시간순이 전혀 아니었다.
      curate 가 만든 published_ts(ISO)로 정렬한다.
   ★ 신선도: 기본 14일. 실측(2026-08-03) 수집분 1,927건 중 1년 넘은 것이 397건이라
      거르지 않으면 몇 년 전 기사로 「오늘의 뉴스」를 만들게 된다.
   ★ 같은 사건이 여러 건 묶여 있으면(cluster) 대표 하나만 나온다 — 같은 사건으로
      쇼츠를 두 번 만들지 않기 위해서다.
   ★ 블로그·카페 글은 뺀다. 「브런치」·「v.daum.net」 같은 것이 뉴스로 섞여 들어온다. */
const NOT_PRESS = ['브런치', 'v.daum.net', 'blog.naver.com', 'tistory', 'YouTube', '네이버 블로그'];

export function pickUnused(account, { maxAgeDays = 14 } = {}) {
  const holes = NOT_PRESS.map(() => 'COALESCE(m.press,\'\') <> ?').join(' AND ');
  const row = db.prepare(`
    SELECT n.*, m.clean_title, m.press, m.published_ts, m.age_days, m.cluster
    FROM news n JOIN news_meta m ON m.news_id = n.id
    WHERE n.account = ?
      AND n.used_by IS NULL
      AND m.age_days IS NOT NULL AND m.age_days <= ?
      AND ${holes}
      AND NOT EXISTS (
        SELECT 1 FROM news x JOIN news_meta xm ON xm.news_id = x.id
        WHERE xm.cluster = m.cluster AND x.used_by IS NOT NULL
      )
    ORDER BY m.published_ts DESC, n.id DESC
    LIMIT 1
  `).get(account, maxAgeDays, ...NOT_PRESS);
  // 제목은 언론사 꼬리를 뗀 쪽을 쓴다
  return row ? { ...row, title: row.clean_title || row.title } : undefined;
}

/** 같은 사건으로 묶인 기사들 — 자동 리서치가 맥락을 모을 때 쓴다. */
export function clusterOf(newsId) {
  return db.prepare(`
    SELECT n.id, COALESCE(m.clean_title, n.title) title, m.press, m.published_ts, n.summary, n.link, m.readable
    FROM news n JOIN news_meta m ON m.news_id = n.id
    WHERE m.cluster = (SELECT cluster FROM news_meta WHERE news_id = ?)
    ORDER BY m.published_ts DESC
  `).all(newsId);
}

export function markUsed(newsId, shortId) {
  db.prepare('UPDATE news SET used_by=? WHERE id=?').run(shortId, newsId);
}

/** 오래된 미사용 기사 정리 — 쌓이면 「최신순」이 무의미해진다. */
export function prune(days = 21) {
  return db.prepare(
    `DELETE FROM news WHERE used_by IS NULL AND fetched_at < datetime('now', ?)`
  ).run(`-${days} days`).changes;
}

if (process.argv[1]?.endsWith('index.js')) {
  const acct = process.argv[2];
  fetchNews({ account: acct })
    .then(() => { const n = prune(); if (n) console.log(`[News] 21일 지난 미사용 ${n}건 정리`); })
    .catch(e => { console.error(e.message); process.exit(1); });
}
