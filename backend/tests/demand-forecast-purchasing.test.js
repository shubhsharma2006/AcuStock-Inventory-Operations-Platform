'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const { computeDemandAndPurchasingPlan } = require('../src/ai/forecasting/demandForecastService');

test('AcuStock Intelligence L2 — Demand Velocity, Supplier Comparison & Budgeted Purchasing', async (t) => {
  await t.test('1. Computes weighted daily velocity, picks lowest-cost supplier, and respects owner budget cap', () => {
    const now = new Date('2026-12-13T00:00:00Z');
    const supA = new mongoose.Types.ObjectId();
    const supB = new mongoose.Types.ObjectId();
    const fastMedId = new mongoose.Types.ObjectId();
    const slowMedId = new mongoose.Types.ObjectId();

    const items = [
      {
        _id: fastMedId,
        name: 'Paracetamol 650mg',
        sku: 'PARA-650',
        uom: 'STRIP',
        leadTimeDays: 5,
        lowStockThreshold: 10,
        purchasePrice: 20,
        salesPrice: 35,
      },
      {
        _id: slowMedId,
        name: 'Vitamin D3',
        sku: 'VIT-D3',
        uom: 'STRIP',
        leadTimeDays: 5,
        lowStockThreshold: 10,
        purchasePrice: 90,
        salesPrice: 120,
      },
    ];

    const lots = [
      { productId: fastMedId, status: 'ACTIVE', remainingQty: 15, expiryDate: new Date(now.getTime() + 90 * 86400000) },
      { productId: slowMedId, status: 'ACTIVE', remainingQty: 5, expiryDate: new Date(now.getTime() + 90 * 86400000) },
    ];

    // Fast med sells 10/day over last 7 days; slow med sells 1/day
    const outLedgers = [
      { productId: fastMedId, type: 'OUT', quantity: 70, createdAt: new Date(now.getTime() - 2 * 86400000) },
      { productId: slowMedId, type: 'OUT', quantity: 7, createdAt: new Date(now.getTime() - 2 * 86400000) },
    ];

    const vendorBills = [
      { supplierId: supA, status: 'APPROVED', items: [{ productId: fastMedId, unitPrice: 22 }] },
      { supplierId: supB, status: 'APPROVED', items: [{ productId: fastMedId, unitPrice: 18 }] }, // Cheaper supplier
    ];

    const suppliers = [
      { _id: supA, name: 'Supplier A' },
      { _id: supB, name: 'Supplier B (Cheaper)' },
    ];

    const plan = computeDemandAndPurchasingPlan({
      items,
      lots,
      outLedgers,
      vendorBills,
      suppliers,
      budgetPaise: 400000, // ₹4,000 cap -> enough for fastMed (~₹3,474) but defers slowMed
      targetCoverDays: 30,
      now,
    });

    assert.equal(plan.recommendations.length, 2);
    assert.equal(plan.recommendations[0].name, 'Paracetamol 650mg');
    assert.equal(plan.recommendations[0].bestSupplierName, 'Supplier B (Cheaper)');
    assert.equal(plan.recommendations[0].bestUnitCostPaise, 1800);
    assert.equal(plan.recommendations[0].withinBudget, true);
    assert.equal(plan.recommendations[1].withinBudget, false);
    assert.ok(plan.allocatedSpendPaise <= 400000);
  });
});
