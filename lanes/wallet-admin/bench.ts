// Driver bench: drives wallet-admin's deliberately hostile widgets (ghost screens, decoy nodes,
// stale labels, leftover scrims, dropped trees, same-named buttons behind dialogs) through
// driver-utils on ONE logged-in page, and reports which signatures fired and what each step cost.
// Usage: node bench.ts   (wallet-admin running with TEST_CAPTCHA=1, see .env.example)
import type { Route } from 'playwright';
import { Driver, DriverGap, locate, nodes, semState, type Finding } from '@omniqa/driver-utils';
import { openApp } from './app.ts';

const t0 = Date.now();
const { page, ui, reused, relogin } = await openApp();
console.log(`${reused ? 'reattached to held tab (no login)' : 'fresh browser + login'} ${Date.now() - t0}ms`);
const d = new Driver(page, { ui, deadRequestMs: 6_000, findingsDir: import.meta.dirname + '/findings', log: (l) => console.log('   ' + l) });
const runDir = `${import.meta.dirname}/artifacts/run-${t0}`;

// A held tab is wherever the last run left it. Get back to Home in-app (a reload drops the in-memory
// token); only if that fails, reload and log in again.
if (reused) {
  try {
    for (let i = 0; i < 3 && (await semState(page)).dialogs > 0; i++) await page.keyboard.press('Escape');
    if ((await nodes(locate(page, 'Home'))).some((n) => n.inView && n.tappable)) await d.tap('Home');
    await d.see({ role: 'button', name: /Manage\s+Subproducts/ });
  } catch {
    console.log('   held tab lost its place: reload + login');
    await relogin();
  }
}

const steps: [string, () => Promise<unknown>][] = [
  ['boot semantics, home tiles', () => d.see({ role: 'button', name: /Manage\s+Subproducts/ })],
  ['navigate past the lingering home screen', async () => {
    await d.tap('Manage Settlement Config');
    await d.tap('Get Settlement Configs');
    await d.see({ text: /^Page 1 of \d+ · \d+ total$/ }); // global totals drift as runs add (namespaced) records
  }],
  ['decoy Submit, long form, server error dialog', async () => {
    await d.tap('Add New Settlement Config');
    await d.fill({ label: 'Settlement Config Name' }, 'BENCH-1');
    await d.tap('Submit');
    await d.see({ text: 'Settlement Type is mandatory' });
    await d.tap('Ok');
  }],
  ['picker overlay, server search, stale label', async () => {
    await d.select({ role: 'button', name: /^Sub Product:/ }, 'Prepaid Gift');
    await d.select({ role: 'button', name: /^Link Name:/ }, 'GIFT-1001-1', { search: '1001' });
    await d.see({ role: 'button', name: /^Link Name: GIFT-1001-1/ });
  }],
  ['hung API call fails fast with a bundle (DEAD_REQUEST, app verdict)', async () => {
    const held: Route[] = [];
    await page.route('**/transacting-system/list*', (r) => void held.push(r)); // never answered: a dead channel
    const s = Date.now();
    try {
      await d.tap('Home');
      await d.tap('Manage Transacting Systems');
      await d.see({ text: /^Page 1 of/ });
      throw new Error('expected a DEAD_REQUEST failure');
    } catch (e) {
      if (!(e instanceof DriverGap) || e.signatures[0] !== 'DEAD_REQUEST' || e.verdict !== 'app') throw e;
      const b = await d.bundle(runDir, 'dead-request', e, s);
      console.log(`   failed as expected in ${Date.now() - s}ms → ${b.json}`);
    } finally {
      // continue() BEFORE unroute(): once unrouted, Playwright has already dropped these handles.
      await Promise.all(held.map((r) => {
        const done = page.waitForEvent('requestfinished', { predicate: (q) => q === r.request(), timeout: 15_000 });
        return r.continue().then(() => done);
      }));
      await page.unroute('**/transacting-system/list*');
    }
    await d.see({ text: /^Page 1 of/ }); // the released call lands; the screen recovers
    await d.tap('Home');
  }],
  ['row Confirm vs dialog Confirm; tree drops after the 2nd confirm', async () => {
    await d.tap('Home');
    await d.tap('Manage Auto Top Up Config');
    await d.tap('Get Auto Top Up Configs');
    await d.tap({ role: 'button', name: 'View Attempts', nth: 0 });
    for (let n = 1; n <= 2; n++) {
      await d.tap({ role: 'button', name: 'Confirm', nth: 0 });
      await d.see({ text: /^Confirm attempt/ });
      await d.tap('Confirm'); // two live "Confirm"s exist; only the dialog's is hittable
      await d.see({ text: /confirmed|Only PENDING/ });
      await d.tap('Ok');
    }
  }],
];

let failed = 0;
for (const [name, fn] of steps) {
  const s = Date.now();
  try {
    await fn();
    console.log(`✔ ${name}  ${Date.now() - s}ms`);
  } catch (e) {
    failed++;
    console.log(`✘ ${name}  ${Date.now() - s}ms\n   ${e instanceof DriverGap ? e.message : String((e as Error).message).split('\n')[0]}`);
    console.log(`   bundle: ${(await d.bundle(runDir, name, e, s)).json}`);
    break; // one session: a failed step leaves the app somewhere unknown
  }
}

const tally = new Map<string, number>();
for (const f of d.findings as Finding[]) tally.set(`${f.sig} (${f.fixedBy})`, (tally.get(`${f.sig} (${f.fixedBy})`) ?? 0) + 1);
console.log('\nsignatures:', Object.fromEntries(tally));
console.log(`total ${Date.now() - t0}ms, ${failed ? 'FAILED' : 'all green'}`);
process.exit(failed ? 1 : 0); // no browser.close(): the held browser and its logged-in tab stay up for the next run
