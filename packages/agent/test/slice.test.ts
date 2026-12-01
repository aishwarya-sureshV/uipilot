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
