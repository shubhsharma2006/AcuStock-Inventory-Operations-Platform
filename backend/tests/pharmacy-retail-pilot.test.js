'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const { calculatePharmacyLinePaise, resolveEffectiveTaxProfile } = require('../src/services/pricingService');
const { computePackState } = require('../src/services/checkoutService');
const { computeRequestHash } = require('../src/middleware/idempotency');
const Invoice = require('../src/models/Invoice');

test('AcuStock Pharmacy Retail Pilot — Pricing, Pack State & Invoice Validation', async (t) => {
  await t.test('1. Prorated split-tablet pricing in paise (₹100 strip, 15% discount, 5 tablets = ₹42.50)', () => {
    const line = calculatePharmacyLinePaise({
      packMrpPaise: 10000, // ₹100.00 per strip of 10
      discountPercent: 15, // 15% off -> ₹85.00 per strip
      unitsPerPack: 10,
      baseUnitsDeducted: 5, // 5 loose tablets
      unitCostPaise: 600, // ₹6.00 per tablet cost
      taxRatePercent: 5,
      taxInclusive: true,
    });

    assert.equal(line.lineTotalPaise, 4250, '5 tablets at ₹85/10-strip must equal 4250 paise (₹42.50)');
    assert.equal(line.discountPaise, 750, '15% discount on ₹50 MRP = 750 paise');
  });

  await t.test('2. Gross profit excludes GST collected (₹90 tax-inclusive @ 5% GST, ₹60 cost = ₹25.71 profit)', () => {
    const line = calculatePharmacyLinePaise({
      packMrpPaise: 9000, // ₹90.00
      discountPercent: 0,
      unitsPerPack: 1,
      baseUnitsDeducted: 1,
      unitCostPaise: 6000, // ₹60.00
      taxRatePercent: 5,
      taxInclusive: true,
    });

    assert.equal(line.taxablePaise, 8571, 'Taxable sales before 5% GST must be 8571 paise (₹85.71)');
    assert.equal(line.totalTaxPaise, 429, 'GST collected = 429 paise');
    assert.equal(line.cgstPaise + line.sgstPaise, line.totalTaxPaise);
    assert.equal(line.grossProfitPaise, 2571, 'Gross profit excluding GST must be 2571 paise (₹25.71)');
  });

  await t.test('3. Sealed-strip & loose-tablet invariant (100 received -> 5 sold -> 95 = 9 sealed + 5 loose)', () => {
    const initial = computePackState(100, 10);
    assert.deepEqual(initial, { sealedPacks: 10, looseUnitsAvailable: 0 });

    const afterSale = computePackState(95, 10);
    assert.deepEqual(afterSale, { sealedPacks: 9, looseUnitsAvailable: 5 });
    assert.equal(afterSale.sealedPacks * 10 + afterSale.looseUnitsAvailable, 95);
  });

  await t.test('4. Effective-dated GST profile resolution', () => {
    const item = {
      hsn: '3004',
      taxRate: 12,
      taxProfiles: [
        { hsnCode: '3004', taxRatePercent: 12, effectiveFrom: new Date('2025-01-01') },
        { hsnCode: '3004', taxRatePercent: 5, effectiveFrom: new Date('2026-06-01') },
      ],
    };

    const older = resolveEffectiveTaxProfile(item, new Date('2026-01-15'));
    assert.equal(older.taxRatePercent, 12);

    const newer = resolveEffectiveTaxProfile(item, new Date('2026-07-01'));
    assert.equal(newer.taxRatePercent, 5);
  });

  await t.test('5. Counter Invoice allows walk-in without companyId; Trade Invoice requires companyId', () => {
    const tenantId = new mongoose.Types.ObjectId();
    const userId = new mongoose.Types.ObjectId();

    const sampleItems = [{ name: 'Medicine A 100mg', quantity: 5, unitPrice: 8.5 }];

    const counterInv = new Invoice({
      invoiceNumber: 'CB-20261126-001',
      saleChannel: 'COUNTER',
      dueDate: new Date(),
      billingAddress: { name: 'Walk-in Patient' },
      items: sampleItems,
      createdBy: userId,
      tenantId,
    });
    assert.equal(counterInv.validateSync(), undefined);

    const tradeInv = new Invoice({
      invoiceNumber: 'INV-2026-001',
      saleChannel: 'TRADE',
      dueDate: new Date(),
      billingAddress: { name: 'Apollo Pharmacy' },
      items: sampleItems,
      createdBy: userId,
      tenantId,
    });
    const tradeErr = tradeInv.validateSync();
    assert.ok(tradeErr?.errors?.companyId, 'TRADE invoice must require companyId');
  });

  await t.test('6. Idempotency request-hash detects payload mismatch for same key', () => {
    const h1 = computeRequestHash({ lines: [{ productId: 'p1', quantity: 5 }] });
    const h2 = computeRequestHash({ lines: [{ productId: 'p1', quantity: 5 }] });
    const h3 = computeRequestHash({ lines: [{ productId: 'p1', quantity: 6 }] });

    assert.equal(h1, h2);
    assert.notEqual(h1, h3);
  });
});
