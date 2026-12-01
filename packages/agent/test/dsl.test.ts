import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lint, toTarget, type Journey } from '../src/dsl.ts';
import { render } from '../src/exec.ts';
import type { Slice } from '../src/slice.ts';

const slice = {
  feature: 'X', home: 'Home', entity: { name: 'x' }, notes: [], sources: [],
  screens: [{ id: 'list', file: '', title: 'Things', reach: ['Manage Things'], purpose: '', controls: [{ kind: 'button', label: 'Get Things' }], apis: [] }],
  endpoints: [{ method: 'POST', path: '/thing/create', file: '', purpose: '', body: [{ name: 'name', required: true }, { name: 'type', required: true }], validations: ['Type is mandatory'] },
    { method: 'POST', path: '/thing/:id/revoke', file: '', purpose: '', body: [{ name: 'id', required: true }], validations: [] }],
} as Slice;
const snap = `- button "Get Things"\n- 'button "Type: Select"'`;
const j = (steps: Journey['steps']): Journey => ({ feature: 'X', title: 't', steps });

test('unknown screen and endpoint are errors that list the valid ones', () => {
  const issues = lint(j([{ do: 'open', screen: 'nope' }, { do: 'api', call: 'POST /thing/delete' }]), slice, [snap]);
  assert.equal(issues.filter((x) => x.level === 'error').length, 2);
  assert.match(issues[0].message, /list/);
  assert.match(issues[1].message, /POST \/thing\/create/);
});
test('missing required body field is an error; path params count as present', () => {
  assert.match(lint(j([{ do: 'api', call: 'POST /thing/create', body: { name: 'a' } }]), slice, [snap])[0].message, /requires type/);
  assert.deepEqual(lint(j([{ do: 'api', call: 'POST /thing/7/revoke' }]), slice, [snap]), []);
});
test('regex targets are tested against snapshot NAMES (quoted YAML), unseen labels only warn', () => {
  assert.deepEqual(lint(j([{ do: 'tap', target: { role: 'button', name: '/^Type:/' } }, { do: 'see', target: { text: 'Type is mandatory' } }]), slice, [snap]), []);
  const w = lint(j([{ do: 'tap', target: 'Frobnicate' }]), slice, [snap]);
  assert.equal(w[0].level, 'warn');
});
test('render keeps types for lone variables and stringifies inside text', () => {
  assert.deepEqual(render({ id: '${it.id}', n: '${ns}-${i}', list: '${xs}' }, { it: { id: 7 }, ns: 'qa1', i: 3, xs: [1, 2] }), { id: 7, n: 'qa1-3', list: [1, 2] });
  assert.throws(() => render('${nope}-x', {}), /unknown variable/);
  assert.equal(render('${t.items[0].rrn}', { t: { items: [{ rrn: 'R1' }] } }), 'R1'); // bracket index = dot index
  assert.throws(() => render('x-${t.items[-1]}', { t: {} }), /unsupported variable syntax/); // never typed literally
});
test('JSON regex strings become RegExp targets', () => assert.deepEqual(toTarget({ role: 'button', name: '/^A/i' }), { role: 'button', name: /^A/i, nth: undefined }));
test('an undefined variable fails loudly and lists what exists', () => {
  assert.throws(() => render('${wl.items.0.name}', { wl: { items: [{ id: 1, linkName: 'L' }] } }), /wl\.items\.0 has \[id, linkName\], no "name"/);
});
