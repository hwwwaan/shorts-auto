import 'dotenv/config';
import { fileURLToPath } from 'url';
import path from 'path';
import db from '../db.js';
import { uploadToYouTube } from './youtube.js';
import { uploadToInstagram } from './instagram.js';

const __dirname  = path.dirname(fileURLToPath(import.meta.url));
const OUTPUT_DIR = path.resolve(__dirname, '..', '..', 'output');

function getSetting(key) {
  return db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value || '';
}

export async function publishShort(shortId) {
  const short = db.prepare('SELECT * FROM shorts WHERE id=?').get(shortId);
  if (!short) throw new Error(`Short #${shortId} not found`);
  if (short.status !== 'rendered') throw new Error(`#${shortId} not rendered (status: ${short.status})`);

  const videoPath = path.join(OUTPUT_DIR, `short_${shortId}.mp4`);
  const slides    = JSON.parse(short.script);
  const ctaSlide  = slides.find(s => s.type === 'cta');
  const hashtags  = '#speciai #parsely #법률AI #리걸테크 #LegalTech #Shorts';
  const caption   = `${short.title}\n\n${ctaSlide?.text || ''}\n\n${hashtags}`;

  db.prepare("UPDATE shorts SET status='publishing' WHERE id=?").run(shortId);

  let youtubeId = null, instagramId = null;

  if (getSetting('publish_youtube') === 'true') {
    try {
      youtubeId = await uploadToYouTube({ videoPath, title: short.title, description: caption });
    } catch (err) {
      console.error('[Publisher] YouTube failed:', err.message);
    }
  }

  if (getSetting('publish_instagram') === 'true') {
    try {
      instagramId = await uploadToInstagram({ videoPath, caption });
    } catch (err) {
      console.error('[Publisher] Instagram failed:', err.message);
    }
  }

  db.prepare(`
    UPDATE shorts SET status='published', youtube_id=?, instagram_id=?, published_at=datetime('now') WHERE id=?
  `).run(youtubeId, instagramId, shortId);

  console.log(`[Publisher] #${shortId} — YT: ${youtubeId} | IG: ${instagramId}`);
  return { youtubeId, instagramId };
}

const id = process.argv[2];
if (id) {
  publishShort(parseInt(id)).catch(err => { console.error(err.message); process.exit(1); });
}
