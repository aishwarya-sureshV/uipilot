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

test('grounding: a number in an asserted text may be an interpolation in the source', async () => {
  const { groundedLesson } = await import('../src/review.ts');
  const src = "Text('Page ${page + 1} of $pages · $total total'),";
  assert.equal(groundedLesson('see "Page 1 of 2 · 40 total"', src, ''), true);
  assert.equal(groundedLesson('see "Page 1 of 2 · 40 rows"', src, ''), false);
});

test('grounding: one word of an asserted text may be an interpolation in the source', async () => {
  const { groundedLesson } = await import('../src/review.ts');
  const src = "RowAct('Freeze ${side == 'CREDIT' ? 'Credit' : 'Debit'} Wallet', () => x)";
  assert.equal(groundedLesson('tap "Freeze Credit Wallet"', src, ''), true);
  assert.equal(groundedLesson('tap "Freeze Credit Account"', src, ''), false);
});

test('grounding: an anchored regex is grounded by the same text inside a source string', async () => {
  const { groundedLesson } = await import('../src/review.ts');
  const src = "return { message: `Unfrozen: ${frozen.map((l) => l.linkName).join(', ')}` };";
  assert.equal(groundedLesson('see "/^Unfrozen: .+$/"', src, ''), true);
  assert.equal(groundedLesson('see "/^Refrozen: .+$/"', src, ''), false);
});

test('grounding: a regex claim with wildcards is template-matched against the source', async () => {
  const { groundedLesson } = await import('../src/review.ts');
  const src = "Text('Page ${page + 1} of $pages · $total total'), RowAct('Freeze ${side == 'CREDIT' ? 'Credit' : 'Debit'} Wallet', f)";
  for (const ok of ['/^Page 1 of \\d+ · \\d+ total$/', '/40 total$/', '/^Freeze Credit Wallet/']) assert.equal(groundedLesson(`see "${ok}"`, src, ''), true, ok);
  assert.equal(groundedLesson('see "/^Thaw Credit Purse/"', src, ''), false);
});

test('grounding: a multi-word label may fill one interpolation', async () => {
  const { groundedLesson } = await import('../src/review.ts');
  const src = 'const need = (b, fields) => { if (blank(v)) bad(`${label} is mandatory`); };';
  assert.equal(groundedLesson('see "Retrieval Reference Number is mandatory"', src, ''), true);
  assert.equal(groundedLesson('see "Retrieval Reference Number is optional"', src, ''), false);
});

test('grounding: ids and character classes fill interpolations too', async () => {
  const { groundedLesson } = await import('../src/review.ts');
  const src = "confirmThen('Unfreeze wallets on ${r['id']}', f); Text('Page ${page + 1} of $pages · $total total')";
  assert.equal(groundedLesson('see "/^Unfreeze wallets on TXN001/"', src, ''), true);
  assert.equal(groundedLesson('see "/^Page 1 of 1 · [1-9][0-9]* total$/"', src, ''), true);
  assert.equal(groundedLesson('see "/^Refreeze wallets on TXN001/"', src, ''), false);
});

test('the grounding corpus includes the project translation files outside the code roots', async () => {
  const { sourceCorpus } = await import('../src/review.ts');
  const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const app = mkdtempSync(join(tmpdir(), 'proj-'));
  writeFileSync(join(app, 'pubspec.yaml'), 'name: x');
  mkdirSync(join(app, 'lib'));
  writeFileSync(join(app, 'lib', 'a.dart'), "t('no_clients_match')");
  mkdirSync(join(app, 'assets', 'i18n'), { recursive: true });
  writeFileSync(join(app, 'assets', 'i18n', 'en.json'), '{"no_clients_match":"No clients match these filters"}');
  writeFileSync(join(app, 'assets', 'secret.json'), 'not a translation');
  const c = sourceCorpus([join(app, 'lib')]);
  assert.ok(c.includes('No clients match these filters'));
  assert.ok(!c.includes('not a translation'));
});

test('only English or locale-neutral translation files ground literals', async () => {
  const { englishOrNeutral } = await import('../src/review.ts');
  for (const f of ['/a/lang/en/texts.php', '/a/assets/i18n/en_US.json', '/a/assets/i18n/_app_pending.json', '/a/res/values/strings.xml', '/a/l10n/app_en.arb']) assert.ok(englishOrNeutral(f), f);
  for (const f of ['/a/lang/de/texts.php', '/a/assets/i18n/ru_RU.json', '/a/res/values-fr/strings.xml', '/a/lang/fr_CH/texts.php']) assert.ok(!englishOrNeutral(f), f);
});
