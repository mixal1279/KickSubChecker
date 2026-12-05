import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const [wranglerToml, readme, migrationDocs] = await Promise.all([
  readFile(new URL('../wrangler.toml', import.meta.url), 'utf8'),
  readFile(new URL('../README.md', import.meta.url), 'utf8'),
  readFile(new URL('../docs/backend-v2-migration.md', import.meta.url), 'utf8'),
]);

test('Cloudflare Worker i dokumentacja wskazują wyłącznie kanał ljaylive', () => {
  const configuredIds = [...wranglerToml.matchAll(/^KICK_BROADCASTER_ID\s*=\s*"([^"]+)"(?:\s+#.*)?$/gm)]
    .map((match) => match[1]);

  assert.deepEqual(configuredIds, ['78095619']);
  assert.match(readme, /KICK_BROADCASTER_ID\s*=\s*"78095619"/);
  assert.match(migrationDocs, /broadcaster_id\s*=\s*78095619/);
});
