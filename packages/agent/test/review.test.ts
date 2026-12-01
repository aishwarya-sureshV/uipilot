import { test } from 'node:test';
import assert from 'node:assert/strict';
import { groundedLesson } from '../src/review.ts';

test('a lesson quoting a label nobody has seen is not kept', () => {
  const corpus = "FFButton('Get Settlement Configs') ... 'Settlement config created'";
  assert.ok(groundedLesson('After create, "Settlement config created" shows as a toast', corpus, ''));
  assert.ok(!groundedLesson('Pick "Seeded Wallet Link" in the picker', corpus, '- button "Get Settlement Configs"'));
});

test('the gate fails on invented and bent expectations even if the LLM reviewer says pass', async () => {
  const { review } = await import('../src/review.ts');
  const llm = { json: async () => ({ cases: [], problems: [], pass: true }) } as never;
  const slice = { feature: 'X', home: 'Home', entity: { name: 'x' }, screens: [], endpoints: [], notes: [], sources: [] } as never;
  const firstPlan = { feature: 'X', title: 't', steps: [{ do: 'see', target: { text: 'Settlement config created' } }] } as never;
  const corpus = "toast('Settlement config created')";
  // a heal rewrote the expected message to what the app showed; the source never says it
  const bent = { feature: 'X', title: 't', steps: [{ do: 'see', target: { text: 'Config saved!!' } }] } as never;
  const r1 = await review({ llm, journey: bent, firstPlan, slice, corpus, observed: 'text: Config saved!!' });
  assert.equal(r1.pass, false);
  assert.equal(r1.issues[0].kind, 'masked');
  // an option the journey made up
  const invented = { feature: 'X', title: 't', steps: [{ do: 'select', target: 'Wallet Link', option: 'Seeded Wallet Link' }] } as never;
  assert.equal((await review({ llm, journey: invented, firstPlan, slice, corpus, observed: '' })).issues[0].kind, 'ungrounded');
  // a "gone" whose target never appeared is flagged as proving nothing
  const ev = { visibleBefore: new Map(), everSeen: new Map() };
  const vac = { feature: 'X', title: 't', steps: [{ do: 'gone', target: { text: '${ns} Limit' } }] } as never;
  assert.equal((await review({ llm, journey: vac, firstPlan, slice, corpus, observed: '', evidence: ev })).issues[0].kind, 'vacuous');
});
