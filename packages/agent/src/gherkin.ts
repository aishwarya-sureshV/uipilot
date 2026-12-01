import type { JTarget, Step } from './dsl.ts';

// ONE phrase table: journey step ⇄ Gherkin sentence. The emitter writes sentences from it and the
// generic step library parses them back with it, so a feature file always runs exactly the journey
// that went green. Plain language for reviewers; exact (regex, nth) where the journey needs it.

const Q = '"((?:[^"\\\\]|\\\\.)*)"'; // a quoted value, with \" escapes
const q = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
const uq = (s: string) => s.replace(/\\(.)/g, '$1');

/** Target → words: "Save" · the field "Name" · the text "Saved" · the button "/^Sub Product:/" · the checkbox "X" · … at position 2 */
export function targetText(t: JTarget): string {
  const pos = (n?: number) => (n === undefined ? '' : ` at position ${n + 1}`);
  if (typeof t === 'string') return q(t);
  if ('label' in t) return `the field ${q(t.label)}${pos(t.nth)}`;
  if ('text' in t) return `the text ${q(t.text)}${pos(t.nth)}`;
  return `the ${t.role} ${q(t.name ?? '')}${pos(t.nth)}`;
}

const TARGET = new RegExp(`^(?:the ([a-z]+) )?${Q}(?: at position (\\d+))?$`);
export function parseTarget(s: string): JTarget {
  const m = TARGET.exec(s.trim());
  if (!m) throw new Error(`not a target: ${s}`);
  const [, kind, raw, pos] = m;
  const v = uq(raw);
  const nth = pos ? Number(pos) - 1 : undefined;
  const t: JTarget = !kind ? v : kind === 'field' ? { label: v } : kind === 'text' ? { text: v } : { role: kind, name: v };
  if (nth !== undefined && typeof t === 'object') return { ...t, nth } as JTarget;
  if (nth !== undefined) return { text: v, nth };
  return t;
}

type Phrase = { kind: Step['do']; re: RegExp; keyword: 'Given' | 'When' | 'Then'; write: (s: Step) => string; read: (m: RegExpExecArray, doc?: string) => Step };
const T = '(.+?)';

const options = (s: string) => [...s.matchAll(new RegExp(Q, 'g'))].map((m) => uq(m[1]));

export const PHRASES: Phrase[] = [
  { kind: 'open', keyword: 'Given', re: new RegExp(`^I am on the ${Q} screen$`), write: (s) => `I am on the ${q((s as { screen: string }).screen)} screen`, read: (m) => ({ do: 'open', screen: uq(m[1]) }) },
  // choose = single-select (the picker closes); tick = multi-select (the picker stays open for its confirm button)
  { kind: 'select', keyword: 'When', re: new RegExp(`^I search ${Q} and (choose|tick) ((?:${Q}(?:, )?)+) in ${T}$`), write: () => '', read: (m) => sel(m[2] === 'tick', options(m[3]), m.at(-1)!, uq(m[1])) },
  { kind: 'select', keyword: 'When', re: new RegExp(`^I (choose|tick) ((?:${Q}(?:, )?)+) in ${T}$`), write: () => '', read: (m) => sel(m[1] === 'tick', options(m[2]), m.at(-1)!) },
  { kind: 'fill', keyword: 'When', re: new RegExp(`^I fill ${T} with ${Q}$`), write: (s) => { const f = s as Extract<Step, { do: 'fill' }>; return `I fill ${targetText(f.target)} with ${q(f.value)}`; }, read: (m) => ({ do: 'fill', target: parseTarget(m[1]), value: uq(m[2]) }) },
  { kind: 'tap', keyword: 'When', re: new RegExp(`^I press and hold ${T} for (\\d+) ms$`), write: (s) => { const t = s as Extract<Step, { do: 'tap' }>; return t.holdMs ? `I press and hold ${targetText(t.target)} for ${t.holdMs} ms` : ''; }, read: (m) => ({ do: 'tap', target: parseTarget(m[1]), holdMs: Number(m[2]) }) },
  { kind: 'tap', keyword: 'When', re: new RegExp(`^I tap ${T}$`), write: (s) => `I tap ${targetText((s as { target: JTarget }).target)}`, read: (m) => ({ do: 'tap', target: parseTarget(m[1]) }) },
  { kind: 'press', keyword: 'When', re: new RegExp(`^I press ${Q}$`), write: (s) => `I press ${q((s as { key: string }).key)}`, read: (m) => ({ do: 'press', key: uq(m[1]) }) },
  { kind: 'page', keyword: 'When', re: new RegExp(`^I page with ${T} until I see ${T}(?: within (\\d+) pages)?$`), write: (s) => { const p = s as Extract<Step, { do: 'page' }>; return `I page with ${targetText(p.next)} until I see ${targetText(p.find)}${p.max ? ` within ${p.max} pages` : ''}`; }, read: (m) => ({ do: 'page', next: parseTarget(m[1]), find: parseTarget(m[2]), ...(m[3] ? { max: Number(m[3]) } : {}) }) },
  { kind: 'gone', keyword: 'Then', re: new RegExp(`^I no longer see ${T}$`), write: (s) => `I no longer see ${targetText((s as { target: JTarget }).target)}`, read: (m) => ({ do: 'gone', target: parseTarget(m[1]) }) },
  { kind: 'see', keyword: 'Then', re: new RegExp(`^I see ${T}$`), write: (s) => `I see ${targetText((s as { target: JTarget }).target)}`, read: (m) => ({ do: 'see', target: parseTarget(m[1]) }) },
  { kind: 'text', keyword: 'Then', re: new RegExp(`^${T} reads ${Q}$`), write: (s) => { const x = s as Extract<Step, { do: 'text' }>; return `${targetText(x.target)} reads ${q(x.expect)}`; }, read: (m) => ({ do: 'text', target: parseTarget(m[1]), expect: uq(m[2]) }) },
  // API setup/cleanup: the call in words, everything else (body, repeat, as, each, status) as a JSON doc string.
  { kind: 'api', keyword: 'Given', re: new RegExp(`^I call the API ${Q}(?: with:)?$`), write: (s) => { const { do: _d, why: _w, call: _c, ...rest } = s as Extract<Step, { do: 'api' }>; return `I call the API ${q((s as { call: string }).call)}${Object.keys(rest).length ? ' with:' : ''}`; }, read: (m, doc) => ({ do: 'api', call: uq(m[1]), ...(doc ? JSON.parse(doc) : {}) }) },
];

function sel(multi: boolean, opts: string[], target: string, search?: string): Step {
  const t = parseTarget(target);
  return multi ? { do: 'select', target: t, options: opts, ...(search ? { search } : {}) } : { do: 'select', target: t, option: opts[0], ...(search ? { search } : {}) };
}

/** Journey step → { keyword, sentence, docString? } */
export function toGherkin(s: Step): { keyword: 'Given' | 'When' | 'Then'; text: string; doc?: string } {
  if (s.do === 'select') {
    const opts = (s.options ?? [s.option!]).map(q).join(', ');
    const verb = s.options ? 'tick' : 'choose';
    return { keyword: 'When', text: s.search ? `I search ${q(s.search)} and ${verb} ${opts} in ${targetText(s.target)}` : `I ${verb} ${opts} in ${targetText(s.target)}` };
  }
  const p = PHRASES.find((x) => x.kind === s.do && x.write(s) !== '')!; // e.g. a held tap has its own phrase
  const text = p.write(s);
  if (s.do === 'api') {
    const { do: _d, why: _w, call: _c, ...rest } = s;
    return { keyword: 'Given', text, doc: Object.keys(rest).length ? JSON.stringify(rest, null, 2) : undefined };
  }
  return { keyword: p.keyword, text };
}

/** Gherkin sentence (without its keyword) → journey step. */
export function fromGherkin(text: string, doc?: string): Step {
  for (const p of PHRASES) {
    const m = p.re.exec(text.trim());
    if (m) return p.read(m, doc);
  }
  throw new Error(`no journey step reads: "${text}"`);
}
