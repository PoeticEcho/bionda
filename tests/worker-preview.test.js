const { test } = require('node:test');
const assert = require('node:assert/strict');
const { usePreviewConfig } = require('../scripts/prepare-worker-preview.cjs');

test('미리보기 설정은 지정된 Workers CI 브랜치에서만 선택한다', () => {
  const env = { WORKERS_CI: '1', WORKERS_CI_BRANCH: 'codex/bionda-safety' };
  for (const stage of ['safety', 'consistency', 'operations', 'warning-reliability', 'warning-freshness-15', 'stage2-p2', 'rwis-hud', 'stage3-hotfix', 'warning-empty-confirmation', 'hotfix91', 'warning-notice-10s', 'hotfix93']) {
    assert.equal(usePreviewConfig({ ...env, WORKERS_CI_BRANCH: 'codex/bionda-' + stage }), true);
  }
  for (const change of [{ WORKERS_CI: undefined }, { CF_PAGES: '1' }, { WORKERS_CI_BRANCH: 'main' },
    { WORKERS_CI_BRANCH: 'production' }, { WORKERS_CI_BRANCH: undefined }]) {
    assert.equal(usePreviewConfig({ ...env, ...change }), false);
  }
  const config = require('../wrangler.preview.json');
  assert.equal(config.main, 'cloudflare/preview.mjs');
  for (const section of [config, config.previews]) {
    for (const key of ['durable_objects', 'migrations', 'triggers', 'exports']) assert.equal(section[key], undefined);
  }
});

test('미리보기는 저장소와 예약 작업 없이 동작하고 운영 푸시에 접근하지 않는다', async () => {
  const {default: preview} = await import('../cloudflare/preview.mjs');
  assert.equal(preview.scheduled, undefined);
  const trap = { getByName() { assert.fail('운영 저장소 접근'); } };
  const env = { WEATHER_ALERT_COLLECTION: trap, AWS_REFRESH: trap, ROAD_WEB_PUSH: 'live', ALERT_COLLECTION_READS: '1' };
  const read = path => preview.fetch(new Request('https://test.invalid/api/' + path), env, {});
  assert.equal((await read('health')).status, 200);
  assert.equal((await read('alert-collection/dashboard')).status, 204);
  assert.equal((await read('alert-collection')).status, 503);
  assert.equal((await read('push/ops')).status, 503);
  assert.equal((await read('rwis/info')).status, 200);
  assert.equal(env.ALERT_COLLECTION_READS, '1');
});
