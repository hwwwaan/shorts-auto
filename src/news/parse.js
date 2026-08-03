/* RSS/Atom 최소 파서.
   xml2js 같은 의존성을 새로 넣지 않는다 — 이 도구는 지금도 설치가 무거운 편이고,
   RSS 는 구조가 단순해서 항목만 떼어내면 충분하다. */

/* ⚠️ 엔티티가 두 번 인코딩돼 오는 피드가 있다 (`&amp;quot;` → 한 번 풀면 `&quot;`).
   그래서 더 안 바뀔 때까지 되풀이해 푼다. 한 번만 풀면 제목에 &quot; 가 그대로 남는다
   (2026-08-03 실측: 「배틀그라운드 몰입 더 잘 돼&quot;…&apos;」). */
const decode = s => s
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&apos;/g, "'")
  .replace(/&nbsp;/g, ' ').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
  .replace(/&amp;/g, '&');

const strip = s => {
  let x = (s || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, ' ');
  for (let i = 0; i < 3; i++) {
    const y = decode(x);
    if (y === x) break;
    x = y;
  }
  return x.replace(/\s+/g, ' ').trim();
};

const pick = (block, tag) => {
  const m = block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i'));
  return m ? strip(m[1]) : '';
};

/** RSS 2.0 <item> 과 Atom <entry> 를 모두 받는다. */
export function parseFeed(xml) {
  const out = [];
  const blocks = xml.match(/<(item|entry)\b[\s\S]*?<\/\1>/gi) || [];
  for (const b of blocks) {
    // Atom 은 링크가 속성에 있다
    let link = pick(b, 'link');
    if (!link) {
      const m = b.match(/<link[^>]*href="([^"]+)"/i);
      if (m) link = m[1];
    }
    const title = pick(b, 'title');
    if (!title || !link) continue;
    out.push({
      title,
      link,
      summary: pick(b, 'description') || pick(b, 'summary') || pick(b, 'content'),
      published_at: pick(b, 'pubDate') || pick(b, 'published') || pick(b, 'updated') || '',
      publisher: pick(b, 'source') || '',
    });
  }
  return out;
}

/** 같은 기사를 두 번 담지 않기 위한 열쇠.
    제목에서 언론사 꼬리("… - 전자신문")와 기호·공백을 걷어낸 뒤 링크와 합친다. */
export function newsHash(title, link) {
  const t = title.replace(/\s*[-–—|]\s*[^-–—|]{1,20}$/, '')
                 .replace(/[^가-힣a-zA-Z0-9]/g, '')
                 .toLowerCase();
  let host = '';
  try { host = new URL(link).hostname.replace(/^www\./, ''); } catch { host = link.slice(0, 40); }
  return `${t}@${host}`;
}
