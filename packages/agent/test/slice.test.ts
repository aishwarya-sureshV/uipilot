import { test } from 'node:test';
import assert from 'node:assert/strict';
import { featurePattern } from '../src/find.ts';
import { merge } from '../src/slice.ts';
import { extractJson } from '../src/llm.ts';

test('feature pattern matches every spelling, plural included', () => {
  const p = featurePattern('Settlement Config');
  for (const s of ['Settlement Config', 'settlement-configs', 'settlement_config', 'settlementConfig', 'SettlementConfigs']) assert.ok(p.test(s), s);
  assert.ok(!p.test('settlement type'));
});
test('delta merge replaces by id / method+path and appends notes', () => {
  const s = { screens: [{ id: 'a', title: 'A' }], endpoints: [{ method: 'POST', path: '/x', purpose: 'old' }], notes: ['n1'] } as any;
  const m = merge(s, { screens: [{ id: 'a', title: 'A2' } as any, { id: 'b' } as any], endpoints: [{ method: 'post', path: '/x', purpose: 'new' } as any], notes: ['n2'] });
  assert.deepEqual(m.screens.map((x: any) => x.title ?? x.id), ['A2', 'b']);
  assert.equal(m.endpoints.length, 1);
  assert.equal((m.endpoints[0] as any).purpose, 'new');
  assert.deepEqual(m.notes, ['n1', 'n2']);
});
test('JSON is pulled out of prose and fences, braces inside strings ignored', () => {
  assert.deepEqual(extractJson('Sure!\n```json\n{"a":"x}y","b":[1]}\n```'), { a: 'x}y', b: [1] });
});

test('batch union keeps every validation and field, and dedupes screens by route', async () => {
  const { unionMerge } = await import('../src/slice.ts');
  const a = { screens: [{ id: 'list', route: '/x', title: 'X', controls: [{ kind: 'button', label: 'Get' }], apis: ['GET /x'], reach: ['Tile'] }], endpoints: [{ method: 'POST', path: '/x/create', body: [{ name: 'a', required: true }], validations: ['A is mandatory'] }], notes: ['n1'] } as any;
  const b = { screens: [{ id: 'x-list', route: '/x', title: 'X', controls: [{ kind: 'button', label: 'Add' }], apis: ['POST /x/create'], reach: [] }], endpoints: [{ method: 'POST', path: '/x/create', body: [{ name: 'b', required: true }], validations: [] }], notes: ['n2'] } as any;
  const m = unionMerge(a, b);
  assert.equal(m.screens.length, 1);
  assert.deepEqual(m.screens[0].controls.map((c: any) => c.label), ['Get', 'Add']);
  assert.deepEqual(m.endpoints[0].validations, ['A is mandatory']);
  assert.deepEqual(m.endpoints[0].body.map((f: any) => f.name), ['a', 'b']);
});

test('session-limit message gives a wait until the reset time; other errors give none', async () => {
  const { limitWaitMs } = await import('../src/llm.ts');
  const now = new Date(2026, 11, 2, 5, 50);
  assert.equal(limitWaitMs("llm: You've hit your session limit · resets 6:40am", now), 51 * 60_000);
  assert.equal(limitWaitMs("You've hit your session limit · resets 5:10am (Asia/Calcutta)", now), (23 * 60 + 21) * 60_000);
  assert.equal(limitWaitMs('llm: claude exited 1: boom', now), undefined);
});

test('buildIndex runs once per cacheDir when features index in parallel', async () => {
  const { buildIndex } = await import('../src/index.ts');
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = mkdtempSync(join(tmpdir(), 'idx-'));
  writeFileSync(join(root, 'a.ts'), 'export const a = 1;');
  let calls = 0;
  const llm = { json: async () => (calls++, await new Promise((r) => setTimeout(r, 20)), { cards: [{ file: 'a.ts', kind: 'other', summary: 's', features: [], routes: [], calls: [], serves: [], labels: [] }] }) } as any;
  const cache = join(root, '.cache');
  const [x, y, z] = await Promise.all([buildIndex(llm, [root], cache), buildIndex(llm, [root], cache), buildIndex(llm, [root], cache)]);
  assert.equal(calls, 1);
  assert.equal(x, y); assert.equal(y, z);
});

test('a timed-out call is retried once at one effort level lower', async () => {
  const { Llm } = await import('../src/llm.ts');
  // fake harness: sleeps at effort high, answers at medium
  const llm = new Llm({ provider: 'claude-cli', model: 'm', effort: 'high', cli: 'sh', timeoutMs: 500, args: (o) => ['-c', o.effort === 'high' ? 'sleep 5' : `echo '{"result":"ok"}'`] });
  assert.equal(await llm.complete('x', 's', 'u'), 'ok');
  assert.deepEqual(llm.calls.map((c) => c.ok), [false, true]);
});

test('agent source paths resolve whether absolute, root-relative or repo-relative; invented ones drop', async () => {
  const { sourceRel } = await import('../src/slice.ts');
  const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const repo = mkdtempSync(join(tmpdir(), 'src-'));
  const root = join(repo, 'app', 'lib');
  mkdirSync(join(root, 'ui'), { recursive: true });
  writeFileSync(join(root, 'ui', 'a.dart'), '');
  for (const f of [join(root, 'ui/a.dart'), 'ui/a.dart', 'lib/ui/a.dart', 'app/lib/ui/a.dart', './ui/a.dart']) assert.equal(sourceRel([root], f), 'ui/a.dart', f);
  assert.equal(sourceRel([root], 'ui/nope.dart'), undefined);
  assert.equal(sourceRel([root], '../../etc/passwd'), undefined);
});

test('reach labels from discovery are cleaned to what a robot can tap', async () => {
  const { cleanLabel } = await import('../src/slice.ts');
  assert.equal(cleanLabel('Dashboard (sidebar)'), 'Dashboard');
  assert.equal(cleanLabel('Invoices (nav entry; label not visible in code)'), 'Invoices');
  assert.equal(cleanLabel('<client row>'), '*row*');
  assert.equal(cleanLabel('New Client (when the Free plan cap is reached)'), 'New Client');
  assert.equal(cleanLabel('Save or Cancel'), 'Save');
  assert.equal(cleanLabel('Enter Payment'), 'Enter Payment');
});

test('screens sharing a route stay apart when their titles differ (list, full form and checklist on one route)', async () => {
  const { unionMerge } = await import('../src/slice.ts');
  const sc = (id: string, route: string, title: string) => ({ id, route, title, controls: [], apis: [], reach: [] });
  const a = { screens: [sc('list-new', '/clients/new', 'Clients'), sc('form', '/clients/new', 'New Client'), sc('dlg', '', 'Create client')], endpoints: [], notes: [] } as any;
  const m = unionMerge(a, { screens: [sc('checklist', '/clients/new', 'Setup checklist'), sc('dlg2', '', 'Create client')] } as any);
  assert.deepEqual(m.screens.map((s: any) => s.id), ['list-new', 'form', 'dlg', 'checklist', 'dlg2']);
});
