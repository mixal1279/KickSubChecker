import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const wranglerToml = await readFile(new URL('../wrangler.toml', import.meta.url), 'utf8');

test('Cloudflare Worker jest przypięty wyłącznie do kanału ljaylive', () => {
  const configuredIds = [...wranglerToml.matchAll(/^KICK_BROADCASTER_ID\\s*=\\s*"([^"]+)"(?:\\s+#.*)?$/gm)]
    .map((match) => match[1]);

  assert.deepEqual(configuredIds, ['78095619']);
});
