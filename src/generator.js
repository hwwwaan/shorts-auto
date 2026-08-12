import 'dotenv/config';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { generateText } from './llm.mjs';
import db from './db.js';
import { pickUnused, markUsed } from './news/index.js';
import { research, getBrief } from './news/research.js';

/* 계정·주제·톤은 여기서 정의하지 않는다.
   `_공용/content-pipeline/post-generator/accounts.json` 이 페르소나 SSOT 다.
   그 파일 하나만 고치면 카드뉴스·밈·쇼츠가 같은 톤으로 움직인다. */
const ACCOUNTS_JSON = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../_공용/content-pipeline/post-generator/accounts.json'
);

// export — server.js 가 화면에 계정 목록을 뿌릴 때 같은 함수를 쓴다.
// 여기서 한 번 더 파싱하면 SSOT 가 둘이 된다.
export function loadAccounts() {
  let raw;
  try {
    raw = JSON.parse(readFileSync(ACCOUNTS_JSON, 'utf8'));
  } catch (e) {
    throw new Error(
      `페르소나 파일을 읽지 못했습니다: ${ACCOUNTS_JSON}\n` +
      `(_공용 위치가 바뀌었을 수 있습니다) — ${e.message}`
    );
  }
  const accts = raw.accounts || raw;
  const list = Object.entries(accts).map(([key, a]) => ({
    key,
    label: a.label || key,
    domain: a.domain || 'speciai.team',
    accent: a.accent || '#D85A30',
    audience: a.audience || '',
    voice: a.voice || '',
    topics: a.topics || [],
    guardrails: a.guardrails || [],
    // 워드마크는 도메인 앞부분을 쓴다 (speciai.team → speciai)
    brand: (a.domain || 'speciai').split('.')[0],
  })).filter(a => a.topics.length);

  if (!list.length) throw new Error('accounts.json 에 쓸 수 있는 계정이 없습니다.');
  return list;
}

const pick = arr => arr[Math.floor(Math.random() * arr.length)];

/* ── 중복 방지 (2026-08-12) ──────────────────────────────────
   주제를 무작위로 고르면 주제가 열 개일 때 열 번만 돌려도 절반쯤 겹친다.
   생일 문제 그대로다. 그래서 두 겹으로 막는다.
     1) 주제는 "가장 오래 안 쓴 것" 중에서 고른다
     2) 뽑힌 제목이 기존 제목과 너무 비슷하면 한 번 다시 시킨다
   뉴스 모드에서는 소재를 기사가 정하므로 1)은 건너뛰고 2)만 돈다. */

/** 이 계정이 최근에 만든 것들 (거절된 것도 포함 — 이미 써 본 소재다) */
function recentRows(accountKey, limit = 40) {
  try {
    return db.prepare(`
      SELECT title, topic, created_at FROM shorts
      WHERE cta_type = ? ORDER BY id DESC LIMIT ?
    `).all(accountKey, limit);
  } catch { return []; }
}

/** 오래 안 쓴 주제부터. 한 번도 안 쓴 주제가 있으면 그게 먼저다. */
function pickFreshTopic(acct) {
  const rows = recentRows(acct.key, 60);
  const lastUsed = new Map();          // 주제 → 최근 순번 (작을수록 최근)
  rows.forEach((r, i) => { if (!lastUsed.has(r.topic)) lastUsed.set(r.topic, i); });

  const unused = acct.topics.filter(t => !lastUsed.has(t));
  if (unused.length) return pick(unused);

  // 전부 써봤으면 가장 오래된 쪽 3개 중에서 고른다. 완전 고정 순환은 티가 난다.
  const sorted = [...acct.topics].sort((a, b) => (lastUsed.get(b) ?? 99) - (lastUsed.get(a) ?? 99));
  return pick(sorted.slice(0, Math.min(3, sorted.length)));
}

/** 제목 비교용 정규화 — 공백·기호·해시태그를 털어낸다 */
const norm = s => String(s).replace(/#\S+/g, '').replace(/[^가-힣a-zA-Z0-9]/g, '').toLowerCase();

/** 글자 2-gram 자카드 유사도. 한국어는 형태소 분석 없이도 이 정도면 걸러진다. */
function similarity(a, b) {
  const grams = s => new Set(Array.from({ length: Math.max(0, s.length - 1) }, (_, i) => s.slice(i, i + 2)));
  const A = grams(norm(a)), B = grams(norm(b));
  if (!A.size || !B.size) return 0;
  let hit = 0;
  for (const g of A) if (B.has(g)) hit++;
  return hit / (A.size + B.size - hit);
}

/** 기존 제목 중 가장 비슷한 것 */
function closest(title, rows) {
  let best = { score: 0, title: null };
  for (const r of rows) {
    const s = similarity(title, r.title);
    if (s > best.score) best = { score: s, title: r.title };
  }
  return best;
}

/* 0.55. 실제 제목으로 재본 값이다.
     "근로계약서 안 쓰면 생기는 일" vs "…생기는 일 3가지"        → 79%  잡힘
     "개인사업자 부가세 신고 기한"  vs "법인 부가세 신고 기한"     → 40%  안 잡힘 (맞다, 다른 글이다)
     "근로계약서 미작성 과태료"     vs "근로계약서 안 쓰면 과태료" → 33%  못 잡는다
   마지막 것은 사실상 같은 글인데 글자가 안 겹쳐서 못 잡는다.
   글자만 세는 방식의 한계다 — 여기를 더 낮추면 위의 '다른 글'이 걸린다.
   그래서 기계 검사는 '거의 같은 제목'만 막고, 나머지는 프롬프트에 넣은
   기존 제목 목록이 맡는다. */
const DUP_THRESHOLD = 0.55;

/* 모델이 JSON 앞뒤에 설명을 붙이는 일이 흔하다. 그대로 JSON.parse 하면
   "Unexpected token" 만 나와서 무엇이 잘못됐는지 알 수 없다.
   중괄호 구간만 떼어내 파싱하고, 실패하면 응답 앞부분을 같이 보여준다. */
function parseScript(raw) {
  let parsed;
  try {
    const s = raw.indexOf('{'), e = raw.lastIndexOf('}');
    parsed = JSON.parse(s >= 0 && e > s ? raw.slice(s, e + 1) : raw);
  } catch (err) {
    throw new Error(
      `모델 응답을 JSON 으로 읽지 못했습니다 (${err.message}).\n` +
      `--- 응답 앞부분 ---\n${raw.slice(0, 400)}`
    );
  }
  if (!parsed?.title || !Array.isArray(parsed?.slides) || !parsed.slides.length) {
    throw new Error(`응답에 title 또는 slides 가 없습니다.\n--- 응답 앞부분 ---\n${raw.slice(0, 400)}`);
  }
  return parsed;
}

export async function generateShort({ account, topic, news = false } = {}) {
  const accounts = loadAccounts();
  const acct = account
    ? accounts.find(a => a.key === account) || accounts[0]
    : pick(accounts);

  /* ★ 뉴스 모드 (2026-08-03). news:true 면 아직 안 쓴 기사 하나를 소재로 삼는다.
     기사가 없으면 조용히 평소 주제로 떨어진다 — 소재가 없다고 그날 생성이 통째로
     실패하면 무인 실행에서 빈 날이 생긴다. */
  let article = null, brief = null;
  if (news) {
    article = pickUnused(acct.key);
    if (!article) console.warn(`[Generator] ${acct.key}: 안 쓴 뉴스가 없어 평소 주제로 만듭니다`);
    else {
      /* ★ 리서치 (2026-08-03). 제목 한 줄만 주면 모델이 빈칸을 상상으로 채운다.
         같은 사건 기사와 원문 본문을 같이 주면 그럴 여지가 준다.
         ⚠️ 네트워크 작업이라 실패할 수 있다 — 실패해도 던지지 않는다.
            브리프 없이 제목·요약만으로도 대본은 나와야 한다. */
      brief = getBrief(article.id);
      if (!brief) {
        try { brief = await research(article.id, { verbose: false }); }
        catch (e) { console.warn(`[Generator] 리서치 실패(무시) — ${e.message}`); }
      }
    }
  }

  /* 브리프를 프롬프트에 넣을 만큼만 자른다. 본문을 통째로 넣으면 입력이 커지고,
     모델이 기사 문장을 그대로 베껴 쓸 위험도 커진다. */
  const briefBlock = (() => {
    if (!brief) return '';
    const lines = [];
    if (brief.related > 1) {
      lines.push(`같은 사건을 다룬 다른 기사 ${brief.related}건:`);
      lines.push(...brief.사실.slice(0, 5).map(s => `  · ${s}`));
    }
    const body = (brief.본문 || []).map(b => b.text).join('\n').slice(0, 1800);
    if (body) lines.push('', '원문 발췌:', body);
    return lines.join('\n');
  })();

  // topic 은 문자열(accounts.json 의 topics 항목) 또는 {id,label} 둘 다 받는다.
  // 뉴스 소재가 없고 지정도 없으면 오래 안 쓴 주제를 고른다.
  const topicLabel = article
    ? article.title
    : (typeof topic === 'string' ? topic : (topic?.label || pickFreshTopic(acct)));
  topic = { id: acct.key, label: topicLabel };
  const cta = { link: acct.domain, desc: acct.label };
  const ctaType = acct.key;

  /* 지금까지 먹힌 것을 프롬프트에 넣는다.
     표본이 적으면(3건 미만) 빈 배열이 와서 아무것도 안 붙는다 —
     근거가 부족한 걸 근거처럼 쓰지 않기 위해서다.
     stats 모듈이나 테이블이 없어도 대본 생성은 그대로 돌아가야 한다. */
  let winners = [];
  try {
    const { topPerformers } = await import('./stats.mjs');
    winners = topPerformers(5);
  } catch { /* 아직 성과 수집을 안 붙였으면 그냥 건너뛴다 */ }

  const recent = recentRows(acct.key, 40);

  const winnerBlock = winners.length
    ? `\n지금까지 이 채널에서 조회수가 높았던 제목입니다. 무엇이 통했는지 참고하되 베끼지 마세요.\n${
        winners.map(w => `- ${w.views.toLocaleString()}회 · ${w.title}`).join('\n')}\n`
    : '';

  /* 이미 만든 제목을 보여줘야 겹치지 않게 쓴다.
     안 보여주면 모델은 매번 같은 주제를 같은 각도로 쓴다. */
  const recentBlock = recent.length
    ? `\n이 계정에서 이미 만든 영상입니다. 같은 내용을 다시 쓰지 마세요.\n주제가 같더라도 각도를 바꾸거나, 아직 안 다룬 부분을 잡으세요.\n${
        recent.slice(0, 20).map(r => `- ${r.title}`).join('\n')}\n`
    : '';

  const buildPrompt = (avoid = null) => {
    const avoidBlock = avoid
      ? `\n방금 쓴 "${avoid}" 는 위 목록과 너무 비슷합니다. 완전히 다른 각도로 다시 쓰세요.\n`
      : '';
    return `당신은 ${acct.label} 계정의 YouTube Shorts/Instagram Reels 대본 작성자입니다.

계정: ${acct.key} (${acct.domain})
말투: ${acct.voice}
보는 사람: ${acct.audience}
주제: ${topic.label}
CTA: ${acct.domain}
${article ? `
--- 오늘의 기사 (이 범위 안에서만 쓴다) ---
제목: ${article.title}
요약: ${article.summary || '(요약 없음 — 제목 범위 안에서만 쓸 것)'}
출처: ${article.publisher || new URL(article.link).hostname}
--------------------------------------------
★ 기사에 없는 사실·수치를 덧붙이지 않는다. 기사가 「검토 중」이면 「검토 중」이라고 쓴다.
★ 마지막 cta 슬라이드 sub 첫 줄에 **언론사명만** 적는다.
  「출처」라는 낱말을 붙이지 않는다. 「아이뉴스24」는 맞고 「출처: 아이뉴스24」는 틀리다.
★ 원문 문장을 그대로 옮기지 않는다. 시청자 말로 바꿔 쓴다.
${briefBlock ? `
--- 리서치 자료 ---
${briefBlock}
-------------------
` : ''}
` : ''}

이 계정이 반드시 지켜야 할 것:
${acct.guardrails.map(g => `- ${g}`).join('\n')}
${winnerBlock}${recentBlock}${avoidBlock}

아래 JSON 형식만 출력하세요 (코드블록 없이 순수 JSON):

{
  "title": "제목 50자 이내 #Shorts",
  "slides": [
    {"type": "hook", "text": "강렬한 첫 문장\\n2줄 가능", "sub": "부제목(선택)"},
    {"type": "stat", "big": "출처를 댈 수 있는 값만. 예: 3일", "text": "설명\\n2줄 가능"},
    {"type": "points", "items": ["핵심1", "핵심2", "핵심3"]},
    {"type": "cta", "text": "${cta.link}", "sub": "${cta.desc}\\n지금 시작하기"}
  ]
}

구성:
- 총 5~7 슬라이드: hook 1개로 시작 → stat/points 혼합 → cta 마무리
- hook 은 최대 2줄, 줄당 한글 14자 이내. 나머지 슬라이드도 3줄을 넘기지 않는다
- 첫 문장은 상황 공감으로 연다. "제품이 무엇을 해준다"로 시작하지 않는다

지켜야 할 것 (accounts.json 의 guardrails · design-system/copy-deck.md):
- 검증된 수치만 쓴다. 출처를 댈 수 없으면 stat 슬라이드를 아예 넣지 말 것.
  숫자를 지어내지 않는다
- 겁주기식 과장 금지. "알면 지키고 챙기면 남는다"는 톤으로 쓴다
- 법·세무 내용은 단정하지 않는다. 일반 정보 전제로 쓰고,
  마지막 cta 슬라이드 sub 에 "일반적인 정보입니다. 구체적인 사안은 전문가와 상담하세요."를 넣는다
- 100% · 최고 · 1위 · 무조건 · 완벽 같은 단정 표현을 쓰지 않는다
- 검증 불가한 성과 주장을 하지 않는다

JSON만 출력`;
  };

  // 모델은 llm.mjs 가 프로바이더에 맞게 변환한다.
  // 'sonnet' → Anthropic 은 그대로, OpenAI 는 OPENAI_MODEL 로 치환된다.
  const llmOpts = { model: 'sonnet', maxTokens: 1200, usageTool: 'shorts', usageNote: acct.key };

  let parsed = parseScript(await generateText(buildPrompt(), llmOpts));

  /* 겹치면 한 번만 다시 시킨다. 두 번 세 번 돌리면 토큰만 태우고
     결국 같은 자리를 맴돈다 — 그때는 사람이 주제를 바꾸는 편이 낫다. */
  let dup = closest(parsed.title, recent);
  if (dup.score >= DUP_THRESHOLD) {
    console.log(`[Generator] 기존과 겹칩니다 (${Math.round(dup.score * 100)}%): "${dup.title}" — 다시 시킵니다`);
    const retry = parseScript(await generateText(buildPrompt(parsed.title), llmOpts));
    const retryDup = closest(retry.title, recent);
    if (retryDup.score < dup.score) { parsed = retry; dup = retryDup; }
  }

  const dupWarn = dup.score >= DUP_THRESHOLD
    ? `기존 "${dup.title}" 와 ${Math.round(dup.score * 100)}% 유사`
    : null;

  /* 계정 색·워드마크를 슬라이드마다 실어 보낸다.
     templates/slide.html 이 slide.accent / slide.brand 를 읽으므로
     renderer.js 나 DB 스키마를 건드리지 않고 계정별 변주가 적용된다. */
  parsed.slides = parsed.slides.map(s => ({ ...s, accent: acct.accent, brand: acct.brand }));

  /* 겹치는 게 남아 있으면 자동 승인은 건너뛴다. 사람이 보고 정할 일이다. */
  const autoApprove =
    db.prepare("SELECT value FROM settings WHERE key='auto_approve'").get()?.value === 'true' && !dupWarn;

  /* topic 칸에는 실제 주제를 넣는다.
     예전에는 계정 키가 들어가서 cta_type 과 값이 같았고, 그래서 주제 이력을 볼 수 없었다. */
  const row = db.prepare(`
    INSERT INTO shorts (title, topic, cta_type, script, status, scheduled_date, dup_warn)
    VALUES (?, ?, ?, ?, ?, date('now', '+1 day'), ?)
  `).run(parsed.title, topic.label, ctaType, JSON.stringify(parsed.slides),
         autoApprove ? 'approved' : 'pending', dupWarn);

  // 기사를 소진 처리한다. 안 하면 다음 회차가 같은 기사를 또 뽑는다.
  if (article) markUsed(article.id, row.lastInsertRowid);

  console.log(`[Generator] #${row.lastInsertRowid} "${parsed.title}" · ${topic.label} (${autoApprove ? 'approved' : 'pending'})` +
    (article ? ` ← 뉴스 #${article.id}` : '') +
    (brief ? ` · 리서치 ${brief.related}건/본문 ${(brief.본문 || []).length}건` : ''));
  if (dupWarn) console.log(`            ⚠ ${dupWarn} — 보드에서 확인하세요`);
  return { id: row.lastInsertRowid, topic: topic.label, dupWarn, ...parsed };
}

// ?. 를 붙인다 — 다른 모듈이 import 로 불러올 때 argv[1] 이 없어 죽던 자리다 (2026-08-03)
if (process.argv[1]?.endsWith('generator.js')) {
  // --news 를 주면 뉴스 소재로, 안 주면 종전대로 accounts.json 의 topics 에서 고른다.
  const argv = process.argv.slice(2);
  const news = argv.includes('--news');
  const acctArg = argv.find(a => !a.startsWith('--'));
  generateShort({ news, account: acctArg })
    .catch(err => { console.error(err.message); process.exit(1); });
}
