import 'dotenv/config';
import { google } from 'googleapis';
import http from 'http';
import { fileURLToPath } from 'url';
import path from 'path';
import fs from 'fs';

const __dirname  = path.dirname(fileURLToPath(import.meta.url));
const TOKEN_PATH = path.resolve(__dirname, '..', 'google-token.json');
const PORT       = 3456;
const SCOPES     = ['https://www.googleapis.com/auth/youtube.upload'];

const auth = new google.auth.OAuth2(
  process.env.GOOGLE_CLIENT_ID,
  process.env.GOOGLE_CLIENT_SECRET,
  `http://localhost:${PORT}/oauth2callback`
);

const authUrl = auth.generateAuthUrl({ access_type: 'offline', scope: SCOPES, prompt: 'consent' });

console.log('\n[YouTube Auth] 아래 URL을 브라우저에서 열어주세요:\n');
console.log(authUrl);
console.log();

const server = http.createServer(async (req, res) => {
  if (!req.url?.startsWith('/oauth2callback')) return;

  const code = new URL(req.url, `http://localhost:${PORT}`).searchParams.get('code');
  if (!code) { res.end('No code'); return; }

  const { tokens } = await auth.getToken(code);
  fs.writeFileSync(TOKEN_PATH, JSON.stringify(tokens, null, 2));

  console.log(`[YouTube Auth] 완료 — 토큰 저장: ${TOKEN_PATH}`);
  res.end('<html><body style="font-family:sans-serif;padding:40px"><h2>✅ 인증 완료! 이 창을 닫아도 됩니다.</h2></body></html>');
  server.close();
});

server.listen(PORT, () => console.log(`[YouTube Auth] 콜백 대기 중 (localhost:${PORT})...`));
