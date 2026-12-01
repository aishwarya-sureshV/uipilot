import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classify, verdictOf, type Symptoms } from '../src/signatures.ts';
import type { Node, SemState } from '../src/flutter.ts';

const state = (o: Partial<SemState> = {}): SemState => ({ flutter: true, placeholder: false, nodes: 120, dialogs: 0, barrier: false, emptyOptions: 0, dialogTappables: 5, dialogText: '', dialogUnlabeled: 0, scrollable: false, names: [], ...o });
const node = (o: Partial<Node> = {}): Node => ({ role: 'button', name: 'Submit', rect: [10, 10, 100, 40], tappable: true, input: false, disabled: false, inView: true, hitOk: true, inDialog: false, ...o });
const sym = (o: Partial<Symptoms> = {}): Symptoms => ({ verb: 'tap', target: 'Submit', error: '', url: 'http://x/', state: state(), candidates: [], live: 0, inflight: [], deadMs: 15_000, errors: [], ...o });

test('empty tree with no placeholder is TREE_EMPTIED, a driver problem', () => {
  const s = sym({ state: state({ nodes: 0 }) });
  assert.equal(classify(s)[0], 'TREE_EMPTIED');
  assert.equal(verdictOf(classify(s)), 'driver');
});
test('only inert copies → GHOST', () => assert.ok(classify(sym({ candidates: [node({ tappable: false })] })).includes('GHOST')));
test('barrier with no dialog → LEFTOVER_SCRIM', () => assert.equal(classify(sym({ state: state({ barrier: true }), candidates: [node({ hitOk: false })] }))[0], 'LEFTOVER_SCRIM'));
test('5xx → app verdict; a 4xx the app displays → not a product bug (goes to the healer)', () => {
  const five = sym({ errors: [{ url: '/x', status: 500 }] });
  assert.equal(verdictOf(classify(five), five), 'app');
  const four = sym({ state: state({ dialogs: 1, dialogText: 'already enabled Ok' }), errors: [{ url: '/x', status: 400 }] });
  assert.equal(verdictOf(classify(four), four), 'test');
});
test('dropped tree outranks an expected 400 (root wrapper nodes may remain)', () =>
  assert.equal(classify(sym({ verb: 'see', state: state({ nodes: 2 }), errors: [{ url: '/confirm', status: 400 }] }))[0], 'TREE_EMPTIED'));
test('target behind an unhandled dialog → test verdict', () =>
  assert.ok(classify(sym({ state: state({ dialogs: 1 }), candidates: [node({ hitOk: false })] })).includes('OCCLUDED_BY_DIALOG')));
test('label with same prefix but new value → STALE_LABEL', () =>
  assert.ok(classify(sym({ verb: 'see', target: 'Link Name: GIFT-1', state: state({ names: ['Link Name: Select'] }) })).includes('STALE_LABEL')));
test('option missing while request in flight → POPUP_RACE first', () =>
  assert.equal(classify(sym({ verb: 'option', inflight: [{ url: '/options', ageMs: 400 }] }))[0], 'POPUP_RACE'));
test('nothing matches, nothing pending → NOT_FOUND (test verdict)', () => assert.deepEqual(classify(sym()), ['NOT_FOUND']));
test('open popup with only Cancel, nothing loading → POPUP_EMPTY while picking an option', () =>
  assert.ok(classify(sym({ verb: 'option', target: 'GIFT-1', state: state({ dialogs: 1, dialogTappables: 1 }) })).includes('POPUP_EMPTY')));
test('outside a picker, an empty-looking dialog is never POPUP_EMPTY', () =>
  assert.ok(!classify(sym({ verb: 'tap', target: 'Confirm', state: state({ dialogs: 1, dialogTappables: 1 }) })).includes('POPUP_EMPTY')));
test('a request pending past deadMs → DEAD_REQUEST, app verdict, ahead of SLOW', () => {
  const sigs = classify(sym({ inflight: [{ url: '/list', ageMs: 16_000 }] }));
  assert.equal(sigs[0], 'DEAD_REQUEST');
  assert.equal(verdictOf(sigs), 'app');
});
test('target absent under an open dialog (not picking) → BLOCKED_BY_DIALOG, test verdict', () => {
  const sigs = classify(sym({ verb: 'tap', target: 'Confirm', state: state({ dialogs: 1, dialogTappables: 1, dialogText: 'Error Ok' }) }));
  assert.equal(sigs[0], 'BLOCKED_BY_DIALOG');
  assert.equal(verdictOf(sigs), 'test');
});
test('picker with unnamed rows → EMPTY_OPTION_LABELS', () =>
  assert.equal(classify(sym({ verb: 'option', target: 'NEFT', state: state({ dialogs: 1, dialogUnlabeled: 4 }) }))[0], 'EMPTY_OPTION_LABELS'));
test('option position comes from the data the app fetched', async () => {
  const { indexInData } = await import('../src/flutter.ts');
  assert.deepEqual(indexInData({ items: [{ value: 'IMPS', label: 'IMPS' }, { value: 'NEFT', label: 'NEFT' }] }, 'NEFT'), { index: 1, length: 2 });
  assert.deepEqual(indexInData(['RTGS', 'NEFT'], 'NEFT'), { index: 1, length: 2 });
  assert.equal(indexInData({ a: 1 }, 'NEFT'), undefined);
});
test('matching nodes exist but none is actionable → UNREACHABLE (driver), never NOT_FOUND', () => {
  const sigs = classify(sym({ candidates: [node({ hitOk: false })], live: 0 }));
  assert.ok(!sigs.includes('NOT_FOUND'));
  assert.equal(verdictOf(sigs), 'driver');
});
