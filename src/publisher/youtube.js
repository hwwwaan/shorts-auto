import 'dotenv/config';
import { google } from 'googleapis';
import { fileURLToPath } from 'url';
import path from 'path';
import fs from 'fs';

const __dirname   = path.dirname(fileURLToPath(import.meta.url));
const TOKEN_PATH  = path.resolve(__dirname, '..', '..', 'google-token.json');

/* ★ 공개 범위 (2026-08-03). 예전엔 'public' 이 코드에 박혀 있어서
   **첫 발행이 성공하는 순간 바로 공개**됐다. 눈으로 확인할 기회가 없었다.
   기본값을 private 으로 두고, 확인한 뒤 .env 에서 올린다.
     private  비공개 — 나만 봄 (기본)
     unlisted 일부공개 — 링크 아는 사람만
     public   공개 */
const ALLOWED = ['private', 'unlisted', 'public'];
const PRIVACY = (() => {
  const v = (process.env.YOUTUBE_PRIVACY || 'private').trim().toLowerCase();
  if (!ALLOWED.includes(v)) {
    console.warn(`[YouTube] YOUTUBE_PRIVACY="${v}" 는 모르는 값입니다 — private 으로 올립니다.`);
    return 'private';
  }
  return v;
})();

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

export async function uploadToYouTube({ videoPath, title, description, tags = [] }) {
  const auth    = getAuth();
  const youtube = google.youtube({ version: 'v3', auth });

  const finalTitle = title.includes('#Shorts') ? title : `${title} #Shorts`;
  const finalDesc  = description || `speciai.kr | parsely.world\n\n${tags.map(t => `#${t}`).join(' ')}`;

  const res = await youtube.videos.insert({
    part: ['snippet', 'status'],
    requestBody: {
      snippet: {
        title: finalTitle,
        description: finalDesc,
        tags: [...tags, 'Shorts', 'speciai', 'parsely', '법률AI', '리걸테크', 'LegalTech'],
        categoryId: '28',
        defaultLanguage: 'ko',
      },
      status: { privacyStatus: PRIVACY, selfDeclaredMadeForKids: false },
    },
    media: { mimeType: 'video/mp4', body: fs.createReadStream(videoPath) },
  });

  console.log(`[YouTube] ${PRIVACY === 'public' ? '공개' : PRIVACY === 'unlisted' ? '일부공개' : '비공개'}로 업로드 — https://youtube.com/shorts/${res.data.id}`);
  if (PRIVACY !== 'public') {
    console.log('        공개로 바꾸려면 유튜브 스튜디오에서 직접, 또는 .env 의 YOUTUBE_PRIVACY=public');
  }
  return res.data.id;
}
