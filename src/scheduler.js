import 'dotenv/config';
import cron from 'node-cron';
import db from './db.js';
import { generateShort } from './generator.js';
import { renderShort } from './renderer.js';
import { publishShort } from './publisher/index.js';

function getSetting(key) {
  return db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value || '';
}

async function dailyGenerate() {
  console.log('[Scheduler] Generating short...');
  try { await generateShort(); } catch (err) { console.error('[Scheduler] Generate failed:', err.message); }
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

cron.schedule('0 9 * * *', dailyGenerate, { timezone: 'Asia/Seoul' });
cron.schedule(`${pM} ${pH} * * *`, dailyPublish, { timezone: 'Asia/Seoul' });

console.log(`[Scheduler] Started — generate: 09:00 | publish: ${publishTime} KST`);
