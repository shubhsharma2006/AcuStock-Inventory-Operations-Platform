'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const { getPlan, getAllPlans, getPlanPrice } = require('../src/config/PlanCatalog');
const Tenant = require('../src/models/Tenant');
const QuotaReservation = require('../src/models/QuotaReservation');
const checkPlanLimits = require('../src/middleware/checkPlanLimits');
const subscriptionService = require('../src/services/payment/SubscriptionService');

test('Commercial SaaS C1 & C4 — PlanCatalog, Annual Pricing, Warehouse Quota & Subscription Activation', async (t) => {
  await t.test('1. PlanCatalog exposes 4 commercial tiers with Monthly & Annual pricing and maxWarehouses limits', () => {
    const plans = getAllPlans();
    assert.deepEqual(
      plans.map((p) => p.id),
      ['free', 'starter', 'professional', 'enterprise']
    );

    const starterMonthly = getPlanPrice('starter', 'INR', 'MONTHLY');
    const starterAnnual = getPlanPrice('starter', 'INR', 'ANNUAL');
    assert.equal(starterMonthly.amountMinor, 99900);
    assert.equal(starterMonthly.durationDays, 30);
    assert.equal(starterAnnual.amountMinor, 999000);
    assert.equal(starterAnnual.durationDays, 365);

    const ent = getPlan('enterprise');
    assert.equal(ent.limits.maxWarehouses, -1);
    assert.equal(ent.limits.maxItems, -1);
  });

  await t.test('2. checkPlanLimits(maxWarehouses) enforces warehouse quota (402 PLAN_LIMIT_EXCEEDED)', async () => {
    const tenantId = new mongoose.Types.ObjectId();
    const guard = checkPlanLimits('maxWarehouses');

    const origUpdateOne = Tenant.updateOne;
    const origQuotaCreate = QuotaReservation.create;

    Tenant.updateOne = async () => ({ modifiedCount: 0 });
    QuotaReservation.create = async (d) => ({ _id: new mongoose.Types.ObjectId(), ...d });

    try {
      let statusCode = 200;
      let payload = null;
      const req = {
        tenantId,
        tenant: {
          _id: tenantId,
          plan: 'starter',
          status: 'ACTIVE',
          isActive: true,
          limits: { maxWarehouses: 2 },
          usage: { warehouses: 2 },
        },
      };
      const res = {
        status(code) {
          statusCode = code;
          return this;
        },
        json(body) {
          payload = body;
        },
        once() {},
      };
      let nextCalled = false;
      await guard(req, res, () => {
        nextCalled = true;
      });
      assert.equal(nextCalled, false);
      assert.equal(statusCode, 402);
      assert.equal(payload.code, 'PLAN_LIMIT_EXCEEDED');
      assert.equal(payload.limitKey, 'maxWarehouses');
    } finally {
      Tenant.updateOne = origUpdateOne;
      QuotaReservation.create = origQuotaCreate;
    }
  });

  await t.test('3. SubscriptionService activates ANNUAL plans for 365 days and syncs maxWarehouses', async () => {
    const tenantId = new mongoose.Types.ObjectId();
    const tenant = new Tenant({
      _id: tenantId,
      name: 'MedPlus Chain',
      slug: 'medplus-chain',
      plan: 'free',
      subscriptionStatus: 'TRIALING',
    });

    const origFindById = Tenant.findById;
    Tenant.findById = async () => tenant;
    tenant.save = async () => tenant;

    try {
      const before = Date.now();
      const res = await subscriptionService.activateSubscription({
        tenantId,
        planId: 'professional',
        billingCycle: 'ANNUAL',
        transactionId: 'tx_annual_1',
      });

      assert.equal(res.plan, 'professional');
      assert.equal(res.billingCycle, 'ANNUAL');
      assert.equal(res.limits.maxWarehouses, 10);
      assert.equal(res.limits.maxItems, 15000);
      const diffDays = Math.round((new Date(res.planExpiresAt).getTime() - before) / 86400000);
      assert.ok(diffDays >= 364 && diffDays <= 366, `Expected ~365 days, got ${diffDays}`);
    } finally {
      Tenant.findById = origFindById;
    }
  });
});
