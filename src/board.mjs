/**
 * board.mjs — 쇼츠 승인 보드
 *
 * 생성된 쇼츠를 슬라이드 미리보기와 함께 늘어놓고 승인/거절한다.
 * 스케줄러는 status 가 'approved' 인 것만 렌더·발행하므로, 이 보드가 없으면
 * 대본만 쌓이고 영상은 나가지 않는다.
 *
 * 실행:  npm run board   →  http://localhost:4321
 * 포트:  BOARD_PORT 로 바꿀 수 있다.
 *
 * 미리보기는 templates/slide.html 을 iframe 으로 띄우고 renderSlide 를 직접 부른다.
 * 같은 오리진이라 부모에서 호출할 수 있고, 실제 렌더와 같은 화면이 나온다.
 */
import 'dotenv/config';
import http from 'node:http';
import path from 'node:path';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import db from './db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.BOARD_PORT || 4321);

const json = (res, code, body) => {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
};

const readBody = req => new Promise(resolve => {
  let d = ''; req.on('data', c => d += c); req.on('end', () => {
    try { resolve(JSON.parse(d || '{}')); } catch { resolve({}); }
  });
});

/* 규격 §4-6: hook 은 2줄·줄당 한글 14자. 넘치면 렌더에서 글자가 넘친다.
   대본이 실제로 지키는지 여기서 세어 경고로 띄운다. */
function lint(slides) {
  const warn = [];
  slides.forEach((s, i) => {
    const lines = String(s.text || '').split('\n');
    if (s.type === 'hook') {
      if (lines.length > 2) warn.push(`${i + 1}번 hook ${lines.length}줄 (2줄 권장)`);
      lines.forEach(l => { if (l.length > 14) warn.push(`${i + 1}번 hook "${l.slice(0, 12)}…" ${l.length}자 (14자 초과)`); });
    } else {
      if (lines.length > 3) warn.push(`${i + 1}번 ${s.type} ${lines.length}줄 (3줄 초과)`);
    }
    (s.items || []).forEach((it, k) => {
      if (String(it).length > 22) warn.push(`${i + 1}번 항목 ${k + 1} ${String(it).length}자 (22자 초과)`);
    });
  });
  return warn;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);

  if (url.pathname === '/api/list') {
    const rows = db.prepare(
      'SELECT id,title,topic,status,cta_type,script,scheduled_date,error,dup_warn FROM shorts ORDER BY id DESC'
    ).all();
    return json(res, 200, rows.map(r => {
      let slides = [];
      try { slides = JSON.parse(r.script || '[]'); } catch {}
      return { ...r, script: undefined, slides, warn: lint(slides) };
    }));
  }

  /* 발행 설정. 기존 DB 는 publish_* 가 'true' 로 남아 있을 수 있다
     (seed 는 INSERT OR IGNORE 라 기존 값을 덮지 않는다).
     토큰만 채우면 자동 발행이 켜지는 상태라, 여기서 눈에 보이게 하고 끌 수 있게 한다. */
  if (url.pathname === '/api/settings') {
    if (req.method === 'POST') {
      const { key, value } = await readBody(req);
      const allowed = ['publish_youtube', 'publish_instagram', 'youtube_privacy', 'auto_approve'];
      if (!allowed.includes(key)) return json(res, 400, { error: '허용되지 않은 설정입니다' });
      db.prepare('INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
        .run(key, String(value));
      return json(res, 200, { key, value });
    }
    const rows = db.prepare('SELECT key,value FROM settings').all();
    return json(res, 200, Object.fromEntries(rows.map(r => [r.key, r.value])));
  }

  if (url.pathname === '/api/status' && req.method === 'POST') {
    const { id, status } = await readBody(req);
    if (!id || !['approved', 'rejected', 'pending'].includes(status)) {
      return json(res, 400, { error: 'id 와 status(approved|rejected|pending) 가 필요합니다' });
    }
    db.prepare('UPDATE shorts SET status=? WHERE id=?').run(status, id);
    return json(res, 200, { id, status });
  }

  // templates/ 아래 정적 파일 (미리보기용 slide.html)
  if (url.pathname.startsWith('/templates/')) {
    const f = path.join(ROOT, url.pathname);
    if (f.startsWith(path.join(ROOT, 'templates')) && existsSync(f)) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(readFileSync(f));
    }
    res.writeHead(404); return res.end('not found');
  }

  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(PAGE);
});

server.listen(PORT, () => console.log(`[Board] http://localhost:${PORT}`));

const PAGE = `<!doctype html>
<meta charset="utf-8"><title>쇼츠 승인 보드</title>
<style>
  *{margin:0;padding:0;box-sizing:border-box}
  body{background:#151517;color:#ececed;padding:26px 22px 60px;
       font-family:"Pretendard","Apple SD Gothic Neo",sans-serif}
  h1{font-size:21px;font-weight:800;letter-spacing:-0.03em}
  .sub{color:#8b8b92;font-size:13px;margin-top:6px}
  .card{background:#1d1d20;border:1px solid #2e2e33;border-radius:10px;margin-top:20px;overflow:hidden}
  .hd{display:flex;align-items:center;gap:12px;padding:13px 16px;border-bottom:1px solid #2e2e33}
  .id{font-size:12px;color:#8b8b92;font-weight:700}
  .ti{font-size:15px;font-weight:700}
  .st{font-size:11px;font-weight:800;letter-spacing:.08em;padding:4px 9px;border-radius:3px}
  .st.pending{background:#4a3f22;color:#E8C468}
  .st.approved{background:#22402f;color:#5FBF9B}
  .st.rejected{background:#432527;color:#E07A7A}
  .st.rendered,.st.published{background:#26364a;color:#79AEE0}
  .acct{margin-left:auto;font-size:12px;color:#8b8b92}
  .btns{display:flex;gap:8px;padding:0 16px 0 0}
  button{font:inherit;font-size:12.5px;font-weight:700;padding:7px 14px;border:1px solid #3a3a42;
         background:#26262b;color:#ececed;border-radius:5px;cursor:pointer}
  button.ok{background:#1f4535;border-color:#2f6a51;color:#8FE0C0}
  button.no{background:#43262a;border-color:#6a3138;color:#E8A0A0}
  button:hover{filter:brightness(1.15)}
  .warn{margin:0 16px 12px;padding:10px 12px;background:#3a2a1c;border:1px solid #5a4128;
        border-radius:6px;font-size:12px;line-height:1.7;color:#E8C468}
  .warn.dup{background:#3a1f22;border-color:#6a3138;color:#E8A0A0;margin-top:12px}
  .slides{display:flex;gap:10px;overflow-x:auto;padding:14px 16px}
  .sl{flex:none;width:190px}
  iframe{width:1080px;height:1920px;border:0;transform:scale(0.176);transform-origin:top left;
         display:block;background:#000}
  .frame{width:190px;height:338px;overflow:hidden;background:#000}
  .cap{margin-top:6px;font-size:11px;color:#8b8b92;text-align:center}
  .empty{color:#8b8b92;font-size:13.5px;margin-top:24px;line-height:1.8}
  .cfg{margin-top:16px;padding:12px 16px;background:#1d1d20;border:1px solid #2e2e33;
       border-radius:10px;display:flex;gap:22px;align-items:center;flex-wrap:wrap;font-size:12.5px}
  .cfg .t{font-weight:700;color:#8b8b92}
  .cfg label{display:flex;gap:7px;align-items:center;cursor:pointer}
  .cfg select{font:inherit;background:#26262b;color:#ececed;border:1px solid #3a3a42;
              border-radius:4px;padding:4px 7px}
  .danger{margin-left:auto;color:#E8A0A0;font-weight:700}
</style>
<h1>쇼츠 승인 보드</h1>
<p class="sub">스케줄러는 <b>approved</b> 만 렌더·발행합니다. 여기서 승인하지 않으면 대본만 쌓입니다.</p>
<div id="cfg" class="cfg"></div>
<div id="out"></div>

<script>
const ST = { pending:'대기', approved:'승인', rejected:'거절', rendering:'렌더중', rendered:'렌더완료', published:'발행됨', failed:'실패' };

let ROWS = [];

async function load() {
  const rows = await (await fetch('/api/list')).json();
  ROWS = rows;                       // 미리보기에서 인덱스로 찾아 쓴다
  const out = document.getElementById('out');
  if (!rows.length) {
    out.innerHTML = '<p class="empty">아직 생성된 쇼츠가 없습니다.<br>터미널에서 <code>npm run generate</code> 를 먼저 돌리세요.</p>';
    return;
  }
  out.innerHTML = rows.map((r, ri) => \`
    <div class="card">
      <div class="hd">
        <span class="id">#\${r.id}</span>
        <span class="ti">\${r.title || '(제목 없음)'}</span>
        <span class="st \${r.status}">\${ST[r.status] || r.status}</span>
        <span class="acct">\${r.cta_type || ''}\${r.topic && r.topic !== r.cta_type ? ' · ' + r.topic : ''} · \${r.scheduled_date || ''}</span>
        <span class="btns">
          <button class="ok" onclick="setStatus(\${r.id},'approved')">승인</button>
          <button class="no" onclick="setStatus(\${r.id},'rejected')">거절</button>
          <button onclick="setStatus(\${r.id},'pending')">되돌리기</button>
        </span>
      </div>
      \${r.dup_warn ? '<div class="warn dup">중복 의심 — ' + r.dup_warn + '<br>같은 이야기를 두 번 올리면 채널이 지루해집니다. 거절하고 다시 뽑는 편이 낫습니다.</div>' : ''}
      \${r.warn.length ? '<div class="warn">글자수 규격 경고<br>' + r.warn.join('<br>') + '</div>' : ''}
      <div class="slides">\${r.slides.map((s,i) => \`
        <div class="sl">
          <div class="frame"><iframe src="/templates/slide.html"
            onload="fill(this, \${ri}, \${i})"></iframe></div>
          <div class="cap">\${i+1}. \${s.type}</div>
        </div>\`).join('')}</div>
    </div>\`).join('');
}

/* 같은 오리진이라 iframe 안의 renderSlide 를 직접 부를 수 있다.
   슬라이드 JSON 을 onload 속성에 박으면 안 된다 — 안에 든 따옴표가 속성을 깨뜨려
   미리보기가 빈 화면으로 나온다. 인덱스만 넘기고 여기서 찾아 쓴다. */
function fill(ifr, ri, i) {
  try {
    const slides = ROWS[ri].slides;
    ifr.contentWindow.renderSlide(slides[i], i, slides.length);
  } catch (e) { console.log('preview 실패', e.message); }
}

async function loadCfg() {
  const s = await (await fetch('/api/settings')).json();
  const on = k => s[k] === 'true';
  const live = on('publish_youtube') || on('publish_instagram');
  document.getElementById('cfg').innerHTML = \`
    <span class="t">발행 설정</span>
    <label><input type="checkbox" \${on('publish_youtube') ? 'checked' : ''}
      onchange="setCfg('publish_youtube', this.checked)"> 유튜브</label>
    <label><input type="checkbox" \${on('publish_instagram') ? 'checked' : ''}
      onchange="setCfg('publish_instagram', this.checked)"> 인스타그램</label>
    <label>유튜브 공개범위
      <select onchange="setCfg('youtube_privacy', this.value)">
        \${['private','unlisted','public'].map(v =>
          \`<option value="\${v}" \${(s.youtube_privacy||'private') === v ? 'selected' : ''}>\${
            {private:'비공개', unlisted:'일부공개', public:'전체공개'}[v]}</option>\`).join('')}
      </select></label>
    \${live ? '<span class="danger">자동 발행이 켜져 있습니다 — 승인·렌더된 것이 실제로 올라갑니다</span>' : ''}\`;
}

async function setCfg(key, value) {
  await fetch('/api/settings', { method:'POST', headers:{'Content-Type':'application/json'},
                                 body: JSON.stringify({ key, value: String(value) }) });
  loadCfg();
}

async function setStatus(id, status) {
  await fetch('/api/status', { method:'POST', headers:{'Content-Type':'application/json'},
                               body: JSON.stringify({ id, status }) });
  load();
}
loadCfg();
load();
</script>`;
