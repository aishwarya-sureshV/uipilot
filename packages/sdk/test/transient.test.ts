import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isTransient } from '../src/ui/interact.ts';

test('re-render races retry; disabled/not-found/ambiguous fail fast', () => {
  assert.equal(isTransient(new Error('locator.click: Element is not attached to the DOM')), true);
  assert.equal(isTransient(new Error('<flt-semantics> intercepts pointer events')), true);
  assert.equal(isTransient(new Error('Timeout 3000ms exceeded.\n  - element is not enabled')), false);
  assert.equal(isTransient(new Error('target is disabled: "Next page"')), false);
  assert.equal(isTransient(new Error('target not found "Orders"')), false);
  assert.equal(isTransient(new Error('ambiguous target "OK": 2 visible matches')), false);
});
