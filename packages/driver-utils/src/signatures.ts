import type { Node, SemState } from './flutter.ts';

export type Verb = 'tap' | 'fill' | 'option' | 'see' | 'text';

/** Everything known at the moment a step failed. Captured once, in well under a second. */
export type Symptoms = {
  verb: Verb;
  target: string;
  error: string;
  url: string;
  state: SemState;
  baseline?: SemState; // tree after the last passing step
  candidates: Node[]; // every node matching the target's name, ghosts included
  live: number; // how many of them the live filter accepted
  inflight: { url: string; ageMs: number }[];
  deadMs: number; // pending longer than this = dead channel
  errors: { url: string; status: number }[]; // 4xx/5xx API responses during this step
};

/** Who owns the fix: the driver (driver-utils), the journey (test), or the product (app). */
export type Verdict = 'driver' | 'test' | 'app';

export const SIGNATURES = {
  TREE_EMPTIED: { verdict: 'driver', means: 'the semantics tree went empty and the placeholder did not come back' },
  DEAD_REQUEST: { verdict: 'app', means: 'an API call has been pending past OMNIQA_DEAD_REQUEST_MS: a dead channel, not a slow screen' },
  DATA_REFUSAL: { verdict: 'app', means: 'the API refused this step: 5xx is a product failure; a 4xx the app displays is the product rejecting what the journey asked for' },
  LEFTOVER_SCRIM: { verdict: 'driver', means: 'a modal barrier is still up with no dialog on it, swallowing taps' },
  OCCLUDED_BY_DIALOG: { verdict: 'test', means: 'a dialog the journey did not handle is covering the target' },
  BLOCKED_BY_DIALOG: { verdict: 'test', means: 'a dialog is open and Flutter hides everything beneath a modal; the journey has not closed it' },
  SILENT_NO_OP: { verdict: 'driver', means: 'the tap reached nothing: no tree change, no navigation, no request, even after activating the node directly' },
  TYPING: { verdict: 'driver', means: 'the field did not end up holding what was typed (keystrokes lost or duplicated by the engine)' },
  DISABLED: { verdict: 'app', means: 'the target is rendered but disabled' },
  AMBIGUOUS: { verdict: 'test', means: 'more than one live node matches; the journey must name it more precisely (nth or a narrower name)' },
  GHOST: { verdict: 'driver', means: 'only inert copies of the target exist (a lingering previous screen or decoy); the live one has not arrived yet' },
  POPUP_RACE: { verdict: 'driver', means: 'the popup opened before its options arrived' },
  POPUP_EMPTY: { verdict: 'driver', means: 'the popup rendered its empty state and will not retry by itself' },
  EMPTY_OPTION_LABELS: { verdict: 'driver', means: 'option rows exist but carry no names (text painted to canvas only); matched by position in the list the app just fetched' },
  VIRTUALISED: { verdict: 'driver', means: 'the target is off-screen in a lazily built scrollable' },
  STALE_LABEL: { verdict: 'driver', means: 'a node with the same label prefix exists; its label lags the pixels' },
  SLOW: { verdict: 'driver', means: 'nothing matches yet and API requests are still in flight' },
  UNREACHABLE: { verdict: 'driver', means: 'nodes with this name exist but none is actionable and no rule explains why (covered, inert or filtered)' },
  NOT_FOUND: { verdict: 'test', means: 'no node with this name exists and nothing is pending; the journey names something this screen does not have' },
} as const satisfies Record<string, { verdict: Verdict; means: string }>;

export type Signature = keyof typeof SIGNATURES;

const prefix = (s: string) => s.split(':')[0].trim();

/**
 * Symptom vector → ranked signatures. Every rule reads engine/browser facts only, so the table is
 * the same for any Flutter web app. Order is priority: earlier rules explain more of the vector.
 */
export function classify(s: Symptoms): Signature[] {
  const out: Signature[] = [];
  const c = s.candidates;
  const add = (sig: Signature, when: boolean) => when && out.push(sig);

  add('TREE_EMPTIED', emptied(s.state));
  add('DEAD_REQUEST', s.inflight.some((r) => r.ageMs > s.deadMs));
  add('LEFTOVER_SCRIM', s.state.barrier && s.state.dialogs === 0);
  add('OCCLUDED_BY_DIALOG', s.state.dialogs > 0 && c.length > 0 && c.every((n) => !n.inDialog) && c.some((n) => n.hitOk === false));
  add('BLOCKED_BY_DIALOG', s.verb !== 'option' && s.state.dialogs > 0 && c.length === 0);
  add('SILENT_NO_OP', s.error.startsWith('SILENT_NO_OP'));
  add('TYPING', s.error.includes('TYPING:') || s.error.includes('could not clear the field'));
  add('DISABLED', c.some((n) => n.inView && n.disabled));
  add('AMBIGUOUS', s.live > 1);
  add('GHOST', c.length > 0 && s.live === 0 && c.some((n) => !n.inView || (s.verb === 'tap' && !n.tappable)));
  if (s.verb === 'option') {
    add('POPUP_RACE', s.inflight.length > 0);
    add('EMPTY_OPTION_LABELS', c.length === 0 && (s.state.emptyOptions > 0 || s.state.dialogUnlabeled > 0));
    // The popup is open, nothing is loading, and it has no rows to offer (just Cancel/Close).
    add('POPUP_EMPTY', s.state.dialogs > 0 && c.length === 0 && s.inflight.length === 0 && s.state.dialogTappables <= 2);
  }
  add('STALE_LABEL', c.length === 0 && (s.verb === 'see' || s.verb === 'text') && s.state.names.some((n) => n !== s.target && prefix(n) === prefix(s.target) && n.includes(':')));
  add('VIRTUALISED', c.length === 0 && s.state.scrollable);
  add('SLOW', c.length === 0 && s.inflight.length > 0 && !out.includes('POPUP_RACE'));
  // Last: an API error is often the very message the journey expects to see. It only becomes the
  // explanation once no driver fix has worked (see verdictOf).
  add('DATA_REFUSAL', s.errors.length > 0);
  if (!out.length) out.push(c.length ? 'UNREACHABLE' : 'NOT_FOUND'); // never claim "no node exists" when one does
  return out;
}

/** Verdict once every fix has failed: an API refusal explains it if present, else the top signature's owner. */
export const verdictOf = (sigs: Signature[], s?: Pick<Symptoms, 'errors'>): Verdict => {
  if (sigs.includes('DEAD_REQUEST')) return 'app';
  // 5xx = the product broke. A 4xx the app shows the user ("already enabled", "is mandatory") is the
  // product working: the journey asked for something invalid, so it goes to the healer, not a bug report.
  if (sigs.includes('DATA_REFUSAL') && (!s || s.errors.some((e) => e.status >= 500))) return 'app';
  const first = sigs.find((x) => x !== 'DATA_REFUSAL') ?? sigs[0];
  return first === 'DATA_REFUSAL' ? 'test' : ((SIGNATURES as Record<string, { verdict: Verdict }>)[first]?.verdict ?? 'driver'); // unknown = a learned signature: engine-level
};

/** Tree gone: the engine leaves at most its root wrapper nodes behind, and no placeholder to re-enable. */
export const emptied = (st: SemState) => st.flutter && st.nodes <= 3 && !st.placeholder;
