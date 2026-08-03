import 'dotenv/config';
import db from '../db.js';
import { clusterOf } from './index.js';

/* 자동 리서치 — 기사 하나를 「대본 쓸 수 있는 재료」로 바꾼다.
   대본 생성기에 제목 한 줄만 주면 모델이 빈칸을 상상으로 채운다.
   맥락(같은 사건 여러 건)과 원문 본문을 같이 주면 그럴 여지가 줄어든다. */

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/126.0 Safari/537.36';

/** 기사 HTML 에서 본문만 추린다. 파서를 새로 넣지 않는다 — 태그를 걷어내고 긴 문단만 남긴다. */
export function extractText(html) {
  let h = html
    .replace(/<(script|style|nav|header|footer|aside|form)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ');
  const paras = [];
  for (const m of h.matchAll(/<(p|div)[^>]*>([\s\S]*?)<\/\1>/gi)) {
    const t = m[2].replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
      .replace(/\s+/g, ' ').trim();
    // 기사 본문 문단은 대체로 40자 이상이다. 메뉴·저작권 줄을 이 기준으로 떨군다.
    if (t.length >= 40 && !/무단\s*전재|재배포|저작권자|ⓒ|Copyright/i.test(t)) paras.push(t);
  }
  // 같은 문단이 중복 매칭되는 일이 있다 (div 안의 p)
  const seen = new Set(), out = [];
  for (const p of paras) { if (!seen.has(p)) { seen.add(p); out.push(p); } }
  return out.join('\n');
}

async function fetchArticle(url) {
  const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return extractText(await r.text());
}

/** 기사 하나에 대한 리서치 브리프.
    ★ 실패해도 던지지 않는다 — 본문을 못 읽으면 제목·요약만으로 브리프를 만든다. */
export async function research(newsId, { verbose = true, maxFetch = 3 } = {}) {
  const base = db.prepare(`
    SELECT n.*, m.clean_title, m.press, m.published_ts, m.readable
    FROM news n JOIN news_meta m ON m.news_id = n.id WHERE n.id = ?
  `).get(newsId);
  if (!base) throw new Error(`뉴스 #${newsId} 가 없습니다`);

  const cluster = clusterOf(newsId);
  const bodies = [];
  let tried = 0;
  for (const a of cluster) {
    if (bodies.length >= maxFetch || tried >= maxFetch * 2) break;
    if (!a.readable) continue;
    tried++;
    try {
      const txt = await fetchArticle(a.link);
      if (txt.length > 200) bodies.push({ press: a.press, title: a.title, text: txt.slice(0, 2500) });
    } catch (e) {
      if (verbose) console.error(`  ⚠️ 본문 실패 ${a.press || ''} — ${e.message}`);
    }
  }

  const brief = {
    news_id: newsId,
    headline: base.clean_title || base.title,
    press: base.press,
    published: base.published_ts,
    related: cluster.length,
    사실: cluster.slice(0, 6).map(a => `${a.press || '?'}: ${a.title}`),
    요약: (base.summary || '').slice(0, 500),
    본문: bodies,
  };

  db.prepare(`
    INSERT INTO news_brief (news_id, brief, sources, chars, made_at)
    VALUES (?, ?, ?, ?, datetime('now'))
    ON CONFLICT(news_id) DO UPDATE SET
      brief=excluded.brief, sources=excluded.sources,
      chars=excluded.chars, made_at=datetime('now')
  `).run(newsId, JSON.stringify(brief), bodies.length,
         bodies.reduce((s, b) => s + b.text.length, 0));

  if (verbose) {
    console.log(`[Research] #${newsId} "${brief.headline.slice(0, 40)}"`);
    console.log(`  같은 사건 ${cluster.length}건 · 본문 확보 ${bodies.length}건 · ${brief.본문.reduce((s,b)=>s+b.text.length,0)}자`);
  }
  return brief;
}

export function getBrief(newsId) {
  const r = db.prepare('SELECT brief FROM news_brief WHERE news_id=?').get(newsId);
  return r ? JSON.parse(r.brief) : null;
}

if (process.argv[1]?.endsWith('research.js')) {
  const id = parseInt(process.argv[2], 10);
  if (!id) { console.error('사용법: node src/news/research.js <news_id>'); process.exit(1); }
  research(id).catch(e => { console.error(e.message); process.exit(1); });
}
