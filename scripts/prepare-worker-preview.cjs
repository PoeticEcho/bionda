// Workers Builds runs bun install before its fixed "npx wrangler preview" command.
// Only in a temporary CI checkout for these PRs, select the migration-free
// config. Wrangler looks for wrangler.json before wrangler.toml. Never overwrite
// an existing config, change a developer checkout, or redirect main/Pages.
const { copyFileSync, constants, existsSync, readFileSync } = require('node:fs');
const { join } = require('node:path');

function usePreviewConfig(env) {
  return ['1', 'true'].includes(env.WORKERS_CI) && !env.CF_PAGES &&
    /^codex\/bionda-(safety|consistency|operations|warning-reliability|warning-freshness-15|stage2-p2|rwis-hud|stage3-hotfix|warning-empty-confirmation|hotfix91|warning-notice-10s|hotfix93)$/.test(env.WORKERS_CI_BRANCH);
}

if (require.main === module && usePreviewConfig(process.env)) {
  const root = join(__dirname, '..');
  const source = join(root, 'wrangler.preview.json');
  const target = join(root, 'wrangler.json');
  if (!existsSync(target) || !readFileSync(target).equals(readFileSync(source))) {
    copyFileSync(source, target, constants.COPYFILE_EXCL);
  }
  console.log('Bionda PR preview: stateless Worker, no migrations, Cron or push');
}
module.exports = { usePreviewConfig };
