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
test('missing required body field is a warning (the slice may misread defaults); path params count as present', () => {
  const [w] = lint(j([{ do: 'api', call: 'POST /thing/create', body: { name: 'a' } }]), slice, [snap]);
  assert.equal(w.level, 'warn');
  assert.match(w.message, /may require type/);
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

test('required dotted fields are found in nested bodies and array items', async () => {
  const { hasField } = await import('../src/dsl.ts');
  assert.ok(hasField({ settings: { currency_id: '1' } }, 'settings.currency_id'));
  assert.ok(hasField({ 'settings.currency_id': '1' }, 'settings.currency_id'));
  assert.ok(hasField({ contacts: [{ email: 'a@b.c' }] }, 'contacts.*.email'));
  assert.ok(!hasField({ settings: {} }, 'settings.currency_id'));
  assert.ok(!hasField({ contacts: [{}] }, 'contacts.*.email'));
});

test('endpoints match across an API prefix and any parameter spelling, but not across resources', async () => {
  const { samePath } = await import('../src/dsl.ts');
  assert.ok(samePath('/clients', '/api/v1/clients'));
  assert.ok(samePath('/api/v1/clients/:id', '/api/v1/clients/${c.id}'));
  assert.ok(samePath('/clients/{id}', '/api/v1/clients/abc123'));
  assert.ok(!samePath('/clients', '/api/v1/invoices'));
  assert.ok(!samePath('/clients/:id', '/clients'));
  assert.ok(!samePath('/config/create', '/x/config/create/extra'));
});

test('api steps reuse whatever credential headers the app sends, not only Bearer', async () => {
  const { authHeaders } = await import('../src/exec.ts');
  assert.deepEqual(authHeaders({ 'x-api-token': 't', 'x-requested-with': 'XMLHttpRequest', accept: '*/*', 'content-type': 'x' }), { 'x-api-token': 't', 'x-requested-with': 'XMLHttpRequest' });
  assert.deepEqual(authHeaders({ authorization: 'Bearer x', cookie: 's=1', 'x-xsrf-token': 'k', 'sec-fetch-mode': 'cors' }), { authorization: 'Bearer x', cookie: 's=1', 'x-xsrf-token': 'k' });
});

test('a slice path carrying notes still matches the plain call', async () => {
  const { samePath } = await import('../src/dsl.ts');
  assert.ok(samePath("/api/v1/clients (routes/api.php Route::resource 'clients' -> ClientController@store)", '/api/v1/clients'));
});

test('an api call missing the API prefix is sent to the path the app serves', async () => {
  const { withKnownPrefix } = await import('../src/exec.ts');
  const eps = [{ method: 'POST', path: '/api/v1/clients' }, { method: 'GET', path: '/api/v1/clients' }, { method: 'POST', path: '/api/v1/clients/bulk' }];
  assert.equal(withKnownPrefix('POST', '/clients', eps), '/api/v1/clients');
  assert.equal(withKnownPrefix('DELETE', '/clients/${it.id}', eps), '/api/v1/clients/${it.id}'); // prefix from a sibling route
  assert.equal(withKnownPrefix('GET', '/invoices', eps), '/invoices'); // unknown resource: unchanged
  assert.equal(withKnownPrefix('POST', '/clients/bulk', eps), '/api/v1/clients/bulk');
  assert.equal(withKnownPrefix('GET', '/api/v1/clients?x=1', eps), '/api/v1/clients?x=1');
});
