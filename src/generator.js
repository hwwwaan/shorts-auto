import 'dotenv/config';
import Anthropic from '@anthropic-ai/sdk';
import db from './db.js';

const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

const TOPICS = [
  { id: 'contract_review',  label: '계약서 AI 자동 검토' },
  { id: 'legal_ai_intro',   label: '법률 AI 서비스 입문' },
  { id: 'startup_legal',    label: '스타트업 법무 자동화' },
  { id: 'corp_legal',       label: '기업 법무팀 효율화' },
  { id: 'parsely_platform', label: 'Parsely 플랫폼 소개' },
];

const CTA_MAP = {
  community: { link: 'speciai.kr',        desc: '법률 AI 커뮤니티' },
  agent:     { link: 'speciai.kr/agent',  desc: '맞춤형 AI 에이전트' },
  platform:  { link: 'parsely.world',     desc: '법률 AI 플랫폼' },
};

export async function generateShort({ topic, ctaType } = {}) {
  topic   ??= TOPICS[Math.floor(Math.random() * TOPICS.length)];
  ctaType ??= Object.keys(CTA_MAP)[Math.floor(Math.random() * 3)];
  const cta = CTA_MAP[ctaType];

  const prompt = `당신은 ${cta.desc} (${cta.link}) YouTube Shorts/Instagram Reels 콘텐츠 작성자입니다.

주제: ${topic.label}
CTA: ${cta.link}

아래 JSON 형식만 출력하세요 (코드블록 없이 순수 JSON):

{
  "title": "제목 50자 이내 #Shorts",
  "slides": [
    {"type": "hook", "text": "강렬한 첫 문장\\n2줄 가능", "sub": "부제목(선택)"},
    {"type": "stat", "big": "수치 예: 67%", "text": "설명\\n2줄 가능"},
    {"type": "points", "items": ["핵심1", "핵심2", "핵심3"]},
    {"type": "cta", "text": "${cta.link}", "sub": "${cta.desc}\\n지금 시작하기"}
  ]
}

조건:
- 총 5~7 슬라이드: hook 1개로 시작 → stat/points 혼합 → cta 마무리
- 각 슬라이드 텍스트 최대 3줄, 짧고 임팩트 있게
- 구체적 수치/사례 반드시 포함
- JSON만 출력`;

  const res = await client.messages.create({
    model: 'claude-sonnet-4-6',
    max_tokens: 1200,
    messages: [{ role: 'user', content: prompt }],
  });

  let raw = res.content[0].text.trim()
    .replace(/^```json\s*/i, '').replace(/```\s*$/, '').trim();

  const parsed = JSON.parse(raw);

  const autoApprove = db.prepare("SELECT value FROM settings WHERE key='auto_approve'").get()?.value === 'true';

  const row = db.prepare(`
    INSERT INTO shorts (title, topic, cta_type, script, status, scheduled_date)
    VALUES (?, ?, ?, ?, ?, date('now', '+1 day'))
  `).run(parsed.title, topic.id, ctaType, JSON.stringify(parsed.slides), autoApprove ? 'approved' : 'pending');

  console.log(`[Generator] #${row.lastInsertRowid} "${parsed.title}" (${autoApprove ? 'approved' : 'pending'})`);
  return { id: row.lastInsertRowid, ...parsed };
}

if (process.argv[1].endsWith('generator.js')) {
  generateShort().catch(err => { console.error(err.message); process.exit(1); });
}
