import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import {
  createPortalGuard,
  DEFAULT_WINDOW_MS,
  isStrikeOutcome,
  loadBlocklist,
  withPortalGuardState
} from '../src/portal-guard.js';
import { httpReader, waterfall } from '../src/waterfall.js';

const hour = 60 * 60_000;

async function scratch(t) {
  const dir = await mkdtemp(join(process.cwd(), '.test-portal-guard-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('blocklist stops exact, subdomain, and prefix matches with zero HTTP or browser calls', async () => {
  const guard = createPortalGuard({
    blockedDomains: [
      { domain: 'gated.example', reason: 'login-gated portal', action: 'skip_automated_browser' },
      { domain: 'portal.', reason: 'prefix login wall' }
    ]
  });

  const exact = guard.check('https://gated.example/reports');
  assert.equal(exact.allowed, false);
  assert.equal(exact.reason, 'portal-blocklist');
  assert.equal(exact.domain, 'gated.example');

  const sub = guard.check('https://portal.gated.example/archive');
  assert.equal(sub.allowed, false);
  assert.equal(sub.reason, 'portal-blocklist');

  const prefix = guard.check('https://portal.vendor.example/login');
  assert.equal(prefix.allowed, false);
  assert.equal(prefix.domain, 'portal.');

  const allowed = guard.check('https://open.example/schedule');
  assert.equal(allowed.allowed, true);

  const result = await waterfall({ url: 'https://gated.example/reports', requirement: 'render' }, {
    portalGuard: guard,
    http: async () => assert.fail('HTTP must not run for blocklisted host'),
    connector: async () => assert.fail('Connector must not run for blocklisted host'),
    browser: async () => assert.fail('Browser must not run for blocklisted host')
  });
  assert.equal(result.status, 'action-required');
  assert.equal(result.reason, 'portal-blocklist');
  assert.equal(result.route, 'guard');
});

test('2-strike 24h auto-circuit-breaker trips on repeated HTTP 403 or login-gate blocks and resets after 24h', async () => {
  let clock = 10 * hour;
  let httpCalls = 0;
  const guard = createPortalGuard({ now: () => clock });
  const http = httpReader({
    fetcher: async () => {
      httpCalls++;
      return new Response('Access denied', { status: 403, headers: { 'content-type': 'text/html' } });
    }
  });

  const first = await waterfall({ url: 'https://strict.example/feed' }, { portalGuard: guard, http });
  assert.equal(first.status, 'action-required');
  assert.equal(first.httpStatus, 403);
  assert.equal(httpCalls, 1);
  assert.equal(guard.check('https://strict.example/feed').allowed, true);
  assert.equal(guard.check('https://strict.example/feed').strikes, 1);

  clock += 2 * hour;
  const second = await waterfall({ url: 'https://strict.example/feed' }, { portalGuard: guard, http });
  assert.equal(second.status, 'action-required');
  assert.equal(second.httpStatus, 403);
  assert.equal(httpCalls, 2);

  // Third call must be blocked at guard with zero HTTP calls
  const third = await waterfall({ url: 'https://strict.example/other' }, {
    portalGuard: guard,
    http: async () => assert.fail('Circuit breaker must stop before HTTP'),
    browser: async () => assert.fail('Circuit breaker must stop before browser')
  });
  assert.equal(third.status, 'action-required');
  assert.equal(third.reason, 'circuit-breaker');
  assert.equal(third.route, 'guard');
  assert.equal(third.strikes, 2);
  assert.equal(httpCalls, 2);

  // Other hosts remain unaffected
  assert.equal(guard.check('https://other.example/feed').allowed, true);

  // Still blocked before first strike ages out (23h after first strike)
  clock = 10 * hour + DEFAULT_WINDOW_MS - 1000;
  assert.equal(guard.check('https://strict.example/feed').allowed, false);

  // Once the first strike ages past 24h, only 1 strike remains in window -> allowed again
  clock = 10 * hour + DEFAULT_WINDOW_MS + 1;
  const afterWindow = guard.check('https://strict.example/feed');
  assert.equal(afterWindow.allowed, true);
  assert.equal(afterWindow.strikes, 1);
});

test('isStrikeOutcome ignores guard self-blocks and ordinary 404s, detects login walls and captchas', () => {
  assert.equal(isStrikeOutcome({ status: 'action-required', reason: 'portal-blocklist' }), false);
  assert.equal(isStrikeOutcome({ status: 'action-required', reason: 'circuit-breaker' }), false);
  assert.equal(isStrikeOutcome({ status: 'unavailable', reason: 'http-status', httpStatus: 404 }), false);
  assert.equal(isStrikeOutcome({ status: 'ok', value: 'ok' }), false);

  assert.equal(isStrikeOutcome({ status: 'action-required', httpStatus: 403 }), true);
  assert.equal(isStrikeOutcome({ status: 'action-required', reason: 'access-restricted' }), true);
  assert.equal(isStrikeOutcome({ status: 'action-required', gate: 'captcha' }), true);
  assert.equal(isStrikeOutcome({ status: 'unavailable', outcome: 'Redirected to login page' }), true);
});

test('loadBlocklist and withPortalGuardState persist 24h strikes across invocations', async t => {
  const dir = await scratch(t);
  const blocklistPath = join(dir, 'portal-guard.json');
  assert.deepEqual(await loadBlocklist(blocklistPath), []);

  await writeFile(blocklistPath, JSON.stringify({
    blocked_domains: [
      { domain: 'walled.example', reason: 'requires manual sign-in', action: 'skip_automated_browser' }
    ]
  }));
  const entries = await loadBlocklist(blocklistPath);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].domain, 'walled.example');

  let clock = 50 * hour;
  await withPortalGuardState(dir, async state => {
    const guard = createPortalGuard({ blockedDomains: entries, state, now: () => clock });
    guard.observe('https://repeat.example/a', { status: 'action-required', httpStatus: 403 });
    guard.observe('https://repeat.example/b', { status: 'action-required', outcome: 'Sign-in required' });
  });

  const reopened = await withPortalGuardState(dir, async state => {
    const guard = createPortalGuard({ blockedDomains: entries, state, now: () => clock + hour });
    return {
      repeat: guard.check('https://repeat.example/c'),
      walled: guard.check('https://walled.example/home')
    };
  });
  assert.equal(reopened.repeat.allowed, false);
  assert.equal(reopened.repeat.reason, 'circuit-breaker');
  assert.equal(reopened.walled.allowed, false);
  assert.equal(reopened.walled.reason, 'portal-blocklist');
});
