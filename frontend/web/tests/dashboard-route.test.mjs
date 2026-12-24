import test from 'node:test';
import assert from 'node:assert/strict';
import { isDashboardLanding } from '../src/lib/dashboard-route.ts';

test('the welcome screen can open without a registered module', () => {
  assert(isDashboardLanding('welcome', { dashboard: 'FULL_ACCESS' }));
  assert(isDashboardLanding('welcome/', {}));
});

test('explicit policy, nested pages and business modules still use the permission guard', () => {
  assert(!isDashboardLanding('welcome', { welcome: 'HIDDEN' }));
  for (const path of ['welcome/admin', 'welcome-extra', 'counter-billing', 'unknown']) {
    assert(!isDashboardLanding(path, {}));
  }
});
