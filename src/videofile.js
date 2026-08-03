/* 영상 파일 이름 한 곳 (2026-08-03 신설).
   예전에는 renderer · server · publisher 가 각자 `short_${id}.mp4` 를 만들어 썼다.
   폴더를 열면 무엇이 무엇인지 알 수 없어 이름에 날짜·계정·제목을 붙였는데,
   그러면서 규칙이 세 군데로 흩어지면 하나만 고쳐도 짝이 끊긴다. 그래서 여기 모은다.

   이름 꼴:  short_07 · 2026-08-03 · team.speciai · 중동 긴장, 우리 물류도 점검할 때.mp4
             └ 코드가 찾는 부분 ┘ └────────── 사람이 읽는 부분 ──────────┘

   ★ 앞의 `short_<번호>` 는 **지우지 말 것.** 조회가 전부 이 조각에 걸려 있다.
     뒤쪽은 마음대로 바꿔도 되고, 사람이 손으로 고쳐도 코드는 계속 찾는다. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const OUTPUT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'output');

/* 파일명에 쓸 수 없거나 셸에서 성가신 글자를 걷어낸다.
   `/` 는 경로 구분자라 반드시 빼야 하고, 맥 파인더는 `:` 를 `/` 로 보여준다. */
function safe(s) {
  return String(s ?? '')
    .replace(/#\S+/g, '')                       // #Shorts 같은 해시태그는 이름에서 뺀다
    .replace(/[\/\\:*?"<>|\n\r\t]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/* 맥 파일명 상한은 255**바이트**다. 한글은 UTF-8 에서 한 자 3바이트라
   글자 수로 자르면 긴 제목에서 넘친다. 바이트로 센다. */
function clip(s, maxBytes) {
  const buf = Buffer.from(s, 'utf8');
  if (buf.length <= maxBytes) return s;
  let out = s;
  while (Buffer.byteLength(out, 'utf8') > maxBytes) out = out.slice(0, -1);
  return out.trim();
}

const pad = id => String(id).padStart(2, '0');

/** 이 대본이 가져야 할 파일 이름. short 행(id·title·topic·created_at)을 받는다. */
export function videoName(short) {
  const date = (short.created_at || '').slice(0, 10) || '날짜미상';
  const acct = safe(short.topic) || '계정미상';
  const title = clip(safe(short.title), 150) || '제목없음';
  return `short_${pad(short.id)} · ${date} · ${acct} · ${title}.mp4`;
}

export const videoPath = short => path.join(OUTPUT_DIR, videoName(short));

/** 번호로 이미 있는 영상을 찾는다. 뒤쪽 설명이 어떻든, 옛 `short_7.mp4` 꼴이든 찾는다.
    없으면 null. */
export function findVideo(id) {
  if (!fs.existsSync(OUTPUT_DIR)) return null;
  const re = new RegExp(`^short_0*${Number(id)}(?=[ ._])`);
  const hit = fs.readdirSync(OUTPUT_DIR).filter(f => f.endsWith('.mp4') && re.test(f));
  if (!hit.length) return null;
  // 같은 번호가 여럿이면(제목을 바꿔 다시 렌더한 경우) 가장 최근 것을 쓴다
  hit.sort((a, b) => fs.statSync(path.join(OUTPUT_DIR, b)).mtimeMs - fs.statSync(path.join(OUTPUT_DIR, a)).mtimeMs);
  return path.join(OUTPUT_DIR, hit[0]);
}

/** 그 번호의 영상을 전부 지운다. 다시 렌더할 때 옛 이름이 남아 둘이 되는 것을 막는다. */
export function removeVideos(id) {
  if (!fs.existsSync(OUTPUT_DIR)) return 0;
  const re = new RegExp(`^short_0*${Number(id)}(?=[ ._])`);
  let n = 0;
  for (const f of fs.readdirSync(OUTPUT_DIR)) {
    if (f.endsWith('.mp4') && re.test(f)) { fs.unlinkSync(path.join(OUTPUT_DIR, f)); n++; }
  }
  return n;
}
