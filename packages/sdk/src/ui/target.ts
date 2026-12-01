import type { Locator, Page } from 'playwright';

type AriaRole = Parameters<Page['getByRole']>[0];

/** What a verb points at. Verbs never see Playwright locators. */
export type Target =
  | string // accessible name / visible text, exact first then fuzzy
  | { role: AriaRole; name?: string | RegExp; nth?: number }
  | { label: string; nth?: number }
  | { text: string | RegExp; nth?: number }
  | { testId: string; nth?: number }
  | { vision: string };

/** exact: may win the moment it matches. fuzzy: only after the probe grace period. */
export type Strategy = { name: string; exact: boolean; locate: (page: Page) => Locator };

export const describe = (t: Target): string =>
  typeof t === 'string' ? t : JSON.stringify(t, (_k, v) => (v instanceof RegExp ? String(v) : v));

/** Natural-language description used when every DOM strategy has failed. */
export const visionPrompt = (t: Target): string => {
  if (typeof t === 'string') return `the element labelled "${t}"`;
  if ('vision' in t) return t.vision;
  if ('role' in t) return `the ${t.role} ${t.name ? `named "${t.name}"` : ''}`.trim();
  if ('label' in t) return `the input field labelled "${t.label}"`;
  if ('text' in t) return `the text "${t.text}"`;
  return `the element with test id "${t.testId}"`;
};

export const nthOf = (t: Target): number | undefined => (typeof t === 'object' && 'nth' in t ? t.nth : undefined);

/** Priority-ordered DOM strategies for a target (vision is handled by the resolver, not here). */
export function strategies(t: Target): Strategy[] {
  if (typeof t === 'string') {
    return [
      { name: 'role:button', exact: true, locate: (p) => p.getByRole('button', { name: t, exact: true }) },
      { name: 'label', exact: true, locate: (p) => p.getByLabel(t, { exact: true }) },
      { name: 'text', exact: true, locate: (p) => p.getByText(t, { exact: true }) },
      { name: 'role:button~', exact: false, locate: (p) => p.getByRole('button', { name: t }) },
      { name: 'text~', exact: false, locate: (p) => p.getByText(t) },
    ];
  }
  if ('vision' in t) return [];
  if ('role' in t) {
    const exact = typeof t.name === 'string';
    return [{ name: `role:${t.role}`, exact: true, locate: (p) => p.getByRole(t.role, { name: t.name, exact }) }];
  }
  if ('label' in t) {
    return [
      { name: 'label', exact: true, locate: (p) => p.getByLabel(t.label, { exact: true }) },
      // Flutter text fields: the semantics node is the textbox, named by its decoration label.
      { name: 'role:textbox', exact: true, locate: (p) => p.getByRole('textbox', { name: t.label }) },
      { name: 'label~', exact: false, locate: (p) => p.getByLabel(t.label) },
    ];
  }
  if ('text' in t) return [{ name: 'text', exact: true, locate: (p) => p.getByText(t.text, { exact: typeof t.text === 'string' }) }];
  return [{ name: 'testId', exact: true, locate: (p) => p.getByTestId(t.testId) }];
}
