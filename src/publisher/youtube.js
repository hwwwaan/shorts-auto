import 'dotenv/config';
import { google } from 'googleapis';
import { fileURLToPath } from 'url';
import path from 'path';
import fs from 'fs';

const __dirname   = path.dirname(fileURLToPath(import.meta.url));
const TOKEN_PATH  = path.resolve(__dirname, '..', '..', 'google-token.json');

/* ★ 공개 범위 (2026-08-03). 예전엔 'public' 이 코드에 박혀 있어서
   **첫 발행이 성공하는 순간 바로 공개**됐다. 눈으로 확인할 기회가 없었다.
   기본값을 private 으로 두고, 확인한 뒤 올린다.
     private  비공개 — 나만 봄 (기본)
     unlisted 일부공개 — 링크 아는 사람만
     public   공개

   2026-08-12: 보드에서 바꿀 수 있도록 settings 의 youtube_privacy 를 인자로 받는다.
   인자가 없으면 예전처럼 .env 의 YOUTUBE_PRIVACY 를 본다. 둘 다 없으면 private. */
const ALLOWED = ['private', 'unlisted', 'public'];

function normalizePrivacy(value, where) {
  const v = String(value || '').trim().toLowerCase();
  if (!v) return 'private';
  if (!ALLOWED.includes(v)) {
    console.warn(`[YouTube] ${where} 의 "${v}" 는 모르는 값입니다 — private 으로 올립니다.`);
    return 'private';
  }
  return v;
}

const ENV_PRIVACY = normalizePrivacy(process.env.YOUTUBE_PRIVACY, '.env YOUTUBE_PRIVACY');

function getAuth() {
  const token = JSON.parse(fs.readFileSync(TOKEN_PATH, 'utf-8'));
  const auth  = new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    process.env.GOOGLE_REDIRECT_URI || 'http://localhost:3456/oauth2callback'
  );
  auth.setCredentials(token);

  // Save refreshed token automatically
  auth.on('tokens', updated => {
    const existing = JSON.parse(fs.readFileSync(TOKEN_PATH, 'utf-8'));
    fs.writeFileSync(TOKEN_PATH, JSON.stringify({ ...existing, ...updated }, null, 2));
  });

  return auth;
}

export async function uploadToYouTube({
  videoPath, title, description, tags = [],
  privacy,                      // settings 의 youtube_privacy. 없으면 .env → private
  categoryId = '27',            // 27 = Education. 법률·세무·업무 콘텐츠에 맞다
} = {}) {
  const auth    = getAuth();
  const youtube = google.youtube({ version: 'v3', auth });

  const finalPrivacy = privacy
    ? normalizePrivacy(privacy, 'settings 의 youtube_privacy')
    : ENV_PRIVACY;

  const finalTitle = title.includes('#Shorts') ? title : `${title} #Shorts`;
  const finalDesc  = description || tags.map(t => `#${t}`).join(' ');

  // 태그·설명은 호출한 쪽이 준 것만 쓴다. 예전엔 speciai.kr·parsely 가 박혀 있었는데
  // 폐기된 이름이라 그대로 발행되면 안 된다.
  const finalTags = [...new Set([...tags, 'Shorts'])];

  const res = await youtube.videos.insert({
    part: ['snippet', 'status'],
    requestBody: {
      snippet: {
        title: finalTitle,
        description: finalDesc,
        tags: finalTags,
        categoryId,
        defaultLanguage: 'ko',
      },
      status: { privacyStatus: finalPrivacy, selfDeclaredMadeForKids: false },
    },
    media: { mimeType: 'video/mp4', body: fs.createReadStream(videoPath) },
  });

  const 한글 = { private: '비공개', unlisted: '일부공개', public: '공개' }[finalPrivacy];
  console.log(`[YouTube] ${한글}로 업로드 — https://youtube.com/shorts/${res.data.id}`);
  if (finalPrivacy !== 'public') {
    console.log('        공개로 바꾸려면 유튜브 스튜디오에서 직접, 또는 보드의 발행 설정에서');
  }
  return res.data.id;
}
