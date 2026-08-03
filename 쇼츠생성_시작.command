#!/bin/bash
# SpeciAI 쇼츠 생성기 실행 (더블클릭)
set -e
cd "$(dirname "$0")"

echo "=== SpeciAI 쇼츠 생성기 ==="

# 1. .env 확인
if [ ! -f .env ]; then
  echo "⚠️  .env 파일이 없습니다. .env.example 을 복사해 만듭니다."
  cp .env.example .env
  echo "   → .env 를 열어 ANTHROPIC_API_KEY 를 넣은 뒤 이 파일을 다시 실행하세요."
  open -e .env 2>/dev/null || true
  exit 0
fi

# 2. 의존성 설치(최초 1회)
if [ ! -d node_modules ]; then
  echo "📦 최초 실행: 패키지 설치 중… (잠시 걸립니다)"
  npm install
fi

# 3. 크롬 확인 — 렌더러가 이미 깔린 크롬을 쓴다(크로미움을 따로 받지 않으려고).
#    없으면 대본까지는 만들 수 있으니 막지 않고 알려만 준다.
CHROME="${CHROME_PATH:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
if [ ! -x "$CHROME" ]; then
  echo "⚠️  크롬을 찾지 못했습니다 ($CHROME)"
  echo "   대본 생성은 되지만 영상 렌더는 실패합니다."
  echo "   크롬을 설치하거나 .env 에 CHROME_PATH 를 넣으세요."
fi

# 4. 서버 실행 + 브라우저 열기
PORT="${PORT:-4174}"
( sleep 1.5; open "http://localhost:${PORT}" ) &
echo "🚀 서버 시작. 종료하려면 이 창에서 Control+C 를 누르세요."
node --env-file=.env src/server.js
