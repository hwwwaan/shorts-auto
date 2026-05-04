import 'dotenv/config';
import { google } from 'googleapis';
import { fileURLToPath } from 'url';
import path from 'path';
import fs from 'fs';

const __dirname   = path.dirname(fileURLToPath(import.meta.url));
const TOKEN_PATH  = path.resolve(__dirname, '..', '..', 'google-token.json');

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
      status: { privacyStatus: 'public', selfDeclaredMadeForKids: false },
    },
    media: { mimeType: 'video/mp4', body: fs.createReadStream(videoPath) },
  });

  console.log(`[YouTube] https://youtube.com/shorts/${res.data.id}`);
  return res.data.id;
}
