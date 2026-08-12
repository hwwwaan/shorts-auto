import 'dotenv/config';
import { fileURLToPath } from 'url';
import path from 'path';
import db from '../db.js';
import { uploadToYouTube } from './youtube.js';
import { uploadToInstagram } from './instagram.js';
import { findVideo } from '../videofile.js';

const __dirname  = path.dirname(fileURLToPath(import.meta.url));

function getSetting(key, fallback = '') {
  return db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value ?? fallback;
}

/* 법·세무를 다루는 계정은 캡션에도 전제를 단다.
   영상 안(cta 슬라이드)에만 넣으면 캡션만 읽고 지나가는 사람에겐 안 보인다. */
const DISCLAIMER = '일반적인 정보입니다. 구체적인 사안은 전문가와 상담하세요.';

export async function publishShort(shortId) {
  const short = db.prepare('SELECT * FROM shorts WHERE id=?').get(shortId);
  if (!short) throw new Error(`Short #${shortId} not found`);
  if (short.status !== 'rendered') throw new Error(`#${shortId} not rendered (status: ${short.status})`);

  /* 파일 이름은 「short_<번호> · 날짜 · 계정 · 제목.mp4」다. 번호 조각으로 찾는다 —
     사람이 뒤쪽 설명을 손으로 고쳐도 게시가 계속 되게 하려는 것이다. */
  const videoPath = findVideo(shortId);
  if (!videoPath) throw new Error(`#${shortId} 의 영상 파일을 output/ 에서 찾지 못했습니다`);
  const slides    = JSON.parse(short.script);
  const ctaSlide  = slides.find(s => s.type === 'cta');

  /* 해시태그를 하드코딩하지 않는다. 예전엔 #parsely·#법률AI 가 박혀 있어서
     어떤 계정으로 나가든 같은 태그가 붙었다. 계정 워드마크에서 만든다. */
  const brand    = slides[0]?.brand || 'speciai';
  const hashtags = [`#${brand}`, '#Shorts'].join(' ');

  const caption = [
    short.title,
    '',
    ctaSlide?.text || '',
    '',
    DISCLAIMER,
    '',
    hashtags,
  ].join('\n');

  db.prepare("UPDATE shorts SET status='publishing' WHERE id=?").run(shortId);

  let youtubeId = null, instagramId = null;

  if (getSetting('publish_youtube') === 'true') {
    try {
      youtubeId = await uploadToYouTube({
        videoPath,
        title: short.title,
        description: caption,
        tags: [brand],
        privacy: getSetting('youtube_privacy', 'private'),
        categoryId: getSetting('youtube_category', '27'),
      });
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

  // 둘 다 실패했으면 published 로 넘기지 않는다. 안 그러면 안 올라간 게 올라간 걸로 남는다.
  if (!youtubeId && !instagramId) {
    db.prepare("UPDATE shorts SET status='failed', error=? WHERE id=?")
      .run('발행 대상이 없거나 모두 실패했습니다', shortId);
    throw new Error(`#${shortId} 발행 실패 — 업로드된 곳이 없습니다`);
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
