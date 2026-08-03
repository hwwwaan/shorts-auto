import 'dotenv/config';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import db from './db.js';
import { generateShort, loadAccounts } from './generator.js';
import { renderShort } from './renderer.js';
import { publishShort } from './publisher/index.js';
import { fetchNews, prune } from './news/index.js';
import { curate } from './news/curate.js';
import { findVideo, removeVideos, OUTPUT_DIR } from './videofile.js';

const __dirname  = path.dirname(fileURLToPath(import.meta.url));
const ROOT       = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const TEMPLATE   = path.join(ROOT, 'templates', 'slide.html');
const PORT       = process.env.PORT || 4174;

/* ── 작업 원장 ────────────────────────────────────────────────
   생성은 10~30초, 렌더는 1~2분이 걸린다. HTTP 응답을 그때까지 붙들면
   브라우저가 먼저 끊는다. 그래서 요청을 받으면 job 을 만들어 id 만 돌려주고
   화면이 /api/jobs/:id 를 폴링한다.
   메모리에만 둔다 — 서버를 껐다 켜면 사라지지만, 진짜 상태는 DB 의
   shorts.status 에 남으므로 잃을 것이 없다. */
const jobs = new Map();
let jobSeq = 0;

function startJob(label, fn) {
  const id = ++jobSeq;
  const job = { id, label, state: 'running', log: [], started: Date.now() };
  jobs.set(id, job);

  const say = m => { job.log.push(String(m)); if (job.log.length > 200) job.log.shift(); };

  // 자식 작업들이 console.log 로 진행상황을 뱉는다. 그걸 job.log 로 끌어온다.
  const realLog = console.log, realErr = console.error;
  Promise.resolve()
    .then(() => {
      console.log  = (...a) => { say(a.join(' ')); realLog(...a); };
      console.error = (...a) => { say(a.join(' ')); realErr(...a); };
      return fn(say);
    })
    .then(result => { job.state = 'done'; job.result = result ?? null; })
    .catch(err   => { job.state = 'failed'; job.error = err.message; say(`✗ ${err.message}`); })
    .finally(()  => {
      console.log = realLog; console.error = realErr;
      job.ended = Date.now();
      // 완료된 job 은 10분 뒤 치운다. 안 그러면 계속 쌓인다.
      setTimeout(() => jobs.delete(id), 10 * 60 * 1000).unref?.();
    });

  return id;
}

/* ── DB 헬퍼 ─────────────────────────────────────────────── */
const getSetting = k => db.prepare('SELECT value FROM settings WHERE key=?').get(k)?.value ?? '';
const setSetting = (k, v) =>
  db.prepare('INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(k, String(v));

/* 목록에 슬라이드 원본(script)까지 실어 보내면 응답이 커진다.
   미리보기 한 줄만 뽑고, 전체는 상세에서 준다. */
function shortRow(r) {
  let slides = [];
  try { slides = JSON.parse(r.script); } catch {}
  const hook = slides.find(s => s.type === 'hook');
  return {
    id: r.id, title: r.title, topic: r.topic, status: r.status,
    scheduled_date: r.scheduled_date, created_at: r.created_at,
    youtube_id: r.youtube_id, instagram_id: r.instagram_id, error: r.error,
    slideCount: slides.length,
    accent: slides[0]?.accent || null,
    preview: (hook?.text || slides[0]?.text || '').replace(/\n/g, ' ').slice(0, 80),
    hasVideo: !!findVideo(r.id),
  };
}

/* ── 정적 파일 ───────────────────────────────────────────── */
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.mp4': 'video/mp4',
};

function serveFile(res, file) {
  if (!fs.existsSync(file)) return send(res, 404, { error: 'not found' });
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
}

/* 영상은 Range 를 받아야 한다. 안 그러면 <video> 에서 탐색(seek)이 안 되고
   사파리는 아예 재생을 시작하지 않는다. */
function serveVideo(req, res, file) {
  if (!fs.existsSync(file)) return send(res, 404, { error: '아직 렌더된 영상이 없습니다' });
  const size  = fs.statSync(file).size;
  const range = req.headers.range;

  if (!range) {
    res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': size, 'Accept-Ranges': 'bytes' });
    return fs.createReadStream(file).pipe(res);
  }
  const m     = /bytes=(\d*)-(\d*)/.exec(range) || [];
  const start = m[1] ? parseInt(m[1], 10) : 0;
  const end   = m[2] ? parseInt(m[2], 10) : size - 1;
  res.writeHead(206, {
    'Content-Range': `bytes ${start}-${end}/${size}`,
    'Accept-Ranges': 'bytes',
    'Content-Length': end - start + 1,
    'Content-Type': 'video/mp4',
  });
  fs.createReadStream(file, { start, end }).pipe(res);
}

/* ── 응답 헬퍼 ───────────────────────────────────────────── */
function send(res, code, body) {
  const s = JSON.stringify(body);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(s) });
  res.end(s);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let b = '';
    req.on('data', c => { b += c; if (b.length > 1e6) { reject(new Error('본문이 너무 큽니다')); req.destroy(); } });
    req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch (e) { reject(new Error('JSON 을 읽지 못했습니다')); } });
    req.on('error', reject);
  });
}

/* ── 라우팅 ──────────────────────────────────────────────── */
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const p   = url.pathname;

  try {
    // ---- 화면 ----
    if (req.method === 'GET' && (p === '/' || p === '/index.html'))
      return serveFile(res, path.join(PUBLIC_DIR, 'index.html'));

    // 미리보기는 렌더러가 쓰는 templates/slide.html 을 그대로 iframe 에 띄운다.
    // 미리보기용 HTML 을 따로 만들면 실제 영상과 조금씩 어긋나기 시작한다.
    if (req.method === 'GET' && p === '/slide.html') return serveFile(res, TEMPLATE);

    if (req.method === 'GET' && p.startsWith('/video/')) {
      const id = parseInt(p.slice('/video/'.length), 10);
      const f = findVideo(id);
      if (!f) return send(res, 404, { error: '아직 렌더된 영상이 없습니다' });
      return serveVideo(req, res, f);
    }

    // ---- 계정(페르소나) ----
    if (req.method === 'GET' && p === '/api/accounts') {
      try { return send(res, 200, { accounts: loadAccounts() }); }
      catch (e) { return send(res, 500, { error: e.message }); }
    }

    // ---- 쇼츠 목록·상세 ----
    if (req.method === 'GET' && p === '/api/shorts') {
      const status = url.searchParams.get('status');
      const rows = status && status !== 'all'
        ? db.prepare('SELECT * FROM shorts WHERE status=? ORDER BY id DESC').all(status)
        : db.prepare('SELECT * FROM shorts ORDER BY id DESC').all();
      const counts = Object.fromEntries(
        db.prepare('SELECT status, COUNT(*) n FROM shorts GROUP BY status').all().map(r => [r.status, r.n])
      );
      return send(res, 200, { shorts: rows.map(shortRow), counts, total: rows.length });
    }

    if (req.method === 'GET' && /^\/api\/shorts\/\d+$/.test(p)) {
      const id  = parseInt(p.split('/').pop(), 10);
      const row = db.prepare('SELECT * FROM shorts WHERE id=?').get(id);
      if (!row) return send(res, 404, { error: `#${id} 를 찾지 못했습니다` });
      let slides = [];
      try { slides = JSON.parse(row.script); } catch {}
      // 이 대본이 어느 기사에서 나왔는지 같이 준다. 화면에서 출처를 확인할 수 있어야 한다.
      const news = db.prepare('SELECT id,title,link,publisher,published_at FROM news WHERE used_by=?').get(id) || null;
      return send(res, 200, { ...shortRow(row), slides, news });
    }

    // ---- 생성 ----
    if (req.method === 'POST' && p === '/api/generate') {
      const { account, topic, news } = await readBody(req);
      const jobId = startJob('대본 생성', async say => {
        say(`${account || '(무작위 계정)'} · ${news ? '뉴스 소재' : (topic || '무작위 주제')}`);
        const r = await generateShort({ account, topic: topic || undefined, news: !!news });
        say(`✓ #${r.id} "${r.title}"`);
        return { id: r.id, title: r.title };
      });
      return send(res, 202, { jobId });
    }

    // ---- 상태 변경 ----
    if (req.method === 'POST' && /^\/api\/shorts\/\d+\/(approve|unapprove)$/.test(p)) {
      const [, , , idStr, act] = p.split('/');
      const id = parseInt(idStr, 10);
      const row = db.prepare('SELECT status FROM shorts WHERE id=?').get(id);
      if (!row) return send(res, 404, { error: `#${id} 없음` });
      // rendered/published 를 pending 으로 되돌리지 않는다. 이미 만들어진 영상과 어긋난다.
      if (act === 'approve' && row.status !== 'pending')
        return send(res, 400, { error: `#${id} 는 지금 ${row.status} 상태라 승인 대상이 아닙니다` });
      if (act === 'unapprove' && row.status !== 'approved')
        return send(res, 400, { error: `#${id} 는 approved 가 아닙니다` });
      db.prepare('UPDATE shorts SET status=?, error=NULL WHERE id=?')
        .run(act === 'approve' ? 'approved' : 'pending', id);
      return send(res, 200, { ok: true });
    }

    if (req.method === 'POST' && /^\/api\/shorts\/\d+\/render$/.test(p)) {
      const id = parseInt(p.split('/')[3], 10);
      const row = db.prepare('SELECT status FROM shorts WHERE id=?').get(id);
      if (!row) return send(res, 404, { error: `#${id} 없음` });
      if (row.status === 'rendering') return send(res, 409, { error: `#${id} 는 이미 렌더 중입니다` });
      const jobId = startJob(`#${id} 렌더`, async say => {
        say('크롬으로 슬라이드를 찍고 ffmpeg 로 잇습니다 — 1~2분 걸립니다');
        const out = await renderShort(id);
        say(`✓ ${path.basename(out)}`);
        return { id, file: path.basename(out) };
      });
      return send(res, 202, { jobId });
    }

    if (req.method === 'POST' && /^\/api\/shorts\/\d+\/publish$/.test(p)) {
      const id = parseInt(p.split('/')[3], 10);
      const jobId = startJob(`#${id} 게시`, async say => {
        say('유튜브·인스타로 올립니다');
        await publishShort(id);
        say('✓ 게시 완료');
        return { id };
      });
      return send(res, 202, { jobId });
    }

    if (req.method === 'DELETE' && /^\/api\/shorts\/\d+$/.test(p)) {
      const id = parseInt(p.split('/').pop(), 10);
      // 영상 파일도 같이 지운다. DB 만 지우면 output/ 에 고아 mp4 가 쌓인다.
      removeVideos(id);
      // 이 대본이 소진 처리한 기사를 풀어준다. 안 그러면 그 기사는 영영 안 쓰인다.
      db.prepare('UPDATE news SET used_by=NULL WHERE used_by=?').run(id);
      db.prepare('DELETE FROM shorts WHERE id=?').run(id);
      return send(res, 200, { ok: true });
    }

    // ---- 뉴스 ----
    if (req.method === 'GET' && p === '/api/news') {
      const account = url.searchParams.get('account');
      const rows = db.prepare(`
        SELECT n.id, n.account, n.title, n.publisher, n.link, n.published_at, n.used_by,
               m.age_days, m.readable, m.cluster
        FROM news n LEFT JOIN news_meta m ON m.news_id = n.id
        ${account && account !== 'all' ? 'WHERE n.account = ?' : ''}
        ORDER BY COALESCE(m.published_ts, n.published_at) DESC LIMIT 60
      `).all(...(account && account !== 'all' ? [account] : []));
      const stat = db.prepare(`
        SELECT COUNT(*) total, SUM(used_by IS NULL) unused FROM news
      `).get();
      return send(res, 200, { news: rows, ...stat });
    }

    if (req.method === 'POST' && p === '/api/news/fetch') {
      const jobId = startJob('뉴스 수집', async say => {
        const r = await fetchNews({ verbose: false });
        const pruned = prune();
        const c = curate({ verbose: false });
        say(`✓ 신규 ${r.added}건${pruned ? ` · 오래된 ${pruned}건 정리` : ''} · 본문가능 ${c.readable} · 사건 ${c.groups}묶음`);
        return { added: r.added, ...c };
      });
      return send(res, 202, { jobId });
    }

    // ---- 설정 ----
    if (req.method === 'GET' && p === '/api/settings') {
      const rows = db.prepare('SELECT key, value FROM settings').all();
      return send(res, 200, Object.fromEntries(rows.map(r => [r.key, r.value])));
    }

    if (req.method === 'POST' && p === '/api/settings') {
      const body = await readBody(req);
      const allowed = ['publish_time', 'auto_approve', 'publish_youtube', 'publish_instagram', 'use_news'];
      for (const [k, v] of Object.entries(body)) if (allowed.includes(k)) setSetting(k, v);
      return send(res, 200, { ok: true });
    }

    // ---- 작업 상태 ----
    if (req.method === 'GET' && /^\/api\/jobs\/\d+$/.test(p)) {
      const job = jobs.get(parseInt(p.split('/').pop(), 10));
      if (!job) return send(res, 404, { error: '작업을 찾지 못했습니다 (이미 정리되었을 수 있습니다)' });
      return send(res, 200, job);
    }

    // ---- 결과 폴더 열기 ----
    if (req.method === 'POST' && p === '/api/open-output') {
      fs.mkdirSync(OUTPUT_DIR, { recursive: true });
      spawn('open', [OUTPUT_DIR], { detached: true }).unref();
      return send(res, 200, { ok: true });
    }

    // 그 외 정적 파일
    if (req.method === 'GET') {
      const file = path.join(PUBLIC_DIR, p.replace(/^\/+/, ''));
      if (file.startsWith(PUBLIC_DIR) && fs.existsSync(file) && fs.statSync(file).isFile())
        return serveFile(res, file);
    }

    send(res, 404, { error: `${req.method} ${p} 없음` });
  } catch (err) {
    send(res, 500, { error: err.message });
  }
});

server.listen(PORT, () => {
  console.log(`\n🎬 쇼츠 생성기 실행 중`);
  console.log(`   브라우저에서 열기 →  http://localhost:${PORT}\n`);
});
