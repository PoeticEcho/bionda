const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const BUNDLE_PATH = path.join(ROOT, 'dist', 'bionda-worker.standalone.js');

const before = fs.existsSync(BUNDLE_PATH) ? fs.readFileSync(BUNDLE_PATH, 'utf8') : null;
execFileSync(process.execPath, [path.join(__dirname, 'build-worker-bundle.js')], { stdio: 'pipe' });
const after = fs.readFileSync(BUNDLE_PATH, 'utf8');

if (before !== after) {
  if (before !== null) fs.writeFileSync(BUNDLE_PATH, before, 'utf8');
  console.error('[오류] dist/bionda-worker.standalone.js가 최신 원본 모듈과 일치하지 않습니다. `npm run build:worker`를 실행하세요.');
  process.exit(1);
}

console.log('[검증 완료] dist/bionda-worker.standalone.js 최신 원본 일치 확인');
