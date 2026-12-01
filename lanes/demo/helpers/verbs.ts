import { writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import type { OmniWorld } from '@omniqa/sdk';

// Screen-scoped verbs. Built only from the SDK's InteractionService — no Playwright here.
const ROW = { role: 'button', name: /^ORD-\d{4}\b/ } as const;
const orderRow = (id: string) => ({ role: 'button', name: new RegExp(`^${id}\\b`) }) as const;

export const verbs = (w: OmniWorld) => {
  const ui = w.ui;
  const v = {
    home: {
      open: () => ui.open('/'),
      expectWelcome: () => ui.expectVisible({ text: /^Welcome, / }),
      expectWelcomeFor: (user: string) => ui.expectVisible({ text: `Welcome, ${user}` }),
      goToOrders: () => ui.tap('Orders'),
    },
    orders: {
      open: async () => {
        await v.home.open();
        await v.home.goToOrders();
        await v.orders.expectLoaded();
      },
      expectLoaded: async () => assert.ok((await ui.queryAll(ROW)).length > 0, 'order rows never appeared'),
      filterBy: (status: string) => ui.select({ role: 'button', name: /^Status/ }, status),
      search: async (id: string) => {
        await ui.fill({ label: 'Search orders' }, id);
        await ui.press('Enter');
      },
      rows: () => ui.queryAll(ROW),
      findOnAnyPage: (id: string) => ui.paginate({ row: ROW, next: 'Next page', match: (r) => r.startsWith(id + ' ') }),
      openOrder: (id: string) => ui.tap(orderRow(id)),
    },
    order: {
      expectTitle: (id: string) => ui.expectVisible({ text: `Order ${id}` }),
      expectStatus: (s: string) => ui.expectText({ text: /^Status: / }, `Status: ${s}`),
      startCancel: () => ui.tap('Cancel order'),
      keep: () => ui.tap('Keep order'),
      confirmCancel: () => ui.tap('Yes, cancel'),
    },
    // Test-system control: the lane talks to the demo app's admin API, the SDK never does.
    admin: {
      reset: () => fetch(new URL('/admin/reset', w.cfg.baseUrl)),
      revokeMySession: () => fetch(new URL(`/admin/invalidate?user=${w.session.persona.username}`, w.cfg.baseUrl)),
    },
    session: {
      forget: () => w.sessions.forget(w.session.persona.key, 'journey asked for a logged-out start'),
      corruptBank: () => writeFileSync(w.sessions.bankPath(w.session.persona.key), '{"cookies": [ truncated'),
      restartFromBank: async () => {
        await w.sessions.drop(w.session.persona.key);
        await w.startSession();
      },
      keepaliveTick: () => w.sessions.checkNow(),
      events: (name: string) => w.eventsSinceStart().filter((e) => e.name === name),
      newLogins: () => w.session.logins - w.loginsAtStart,
    },
  };
  return v;
};
