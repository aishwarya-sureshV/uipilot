import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fromGherkin, toGherkin } from '../src/gherkin.ts';
import type { Step } from '../src/dsl.ts';

// The guarantee: every journey step → Gherkin → the IDENTICAL step. A feature file runs exactly the journey.
const steps: Step[] = [
  { do: 'open', screen: 'settlement-list' },
  { do: 'tap', target: 'Get Settlement Configs' },
  { do: 'tap', target: { role: 'button', name: '/^Sub Product:/' } },
  { do: 'tap', target: { role: 'button', name: 'Update', nth: 0 } },
  { do: 'tap', target: { role: 'checkbox', name: 'REFUND_CREDIT' } },
  { do: 'fill', target: { label: 'Enter Field Value' }, value: '${ns}-API-3' },
  { do: 'fill', target: { label: 'Note' }, value: 'say "hi" \\ bye' },
  { do: 'select', target: { role: 'button', name: '/^Settlement Type:/' }, option: 'NEFT' },
  { do: 'select', target: { role: 'button', name: '/^Link Name:/' }, option: 'GIFT-1001-1', search: '1001' },
  { do: 'select', target: { role: 'button', name: '/^Transaction Types:/' }, options: ['REFUND_CREDIT', 'LOAD_CREDIT'], search: 'refund' },
  { do: 'select', target: { role: 'button', name: '/^Transaction Types:/' }, options: ['REFUND_CREDIT'], search: 'refund' },
  { do: 'see', target: { text: 'Page 1 of 2 · 12 total' } },
  { do: 'see', target: { text: '/^Page \\d+ of/' } },
  { do: 'gone', target: { text: '${ns}-UI' } },
  { do: 'text', target: { label: 'Name' }, expect: '${ns}-Edited' },
  { do: 'press', key: 'Escape' },
  { do: 'page', next: 'Next page', find: { text: '${ns}-UI' }, max: 5 },
  { do: 'api', call: 'POST /config/create', repeat: 11, as: 'seeded', body: { name: '${ns}-API-${i}', transactionTypes: ['REFUND_CREDIT'] } },
  { do: 'api', call: 'GET /config/list', query: { field: 'name', value: '${ns}' }, as: 'mine' },
  { do: 'api', call: 'POST /config/revoke', each: 'mine.items', body: { id: '${it.id}' } },
  { do: 'tap', target: { role: 'button', name: '/^Hold to Confirm/' }, holdMs: 2000 },
];

for (const s of steps) {
  test(`round trip: ${s.do} ${JSON.stringify(s).slice(0, 70)}`, () => {
    const g = toGherkin(s);
    assert.deepEqual(fromGherkin(g.text, g.doc), s, `${g.keyword} ${g.text}`);
  });
}
test('sentences read like Gherkin', () => {
  assert.equal(toGherkin(steps[1]).text, 'I tap "Get Settlement Configs"');
  assert.equal(toGherkin(steps[8]).text, 'I search "1001" and choose "GIFT-1001-1" in the button "/^Link Name:/"');
  assert.equal(toGherkin(steps[11]).keyword, 'Then');
  assert.match(toGherkin(steps[10]).text, /^I search "refund" and tick "REFUND_CREDIT"/);
  assert.equal(toGherkin(steps.at(-1)!).text, 'I press and hold the button "/^Hold to Confirm/" for 2000 ms');
});
