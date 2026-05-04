import 'dotenv/config';
import fetch from 'node-fetch';
import fs from 'fs';

const BASE = 'https://graph.instagram.com/v21.0';

export async function uploadToInstagram({ videoPath, caption }) {
  const token  = process.env.META_ACCESS_TOKEN;
  const userId = process.env.META_INSTAGRAM_USER_ID;
  if (!token || !userId) throw new Error('META_ACCESS_TOKEN / META_INSTAGRAM_USER_ID not set');

  // Step 1: Create resumable upload session
  const initRes = await fetch(`${BASE}/${userId}/media`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ media_type: 'REELS', upload_type: 'resumable', caption, access_token: token }),
  });
  const init = await initRes.json();
  if (init.error) throw new Error(`IG init: ${init.error.message}`);

  const { id: containerId, uri: uploadUri } = init;
  console.log(`[Instagram] Container: ${containerId}`);

  // Step 2: Upload video bytes
  const buf       = fs.readFileSync(videoPath);
  const uploadRes = await fetch(uploadUri, {
    method: 'POST',
    headers: { 'Authorization': `OAuth ${token}`, 'offset': '0', 'file_size': String(buf.length) },
    body: buf,
  });
  if (!uploadRes.ok) throw new Error(`IG upload: ${uploadRes.status} ${await uploadRes.text()}`);
  console.log('[Instagram] Video uploaded, processing...');

  // Step 3: Wait for processing
  await waitForContainer(containerId, token);

  // Step 4: Publish
  const pubRes = await fetch(`${BASE}/${userId}/media_publish`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ creation_id: containerId, access_token: token }),
  });
  const pub = await pubRes.json();
  if (pub.error) throw new Error(`IG publish: ${pub.error.message}`);

  console.log(`[Instagram] Published: ${pub.id}`);
  return pub.id;
}

async function waitForContainer(containerId, token, timeout = 120000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const res  = await fetch(`${BASE}/${containerId}?fields=status_code&access_token=${token}`);
    const data = await res.json();
    if (data.status_code === 'FINISHED') return;
    if (data.status_code === 'ERROR') throw new Error('IG container processing failed');
    console.log(`[Instagram] Status: ${data.status_code}`);
    await new Promise(r => setTimeout(r, 5000));
  }
  throw new Error('IG container processing timeout');
}
