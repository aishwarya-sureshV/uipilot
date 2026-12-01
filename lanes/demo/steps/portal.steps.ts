import assert from 'node:assert/strict';
import { Given, When, Then } from '@cucumber/cucumber';
import type { OmniWorld } from '@omniqa/sdk';
import { verbs } from '../helpers/verbs.ts';

type W = OmniWorld;
const v = (w: W) => verbs(w);

// ---- session & auth
Given('I start logged out with nothing banked', async function (this: W) { await v(this).session.forget(); });
Given('the banked session file is corrupted', function (this: W) { v(this).session.corruptBank(); });
When('I log in as the active persona', async function (this: W) { await this.startSession(); });
When('a new session is started from the bank', async function (this: W) { await v(this).session.restartFromBank(); });
When('the server revokes my session', async function (this: W) { await v(this).admin.revokeMySession(); });
When('the keepalive check runs', async function (this: W) { await v(this).session.keepaliveTick(); });
Then('a full login happened', function (this: W) { assert.ok(v(this).session.newLogins() >= 1 || v(this).session.events('login').length >= 1, 'expected a login'); });
Then('the session was reused without logging in', function (this: W) { assert.equal(v(this).session.events('login').length + v(this).session.events('relogin').length, 0); });
Then('the session was relogged in', function (this: W) { assert.ok(v(this).session.events('relogin').length >= 1, 'expected a relogin event'); });
Then('the session expired via {string}', function (this: W, via: string) { assert.ok(v(this).session.events('expired').some((e) => e.via === via), `no expired event via ${via}`); });
Then('the session was flagged expired by keepalive', function (this: W) { assert.ok(v(this).session.events('expired').some((e) => e.via === 'keepalive')); });
Then('the corrupt bank entry was discarded because {string}', function (this: W, why: string) {
  assert.ok(v(this).session.events('bank.discard').some((e) => String(e.reason).includes(why)), `no bank.discard mentioning "${why}"`);
});

When('I switch to persona {string}', async function (this: W, key: string) { await this.startSession(key); });
Then('personas {string} and {string} use different browser contexts', async function (this: W, a: string, b: string) {
  const [ha, hb] = [await this.sessions.acquire(a), await this.sessions.acquire(b)];
  assert.notEqual(ha.contextId, hb.contextId);
  assert.notEqual(ha.context, hb.context);
});

// ---- home
When('I open the portal', async function (this: W) { await v(this).home.open(); });
Then('I see the welcome message', async function (this: W) { await v(this).home.expectWelcome(); });
Then('I see the welcome message for {string}', async function (this: W, user: string) { await v(this).home.expectWelcomeFor(user); });

// ---- orders
Given('the demo data is reset', async function (this: W) { await v(this).admin.reset(); });
Given('I am on the orders screen', async function (this: W) { await v(this).orders.open(); });
When('I go to orders', async function (this: W) { await v(this).home.goToOrders(); });
When('I filter orders by status {string}', async function (this: W, s: string) { await v(this).orders.filterBy(s); });
When('I search for order {string}', async function (this: W, id: string) { await v(this).orders.search(id); });
When('I open order {string}', async function (this: W, id: string) { await v(this).orders.openOrder(id); });
When('I find order {string} on any page and open it', async function (this: W, id: string) {
  assert.ok(await v(this).orders.findOnAnyPage(id), `${id} not found on any page`);
  await v(this).orders.openOrder(id);
});
Then('the order list loads', async function (this: W) { await v(this).orders.expectLoaded(); });
Then('every visible order has status {string}', async function (this: W, s: string) {
  const rows = await v(this).orders.rows();
  assert.ok(rows.length > 0, 'no rows');
  for (const r of rows) assert.match(r, new RegExp(`· ${s} ·`));
});
Then('the only order listed is {string}', async function (this: W, id: string) {
  const rows = await v(this).orders.rows();
  assert.deepEqual(rows.map((r) => r.split(' ')[0]), [id]);
});

// ---- order detail
Then('I see the order page for {string}', async function (this: W, id: string) { await v(this).order.expectTitle(id); });
Then('the order status is {string}', async function (this: W, s: string) { await v(this).order.expectStatus(s); });
When('I start cancelling the order', async function (this: W) { await v(this).order.startCancel(); });
When('I keep the order', async function (this: W) { await v(this).order.keep(); });
When('I confirm the cancellation', async function (this: W) { await v(this).order.confirmCancel(); });
