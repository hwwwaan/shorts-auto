import db from '../db.js';

/* 수집(fetch)과 정리(curate)를 나눈다.
   수집은 매일 돌지만 정리 기준은 자주 바뀐다. 기준이 바뀔 때마다 다시 받으면
   API 를 헛되이 두드리고, 이미 받은 기사가 기준 변경으로 사라진다. */

/** 「제목 - 언론사」 꼬리를 뗀다. 구글 뉴스는 거의 항상 이 꼴로 준다. */
export function splitPress(title) {
  const m = title.match(/^(.*?)\s+[-–—]\s+([^-–—]{2,15})$/);
  if (!m) return { clean: title.trim(), press: null };
  // 꼬리가 두 번 붙는 일이 있다: "… - 머니투데이 - 머니투데이"
  let clean = m[1].trim(), press = m[2].trim();
  const again = clean.match(/^(.*?)\s+[-–—]\s+([^-–—]{2,15})$/);
  if (again && again[2].trim() === press) clean = again[1].trim();
  return { clean, press };
}

/** RSS 날짜는 형식이 제각각이다. Date 가 못 읽으면 null 을 준다 — 지어내지 않는다. */
export function toISO(s) {
  if (!s) return null;
  const d = new Date(s);
  return isNaN(d) ? null : d.toISOString();
}

/* 본문을 받을 수 있는 주소인가.
   ★ 구글 뉴스 링크는 리다이렉트가 JS 라 서버에서 원문을 못 얻는다 (2026-08-03 실측:
     따라가기·base64·내부 엔드포인트 셋 다 실패). 그래서 제목·요약까지만 쓸 수 있다. */
export const isReadable = link => !!link && !/(^|\/\/)news\.google\.com/.test(link);

const STOP = new Set(['그리고','하지만','이번','올해','내년','관련','대한','위해','통해','에서','으로','까지','부터','했다','한다','있다','있는','기자','단독','속보','종합','포토']);

function tokens(title) {
  return new Set(
    (title.match(/[가-힣]{2,}|[A-Za-z]{3,}|\d{2,}/g) || [])
      .map(w => w.toLowerCase())
      .filter(w => !STOP.has(w))
  );
}

const jaccard = (a, b) => {
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter || 1);
};

/** 같은 사건을 묶는다. 대표는 「본문을 받을 수 있고 가장 최근」인 것. */
export function clusterAll({ threshold = 0.42 } = {}) {
  const rows = db.prepare(`
    SELECT n.id, COALESCE(m.clean_title, n.title) t, n.account
    FROM news n LEFT JOIN news_meta m ON m.news_id = n.id
    ORDER BY n.id
  `).all();
  const byAcct = {};
  for (const r of rows) (byAcct[r.account] ||= []).push({ ...r, tk: tokens(r.t) });

  const set = db.prepare('UPDATE news_meta SET cluster=? WHERE news_id=?');
  let groups = 0;
  const tx = db.transaction(() => {
    for (const list of Object.values(byAcct)) {
      const done = new Set();
      for (const a of list) {
        if (done.has(a.id)) continue;
        const members = [a.id];
        for (const b of list) {
          if (b.id === a.id || done.has(b.id)) continue;
          if (jaccard(a.tk, b.tk) >= threshold) { members.push(b.id); done.add(b.id); }
        }
        done.add(a.id);
        const key = `c${a.id}`;
        for (const id of members) set.run(key, id);
        if (members.length > 1) groups++;
      }
    }
  });
  tx();
  return groups;
}

/** 전체 정리. 이미 정리한 것도 다시 계산한다 — 기준이 바뀌었을 수 있다. */
export function curate({ verbose = true } = {}) {
  const rows = db.prepare('SELECT id, title, link, published_at FROM news').all();
  const up = db.prepare(`
    INSERT INTO news_meta (news_id, clean_title, press, published_ts, age_days, readable)
    VALUES (@id, @clean, @press, @ts, @age, @readable)
    ON CONFLICT(news_id) DO UPDATE SET
      clean_title=@clean, press=@press, published_ts=@ts,
      age_days=@age, readable=@readable, curated_at=datetime('now')
  `);
  const now = Date.now();
  let readable = 0, dated = 0;
  const tx = db.transaction(() => {
    for (const r of rows) {
      const { clean, press } = splitPress(r.title);
      const ts = toISO(r.published_at);
      const age = ts ? Math.floor((now - Date.parse(ts)) / 86400000) : null;
      const rd = isReadable(r.link) ? 1 : 0;
      if (rd) readable++;
      if (ts) dated++;
      up.run({ id: r.id, clean, press, ts, age, readable: rd });
    }
  });
  tx();
  const groups = clusterAll();
  if (verbose) {
    console.log(`[Curate] ${rows.length}건 정리 · 본문가능 ${readable} · 날짜확인 ${dated} · 묶인 사건 ${groups}건`);
  }
  return { total: rows.length, readable, dated, groups };
}

if (process.argv[1]?.endsWith('curate.js')) curate();
