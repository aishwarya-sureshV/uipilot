import { test } from 'node:test';
import assert from 'node:assert/strict';
import { missing } from '../src/discover.ts';

const slice = { endpoints: [{ method: 'GET', path: '/config/list' }, { method: 'POST', path: '/thing/:id/revoke' }] } as never;

test('a live call matches the slice through path params and gateway prefixes', () => {
  assert.deepEqual(missing(slice, ['GET /config/list', 'GET /wallet-svc/v1/config/list', 'POST /thing/42/revoke']), []);
});
test('a call the slice does not know is reported; session/permission noise is not', () => {
  assert.deepEqual(missing(slice, ['GET /transaction/history', 'GET /session/isvalid', 'GET /permissions']), ['GET /transaction/history']);
});
test('method matters', () => assert.deepEqual(missing(slice, ['POST /config/list']), ['POST /config/list']));
