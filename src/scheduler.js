import 'dotenv/config';
import cron from 'node-cron';
import db from './db.js';
import { generateShort } from './generator.js';
import { renderShort } from './renderer.js';
import { publishShort } from './publisher/index.js';
import { fetchNews, prune } from './news/index.js';
import { curate } from './news/curate.js';

function getSetting(key) {
  return db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value || '';
}

/* ★ 뉴스 수집 (2026-08-03). 생성보다 먼저 돈다 — 그날 기사가 그날 대본이 되게.
   수집이 실패해도 던지지 않는다. 어제까지 쌓인 소재로 생성은 그대로 돌아야 한다. */
async function dailyNews() {
  if (getSetting('use_news') !== 'true') return;
  console.log('[Scheduler] Fetching news...');
  try {
    const r = await fetchNews({ verbose: false });
    const p = prune();
    // 수집 직후 정리한다. 정리를 안 하면 pickUnused 가 쓸 수 있는 기사를 못 찾는다
    // (신선도·클러스터 판정이 전부 news_meta 에 있다).
    const c = curate({ verbose: false });
    console.log(`[Scheduler] News — 신규 ${r.added}건${p ? ` · 오래된 ${p}건 정리` : ''}` +
      ` | 정리 ${c.total}건 · 본문가능 ${c.readable} · 사건 ${c.groups}묶음`);
  } catch (err) {
    console.error('[Scheduler] News fetch failed:', err.message);
  }
}

async function dailyGenerate() {
  const news = getSetting('use_news') === 'true';
  console.log(`[Scheduler] Generating short${news ? ' (뉴스 소재)' : ''}...`);
  try { await generateShort({ news }); } catch (err) { console.error('[Scheduler] Generate failed:', err.message); }
}

async function dailyPublish() {
  const toPublish = db.prepare(`
    SELECT * FROM shorts
    WHERE status IN ('approved', 'rendered')
    AND scheduled_date = date('now')
    ORDER BY created_at ASC
  `).all();

  if (toPublish.length === 0) {
    console.log('[Scheduler] No shorts scheduled for today');
    return;
  }

  for (const s of toPublish) {
    try {
      if (s.status === 'approved') {
        console.log(`[Scheduler] Rendering #${s.id}...`);
        await renderShort(s.id);
      }
      console.log(`[Scheduler] Publishing #${s.id}...`);
      await publishShort(s.id);
    } catch (err) {
      console.error(`[Scheduler] #${s.id} failed:`, err.message);
    }
  }
}

const publishTime  = getSetting('publish_time') || '12:00';
const [pH, pM]     = publishTime.split(':');

cron.schedule('30 8 * * *', dailyNews,     { timezone: 'Asia/Seoul' });
cron.schedule('0 9 * * *',  dailyGenerate, { timezone: 'Asia/Seoul' });
cron.schedule(`${pM} ${pH} * * *`, dailyPublish, { timezone: 'Asia/Seoul' });

console.log(
  `[Scheduler] Started — news: 08:30 (${getSetting('use_news') === 'true' ? '켜짐' : '꺼짐'})` +
  ` | generate: 09:00 | publish: ${publishTime} KST`
);
