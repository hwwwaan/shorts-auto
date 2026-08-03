import 'dotenv/config';
import puppeteer from 'puppeteer-core';
import ffmpeg from 'fluent-ffmpeg';
import ffmpegPath from 'ffmpeg-static';
import { fileURLToPath } from 'url';
import path from 'path';
import fs from 'fs';
import db from './db.js';
import { videoPath, removeVideos, OUTPUT_DIR } from './videofile.js';

const __dirname  = path.dirname(fileURLToPath(import.meta.url));
const TEMPLATE   = path.resolve(__dirname, '..', 'templates', 'slide.html');
const SLIDE_SEC  = 4;
const FPS        = 30;

ffmpeg.setFfmpegPath(ffmpegPath);

export async function renderShort(shortId) {
  const short = db.prepare('SELECT * FROM shorts WHERE id = ?').get(shortId);
  if (!short) throw new Error(`Short #${shortId} not found`);

  const slides   = JSON.parse(short.script);
  const slideDir = path.join(OUTPUT_DIR, `s${shortId}`);
  fs.mkdirSync(slideDir, { recursive: true });
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });

  db.prepare("UPDATE shorts SET status='rendering' WHERE id=?").run(shortId);

  try {
    const pngPaths  = await renderSlides(slides, slideDir);
    /* 다시 렌더할 때 옛 파일을 먼저 치운다. 제목이 바뀌었으면 이름도 바뀌므로
       안 지우면 같은 번호의 영상이 두 개 남는다. */
    removeVideos(shortId);
    const outPath   = videoPath(short);
    await buildVideo(pngPaths, outPath);

    for (const p of pngPaths) fs.unlinkSync(p);
    fs.rmdirSync(slideDir);

    db.prepare("UPDATE shorts SET status='rendered' WHERE id=?").run(shortId);
    console.log(`[Renderer] #${shortId} → ${outPath}`);
    return outPath;
  } catch (err) {
    db.prepare("UPDATE shorts SET status='failed', error=? WHERE id=?").run(err.message, shortId);
    throw err;
  }
}

async function renderSlides(slides, slideDir) {
  // puppeteer 전체 패키지는 설치 때 크로미움을 따로 받는다(용량·네트워크 부담).
  // 이미 깔린 크롬을 쓰면 그 단계가 없어진다. 경로는 CHROME_PATH 로 덮을 수 있다.
  const browser = await puppeteer.launch({
    executablePath: process.env.CHROME_PATH
      || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: 'shell',
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
    defaultViewport: { width: 1080, height: 1920, deviceScaleFactor: 1 },
  });

  const page = await browser.newPage();
  await page.goto(`file://${TEMPLATE}`, { waitUntil: 'networkidle0' });

  const pngPaths = [];
  for (let i = 0; i < slides.length; i++) {
    await page.evaluate((slide, idx, total) => window.renderSlide(slide, idx, total), slides[i], i, slides.length);
    await page.evaluate(() => document.fonts.ready);
    await new Promise(r => setTimeout(r, 350));

    const p = path.join(slideDir, `s${String(i).padStart(2, '0')}.png`);
    await page.screenshot({ path: p, type: 'png' });
    pngPaths.push(p);
    console.log(`[Renderer] Slide ${i + 1}/${slides.length}`);
  }

  await browser.close();
  return pngPaths;
}

function buildVideo(pngPaths, outPath) {
  return new Promise((resolve, reject) => {
    const cmd = ffmpeg();
    for (const p of pngPaths) {
      cmd.input(p).inputOption('-loop 1').inputOption(`-t ${SLIDE_SEC}`);
    }

    const n       = pngPaths.length;
    const scales  = pngPaths.map((_, i) => `[${i}:v]scale=1080:1920[v${i}]`).join(';');
    const concat  = pngPaths.map((_, i) => `[v${i}]`).join('') + `concat=n=${n}:v=1:a=0[vout]`;

    cmd
      .complexFilter(`${scales};${concat}`)
      .outputOption('-map [vout]')
      .outputOption('-c:v libx264')
      .outputOption('-preset fast')
      .outputOption('-crf 23')
      .outputOption('-pix_fmt yuv420p')
      .outputOption(`-r ${FPS}`)
      .outputOption('-movflags +faststart')
      .output(outPath)
      .on('end', () => { console.log('[FFmpeg] Done'); resolve(outPath); })
      .on('error', reject)
      .run();
  });
}

const id = process.argv[2];
if (id) {
  renderShort(parseInt(id)).catch(err => { console.error(err.message); process.exit(1); });
}
