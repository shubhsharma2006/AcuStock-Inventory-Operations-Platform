'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const LossPreventionAction = require('../src/models/LossPreventionAction');
const StockTransfer = require('../src/models/StockTransfer');
const AuditLog = require('../src/models/AuditLog');
const Counter = require('../src/models/Counter');
const {
  detectExpiryRtvOpportunities,
  detectBranchRedistributionOpportunities,
  detectSupplierOvercharges,
  detectFraudAndLeakage,
  approveAndExecuteAction,
} = require('../src/services/lossPreventionService');

test('AcuStock Intelligence L1 — Business Loss Prevention Engine & Action Queue', async (t) => {
  await t.test('1. Near-Expiry RTV analyzer identifies recoverable cost inside 60d window and ignores expired/healthy stock', () => {
    const now = new Date('2026-12-13T00:00:00Z');
    const lots = [
      {
        _id: new mongoose.Types.ObjectId(),
        lotNumber: 'NEAR-EXP-1',
        productId: new mongoose.Types.ObjectId(),
        supplierId: new mongoose.Types.ObjectId(),
        remainingQty: 50,
        unitsPerPack: 10,
        costPaise: 8000, // ₹80/pack -> ₹8/unit -> ₹400 at risk
        expiryDate: new Date(now.getTime() + 12 * 86400000),
        status: 'ACTIVE',
      },
      {
        _id: new mongoose.Types.ObjectId(),
        lotNumber: 'HEALTHY-1',
        productId: new mongoose.Types.ObjectId(),
        remainingQty: 100,
        unitsPerPack: 10,
        costPaise: 8000,
        expiryDate: new Date(now.getTime() + 180 * 86400000),
        status: 'ACTIVE',
      },
    ];

    const out = detectExpiryRtvOpportunities({ lots, now, expiryWindowDays: 60 });
    assert.equal(out.length, 1);
    assert.equal(out[0].actionType, 'EXPIRY_RTV');
    assert.equal(out[0].severity, 'CRITICAL');
    assert.equal(out[0].recoverablePaise, 40000);
  });

  await t.test('2. Intelligent Stock Redistribution stages transfer from slow overstocked branch to fast low-cover branch', () => {
    const productId = new mongoose.Types.ObjectId();
    const donorWh = new mongoose.Types.ObjectId();
    const needyWh = new mongoose.Types.ObjectId();

    const lots = [
      {
        _id: new mongoose.Types.ObjectId(),
        lotNumber: 'REDIST-LOT-1',
        productId,
        warehouseId: donorWh,
        remainingQty: 300,
        unitsPerPack: 10,
        costPaise: 5000,
        expiryDate: new Date(Date.now() + 120 * 86400000),
        status: 'ACTIVE',
      },
      {
        _id: new mongoose.Types.ObjectId(),
        lotNumber: 'REDIST-LOT-2',
        productId,
        warehouseId: needyWh,
        remainingQty: 10,
        unitsPerPack: 10,
        costPaise: 5000,
        expiryDate: new Date(Date.now() + 120 * 86400000),
        status: 'ACTIVE',
      },
    ];

    const velocityMap = new Map([
      [`${productId}:${donorWh}`, 2],  // 150 days of cover
      [`${productId}:${needyWh}`, 5],  // 2 days of cover (< 10d trigger)
    ]);

    const out = detectBranchRedistributionOpportunities({
      lots,
      velocityMap,
      warehouseIds: [donorWh, needyWh],
    });
    assert.equal(out.length, 1);
    assert.equal(out[0].actionType, 'BRANCH_REDISTRIBUTION');
    assert.equal(out[0].payload.quantity, 90); // 5/day * 20d - 10 stock = 90
    assert.equal(String(out[0].payload.fromWarehouse), String(donorWh));
    assert.equal(String(out[0].payload.toWarehouse), String(needyWh));
  });

  await t.test('3. Supplier Overcharge & Fraud/Discount Leakage analyzers detect >5% spikes and unauthorized discounts', () => {
    const pid = new mongoose.Types.ObjectId();
    const overcharges = detectSupplierOvercharges({
      recentBills: [
        {
          _id: new mongoose.Types.ObjectId(),
          billNumber: 'VB-901',
          vendorInvoiceNumber: 'SUP-901',
          status: 'APPROVED',
          items: [{ productId: pid, quantity: 10, unitPrice: 112 }], // ₹112 vs ₹100 baseline (+12%)
        },
      ],
      medianCostByProduct: new Map([[String(pid), 10000]]),
      overchargePct: 5,
    });
    assert.equal(overcharges.length, 1);
    assert.equal(overcharges[0].atRiskPaise, 12000); // ₹12 * 10 = ₹120

    const fraud = detectFraudAndLeakage({
      invoices: [
        {
          _id: new mongoose.Types.ObjectId(),
          invoiceNumber: 'CB-77',
          status: 'PAID',
          items: [{ productId: pid, name: 'Amox', discountPercent: 25, lineTotalPaise: 10000 }],
        },
      ],
      creditNotes: [
        { _id: new mongoose.Types.ObjectId(), refundMethod: 'CASH', totalsPaise: { grandTotalPaise: 5000 } },
        { _id: new mongoose.Types.ObjectId(), refundMethod: 'CASH', totalsPaise: { grandTotalPaise: 5000 } },
        { _id: new mongoose.Types.ObjectId(), refundMethod: 'CASH', totalsPaise: { grandTotalPaise: 5000 } },
      ],
      shifts: [
        { _id: new mongoose.Types.ObjectId(), shiftNumber: 'SHF-1', counterCode: 'C1', status: 'CLOSED', variancePaise: -20000 },
      ],
      itemMap: new Map([[String(pid), { verticalData: { defaultDiscountPercent: 10 } }]]),
      excessDiscountPct: 5,
    });
    assert.equal(fraud.length, 3); // unauthorized discount + cash shift variance + cash refund cluster
  });

  await t.test('4. 1-Click Approval of BRANCH_REDISTRIBUTION creates draft StockTransfer & records realizedSavingsPaise', async () => {
    const tenantId = new mongoose.Types.ObjectId();
    const userId = new mongoose.Types.ObjectId();
    const actionId = new mongoose.Types.ObjectId();

    const action = new LossPreventionAction({
      _id: actionId,
      actionType: 'BRANCH_REDISTRIBUTION',
      status: 'OPEN',
      severity: 'HIGH',
      title: 'Redistribute 50 units',
      summary: 'Move stock to high-demand branch',
      atRiskPaise: 25000,
      recoverablePaise: 25000,
      dedupeKey: 'REDIST:TEST',
      payload: {
        productId: new mongoose.Types.ObjectId(),
        lotId: new mongoose.Types.ObjectId(),
        lotNumber: 'LOT-1',
        fromWarehouse: new mongoose.Types.ObjectId(),
        toWarehouse: new mongoose.Types.ObjectId(),
        quantity: 50,
      },
      tenantId,
    });

    const origFindOne = LossPreventionAction.findOne;
    const origCounter = Counter.getNextSequence;
    const origTrfCreate = StockTransfer.create;
    const origAuditCreate = AuditLog.create;

    let createdTransfer = null;
    LossPreventionAction.findOne = () => ({ session: async () => action });
    action.save = async () => action;
    Counter.getNextSequence = async () => 'TRF-000123';
    StockTransfer.create = async ([doc]) => {
      createdTransfer = { _id: new mongoose.Types.ObjectId(), ...doc };
      return [createdTransfer];
    };
    AuditLog.create = async (doc) => ({ _id: new mongoose.Types.ObjectId(), ...doc });

    try {
      const updated = await approveAndExecuteAction({ tenantId, actionId, userId, userRole: 'ADMIN' });
      assert.equal(updated.status, 'APPROVED_EXECUTED');
      assert.equal(updated.realizedSavingsPaise, 25000);
      assert.equal(updated.executedEntityType, 'StockTransfer');
      assert.ok(createdTransfer);
      assert.equal(createdTransfer.status, 'DRAFT');
      assert.equal(createdTransfer.items[0].quantity, 50);
    } finally {
      LossPreventionAction.findOne = origFindOne;
      Counter.getNextSequence = origCounter;
      StockTransfer.create = origTrfCreate;
      AuditLog.create = origAuditCreate;
    }
  });
});
