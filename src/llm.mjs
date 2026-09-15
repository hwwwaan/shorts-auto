/**
 * llm.mjs — 종량제 API ↔ 구독제(claude CLI) 이중화 어댑터 (ESM)
 *
 * cardnews-white/src/claude.mjs 의 검증된 폴백 로직을 마케팅 자동화 공용으로 일반화한 것.
 * 한 인터페이스(generateText)로 종량제 API 와 구독제(claude CLI)를 묶어, API 한도/인증/결제
 * 장애 시 자동으로 구독제로 넘어가게 한다.
 *
 * 프로바이더 선택: 환경변수 LLM_PROVIDER (없으면 CARDNEWS_PROVIDER, 없으면 auto)
 *   auto (기본)  ANTHROPIC_API_KEY 가 있으면 api,
 *                없고 OPENAI_API_KEY 가 있으면 openai,
 *                둘 다 없으면 구독(cli). api 가 치명오류(한도/인증/결제)면 구독으로 자동 폴백.
 *   api          항상 종량제 Anthropic API(@anthropic-ai/sdk).
 *   openai       항상 OpenAI API(openai). 모델은 OPENAI_MODEL (기본 gpt-5.6-terra).
 *   cli          항상 구독제(claude -p 헤드리스). API 키 불필요(Claude Code 로그인만).
 *
 * 공개:
 *   ensureProvider()                                선택된 프로바이더가 실제 쓸 수 있는지 점검(없으면 throw)
 *   generateText(prompt, opts) -> Promise<string>   프롬프트 → 모델 응답 텍스트(코드펜스 제거)
 *     opts: { model, maxTokens, system, image, cwd, timeout, usageTool, usageNote }
 *   PROVIDER                                        현재 설정값
 *
 * 구독제(cli)는 짧은 시간에 몰아 부르면 rate limit 에 걸려 CLI 가 조용히 멈춘다.
 * → 호출 간 최소 간격(pacing) + 타임아웃 시 지수 백오프 재시도로 흡수한다.
 *
 * 토큰 사용량은 _공용/content-pipeline/usage.mjs 원장에 남긴다.
 * 원장이 없거나 기록에 실패해도 생성은 그대로 진행된다 — 부가 기능이 본 작업을 막으면 안 된다.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PROVIDER = (process.env.LLM_PROVIDER || process.env.CARDNEWS_PROVIDER || 'auto').toLowerCase();

// 구독제 rate limit 대비 튜닝값(.env 로 덮어쓰기 가능)
const MIN_GAP_MS  = Number(process.env.LLM_MIN_GAP_MS  || 4000);   // CLI 호출 사이 최소 간격
const CLI_TIMEOUT = Number(process.env.LLM_CLI_TIMEOUT || 120000);
const CLI_BACKOFFS = [0, 20000, 45000];  // 타임아웃/일시오류 시 시도 사이 대기(=최대 3회 시도)
// OpenAI 는 가끔 빈 content 를 준다. CLI 만큼 오래 기다릴 필요는 없다(=최대 3회 시도).
const OPENAI_BACKOFFS = [0, 2000, 6000];

let _apiDisabled = false;   // auto 모드에서 API 가 치명오류로 죽으면 이 프로세스 동안 cli 로 고정
let _lastCliEndedAt = 0;    // pacing 기준 시각

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/* ── 사용량 원장 ──────────────────────────────────────────────
   _공용 아래에 있어서 없을 수도 있다. 한 번만 시도하고, 없으면 조용히 끈다. */
const USAGE_MJS = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../_공용/content-pipeline/usage.mjs'
);
let _usage;                 // undefined = 아직 안 봄, null = 없음
async function usage() {
  if (_usage !== undefined) return _usage;
  try { _usage = await import(`file://${USAGE_MJS}`); }
  catch { _usage = null; }
  return _usage;
}
async function logUsage(fn, ...args) {
  const u = await usage();
  if (u) try { u[fn](...args); } catch { /* 원장 실패는 무시 */ }
}

// 응답이 ```...``` 코드블록으로 감싸여 오면 벗긴다(HTML/JSON 그대로 쓰려고).
function stripFences(s) {
  let t = String(s).trim();
  if (t.startsWith('```')) t = t.replace(/^```[^\n]*\n/, '').replace(/\n```$/, '').trim();
  return t;
}

// 재시도해도 안 풀리는 치명 오류(한도/인증/결제/로그인 만료) 판정 — 메시지/상태 기반.
export function isFatalError(err) {
  const status = err?.status;
  const text = String(err?.message || err || '');
  if (status === 401 || status === 403) return true;
  if (/invalid x-api-key|authentication_error/i.test(text)) return true;        // Anthropic 키 인증
  if (/invalid_api_key|insufficient_quota|exceeded your current quota/i.test(text)) return true; // OpenAI 키·한도
  if (/not logged in|please run.*login|\/login|unauthorized|로그인/i.test(text)) return true; // 구독 로그인 만료
  if (/usage limit|regain access|credit balance|billing/i.test(text)) return true; // 한도·결제
  return false;
}

// 종량제 모델 id ↔ 구독 CLI alias 변환
function cliModelAlias(model) {
  const m = String(model || '').toLowerCase();
  if (m.includes('haiku')) return 'haiku';
  if (m.includes('opus'))  return 'opus';
  return 'sonnet';
}
function apiModelId(model) {
  const m = String(model || '');
  if (m === 'sonnet') return 'claude-sonnet-4-6';
  if (m === 'haiku')  return 'claude-haiku-4-5-20251001';
  return m || 'claude-sonnet-4-6';
}

// ── 구독제: claude -p 헤드리스 (동기 spawn) 1회 ───────────────
function cliOnce(prompt, { image, system, model, cwd, timeout }) {
  let fullPrompt = system ? `${system}\n\n${prompt}` : prompt;
  if (image) fullPrompt = `먼저 이 이미지 파일을 읽어 화면을 분석하세요: ${image}\n\n${fullPrompt}`;

  // --strict-mcp-config: 콘텐츠 생성엔 MCP 불필요. 서브프로세스 시작 때 MCP 서버 로딩하다
  // 멈추는 것을 차단. 비전은 Read 만 허용해 헤드리스 권한 프롬프트로 막히지 않게.
  const args = ['-p', fullPrompt, '--model', cliModelAlias(model), '--output-format', 'text', '--strict-mcp-config'];
  if (image) args.push('--allowedTools', 'Read');

  // 구독제는 로그인(OAuth) 인증을 써야 한다. ANTHROPIC_API_KEY 가 환경에 있으면 claude CLI 가
  // 구독 대신 그 키를 쓰는데, 그 키가 만료/무효이면(=폴백을 부른 바로 그 원인) 구독 폴백까지 무력화된다.
  // → cli 서브프로세스에서는 API 키를 제거해 반드시 구독 로그인으로 동작하게 한다.
  const cliEnv = { ...process.env };
  delete cliEnv.ANTHROPIC_API_KEY;
  delete cliEnv.ANTHROPIC_AUTH_TOKEN;

  const r = spawnSync('claude', args, {
    encoding: 'utf8', cwd, env: cliEnv, maxBuffer: 16 * 1024 * 1024, timeout,
  });

  if (r.error) {
    if (r.error.code === 'ETIMEDOUT') { const e = new Error(`구독 응답 시간 초과(${timeout}ms) — rate limit 추정`); e.transient = true; throw e; }
    throw new Error(`claude 실행 실패: ${r.error.message}`);
  }
  if (r.status !== 0) {
    const msg = (r.stderr || r.stdout || '').trim() || (r.signal ? `시그널 ${r.signal} 종료` : `exit ${r.status}`);
    const e = new Error(msg);
    if (!isFatalError(e) && r.status === null) e.transient = true; // 시그널/스톨 등은 재시도 대상
    throw e;
  }
  const out = stripFences(r.stdout);
  if (!out) { const e = new Error('구독 응답이 비어 있음'); e.transient = true; throw e; }
  return out;
}

// 구독제: pacing + 백오프 재시도로 감싼 호출
async function viaCli(prompt, opts) {
  const wait = MIN_GAP_MS - (Date.now() - _lastCliEndedAt);
  if (wait > 0) await sleep(wait); // 직전 호출과 최소 간격 유지(버스트 rate limit 회피)

  let lastErr;
  for (let i = 0; i < CLI_BACKOFFS.length; i++) {
    if (CLI_BACKOFFS[i] > 0) await sleep(CLI_BACKOFFS[i]);
    try {
      const out = cliOnce(prompt, opts);
      /* 구독제는 토큰 수를 돌려주지 않는다. 호출 횟수만 남긴다 —
         구독제는 어차피 정액이라 금액이 아니라 빈도가 관심사다. */
      await logUsage('record', {
        tool: opts.usageTool, provider: 'cli', model: cliModelAlias(opts.model), note: opts.usageNote,
      });
      return out;
    } catch (e) {
      lastErr = e;
      if (isFatalError(e)) throw e;          // 한도/인증 → 재시도 무의미, 즉시 상위로
      if (!e.transient) throw e;             // 일시오류 아님 → 상위 로직에 맡김
      // 일시오류(stall/timeout) → 다음 백오프로 재시도
    } finally {
      _lastCliEndedAt = Date.now();
    }
  }
  throw lastErr;
}

// ── 종량제: @anthropic-ai/sdk ─────────────────────────────────
let _anthropic = null;
async function getApiClient() {
  if (!process.env.ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY 가 없습니다(api 모드).');
  if (!_anthropic) {
    const { default: Anthropic } = await import('@anthropic-ai/sdk');
    _anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  }
  return _anthropic;
}

async function viaApi(prompt, { image, system, model, maxTokens, usageTool, usageNote }) {
  const client = await getApiClient();
  const content = image
    ? [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: readFileSync(image).toString('base64') } },
        { type: 'text', text: prompt },
      ]
    : prompt;
  const req = { model: apiModelId(model), max_tokens: maxTokens || 2000, messages: [{ role: 'user', content }] };
  if (system) req.system = system;
  const msg = await client.messages.create(req);
  await logUsage('recordAnthropic', msg, { tool: usageTool, note: usageNote });
  const out = stripFences(msg.content?.[0]?.text || '');
  if (!out) throw new Error('API 응답이 비어 있음');
  return out;
}

// ── 종량제: OpenAI ────────────────────────────────────────────
let _openai = null;
async function getOpenAiClient() {
  if (!process.env.OPENAI_API_KEY) throw new Error('OPENAI_API_KEY 가 없습니다(openai 모드).');
  if (!_openai) {
    const { default: OpenAI } = await import('openai');
    _openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
  }
  return _openai;
}

// Anthropic 쪽 alias(sonnet/haiku/opus)가 그대로 넘어와도 OpenAI 모델로 돌려놓는다.
function openAiModelId(model) {
  const m = String(model || '').toLowerCase();
  if (!m || m === 'sonnet' || m === 'haiku' || m === 'opus' || m.startsWith('claude')) {
    return process.env.OPENAI_MODEL || 'gpt-5.6-terra';
  }
  return model;
}

async function viaOpenAi(prompt, { image, system, model, maxTokens, usageTool, usageNote }) {
  const client = await getOpenAiClient();
  const content = image
    ? [
        { type: 'text', text: prompt },
        { type: 'image_url', image_url: { url: `data:image/png;base64,${readFileSync(image).toString('base64')}` } },
      ]
    : prompt;
  const messages = [];
  if (system) messages.push({ role: 'system', content: system });
  messages.push({ role: 'user', content });

  /* **빈 응답에 재시도한다.** 2026-09-15에 쇼츠 생성이 첫 시도에서
     「OpenAI 응답이 비어 있음」 으로 죽었는데, 같은 조건으로 다시 부르니 정상이었다.
     가끔 빈 content 가 오는 것이고, 크론 자리라 그 한 번에 그날 몫이 날아간다.
     내용이 틀려서 나는 오류(400·401·404)는 재시도하지 않는다 — 그건 고쳐야 할 문제다. */
  let last;
  for (let i = 0; i < OPENAI_BACKOFFS.length; i++) {
    if (OPENAI_BACKOFFS[i]) await sleep(OPENAI_BACKOFFS[i]);
    try {
      const res = await client.chat.completions.create({
        model: openAiModelId(model),
        messages,
        max_completion_tokens: maxTokens || 2000,
      });
      await logUsage('recordOpenAi', res, { tool: usageTool, note: usageNote });
      const out = stripFences(res.choices?.[0]?.message?.content || '');
      if (out) return out;
      last = new Error('OpenAI 응답이 비어 있음');
      console.warn('[LLM] 빈 응답 — 다시 시도합니다 (' + (i + 1) + '/' + OPENAI_BACKOFFS.length + ')');
    } catch (e) {
      const code = e?.status ?? e?.response?.status;
      const 다시 = code === undefined || code === 429 || code >= 500;
      if (!다시) throw e;
      last = e;
      console.warn('[LLM] 일시 오류(' + (code ?? e.message) + ') — 다시 시도합니다 (' + (i + 1) + '/' + OPENAI_BACKOFFS.length + ')');
    }
  }
  throw last || new Error('OpenAI 호출 실패');
}

// ── 공개 API ──────────────────────────────────────────────────
function pickProvider() {
  if (PROVIDER === 'cli') return 'cli';
  if (PROVIDER === 'api') return 'api';
  if (PROVIDER === 'openai') return 'openai';
  // auto — Anthropic 키가 우선. 없으면 OpenAI, 둘 다 없으면 구독.
  if (_apiDisabled) return 'cli';
  if (process.env.ANTHROPIC_API_KEY) return 'api';
  if (process.env.OPENAI_API_KEY) return 'openai';
  return 'cli';
}

/** 선택된 프로바이더가 실제 사용 가능한지 점검(스크립트 시작 시 1회 권장). */
export function ensureProvider() {
  const p = pickProvider();
  if (p === 'api') {
    if (!process.env.ANTHROPIC_API_KEY) throw new Error('LLM_PROVIDER=api 인데 ANTHROPIC_API_KEY 가 없습니다.');
    return;
  }
  if (p === 'openai') {
    if (!process.env.OPENAI_API_KEY) throw new Error('LLM_PROVIDER=openai 인데 OPENAI_API_KEY 가 없습니다.');
    return;
  }
  const r = spawnSync('claude', ['--version'], { encoding: 'utf8' });
  if (r.error || r.status !== 0) {
    throw new Error('claude CLI 를 실행할 수 없습니다(구독제). Claude Code 로그인 필요: `claude` 실행 → 로그인. 또는 .env 에 CLAUDE_CODE_OAUTH_TOKEN.');
  }
}

/**
 * 프롬프트를 보내고 모델 응답 텍스트를 반환(async).
 * @param {string} prompt
 * @param {object} [opts]
 * @param {string} [opts.model]      종량제 모델 id 또는 sonnet/haiku/opus alias (기본 sonnet)
 * @param {number} [opts.maxTokens]  API 최대 출력 토큰 (기본 2000)
 * @param {string} [opts.system]     시스템 프롬프트(있으면 cli 에선 프롬프트 앞에 합쳐짐)
 * @param {string} [opts.image]      비전 입력 이미지 절대경로
 * @param {string} [opts.cwd]        작업 디렉터리(cli)
 * @param {number} [opts.timeout]    cli 타임아웃 ms
 * @param {string} [opts.usageTool]  사용량 원장에 남길 기능 이름 (shorts / blog …)
 * @param {string} [opts.usageNote]  원장 메모 (계정 키, 키워드 등)
 */
export async function generateText(prompt, {
  model = 'sonnet', maxTokens = 2000, system, image, cwd, timeout = CLI_TIMEOUT,
  usageTool = 'unknown', usageNote = '',
} = {}) {
  const p = pickProvider();
  const common = { image, system, model, maxTokens, usageTool, usageNote };
  if (p === 'openai') {
    try {
      return await viaOpenAi(prompt, common);
    } catch (e) {
      // auto 모드에서 OpenAI 가 한도/인증으로 죽으면 구독으로 넘긴다.
      if (PROVIDER === 'auto' && isFatalError(e)) {
        _apiDisabled = true;
        console.log(`     ↪︎ OpenAI 사용 불가(${String(e.message).slice(0, 60)}) — 구독제(cli)로 폴백`);
        return viaCli(prompt, { ...common, cwd, timeout });
      }
      throw e;
    }
  }
  if (p === 'api') {
    try {
      return await viaApi(prompt, common);
    } catch (e) {
      // auto 모드: API 가 한도/인증으로 죽으면 구독으로 폴백하고, 이후 호출도 cli 고정.
      if (PROVIDER === 'auto' && isFatalError(e)) {
        _apiDisabled = true;
        console.log(`     ↪︎ API 사용 불가(${String(e.message).slice(0, 60)}) — 구독제(cli)로 폴백`);
        return viaCli(prompt, { ...common, cwd, timeout });
      }
      throw e;
    }
  }
  return viaCli(prompt, { ...common, cwd, timeout });
}
