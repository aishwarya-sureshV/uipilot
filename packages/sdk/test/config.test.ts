import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, ConfigError } from '../src/config.ts';

test('refuses with every missing var named', () => {
  assert.throws(() => loadConfig('/nonexistent', { OMNIQA_PERSONA: 'admin' }), (e: Error) =>
    e instanceof ConfigError &&
    e.message.includes('OMNIQA_USER_ADMIN_USERNAME') &&
    e.message.includes('OMNIQA_USER_ADMIN_PASSWORD') &&
    e.message.includes('OMNIQA_BASE_URL'));
});

test('rejects non-numeric knobs instead of NaN', () => {
  const env = { OMNIQA_PERSONA: 'a', OMNIQA_USER_A_USERNAME: 'u', OMNIQA_USER_A_PASSWORD: 'p', OMNIQA_BASE_URL: 'http://x', OMNIQA_ACTION_TIMEOUT_MS: 'soon' };
  assert.throws(() => loadConfig('/nonexistent', env), /OMNIQA_ACTION_TIMEOUT_MS.*"soon"/);
});

test('defaults apply and persona resolves', () => {
  const c = loadConfig('/nonexistent', { OMNIQA_PERSONA: 'ops-lead', OMNIQA_USER_OPS_LEAD_USERNAME: 'u', OMNIQA_USER_OPS_LEAD_PASSWORD: 'p', OMNIQA_BASE_URL: 'http://x' });
  assert.equal(c.persona.username, 'u');
  assert.equal(c.actionTimeoutMs, 10_000);
  assert.equal(c.headless, true);
});
