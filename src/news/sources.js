/* 출처 세 갈래. 전부 같은 모양({title,link,summary,published_at,publisher})을 돌려준다.
   ★ 키가 없는 출처는 예외를 던지지 않고 빈 배열을 준다 —
     하나가 막혔다고 수집 전체가 멈추면 무인 실행에서 그날 소재가 통째로 빈다. */
import { parseFeed } from './parse.js';

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/126.0 Safari/537.36';

/* 망이 잠깐 끊기면(크론이 슬립에서 막 깬 직후 등) 'fetch failed' 가 줄줄이 난다.
   10/7 에는 뒤쪽 두 계정이 통째로 비었다(직전 6,514건 → 643건). 망 오류만 두 번 더 기다렸다 받는다.
   HTTP 오류(4xx/5xx)는 기다려도 안 풀리니 바로 넘긴다. */
const NET_BACKOFFS = [0, 10000, 30000];
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
export const isNetError = (e) => !/^HTTP \d/.test(String(e?.message || '')) &&
  (e?.name === 'TimeoutError' || e?.name === 'AbortError' || /fetch failed|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|socket/i.test(String(e?.message || '') + String(e?.cause?.code || '')));

async function getText(url, headers = {}) {
  let last;
  for (const wait of NET_BACKOFFS) {
    if (wait) await sleep(wait);
    try {
      const r = await fetch(url, { headers: { 'User-Agent': UA, ...headers }, signal: AbortSignal.timeout(20000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return await r.text();
    } catch (e) {
      last = e;
      if (!isNetError(e)) throw e;
    }
  }
  throw last;
}

/** ① 구글 뉴스 RSS — 키 불필요. 검색어를 그대로 받는다. */
export async function googleNews(query) {
  const u = `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=ko&gl=KR&ceid=KR:ko`;
  return parseFeed(await getText(u)).map(x => ({ ...x, source: 'google-news' }));
}

/** ② 언론사 RSS 직접 지정 — news-queries.json 의 feeds 에 주소를 넣으면 받는다. */
export async function directFeed(url) {
  return parseFeed(await getText(url)).map(x => ({ ...x, source: 'rss' }));
}

/** ③ 네이버 뉴스 검색 API — 키가 있을 때만. 없으면 조용히 건너뛴다. */
export async function naverNews(query) {
  const id = process.env.NAVER_CLIENT_ID, sec = process.env.NAVER_CLIENT_SECRET;
  if (!id || !sec) return [];
  const u = `https://openapi.naver.com/v1/search/news.json?query=${encodeURIComponent(query)}&display=20&sort=date`;
  const raw = await getText(u, { 'X-Naver-Client-Id': id, 'X-Naver-Client-Secret': sec });
  const j = JSON.parse(raw);
  return (j.items || []).map(i => ({
    title: (i.title || '').replace(/<[^>]+>/g, '').replace(/&quot;/g, '"').replace(/&amp;/g, '&'),
    link: i.originallink || i.link,
    summary: (i.description || '').replace(/<[^>]+>/g, ''),
    published_at: i.pubDate || '',
    publisher: '',
    source: 'naver',
  }));
}
