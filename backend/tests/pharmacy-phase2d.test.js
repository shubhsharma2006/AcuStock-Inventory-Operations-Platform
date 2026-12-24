'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const CashShift = require('../src/models/CashShift');
const CreditNote = require('../src/models/CreditNote');
const {
  calculateShiftExpectedCash,
  openCashShift,
  recordShiftCashMovement,
  completeCreditNoteRefundPayout,
} = require('../src/services/cashShiftService');
const { computeMarginSummaryFromLedger } = require('../src/services/pharmacyReportsService');

test('AcuStock Pharmacy Phase 2D — CashShift Lifecycle & Non-Double-Counted Margin Accounting', async (t) => {
  await t.test('1. Waste loss without double-counting COGS: ₹100 sale / ₹60 cost / ₹100 scrapped return = -₹60 exact loss (NOT -₹120)', () => {
    const sale = {
      totalsPaise: {
        taxablePaise: 10000,
        totalTaxPaise: 0,
        grandTotalPaise: 10000,
        costPaise: 6000,
      },
    };
    const scrapReturnCn = {
      totalsPaise: {
        taxablePaise: 10000,
        totalTaxPaise: 0,
        grandTotalPaise: 10000,
        costReversalPaise: 6000, // Reverses original COGS
        wasteLossPaise: 6000,    // Recognizes waste once
      },
    };

    const report = computeMarginSummaryFromLedger({
      invoices: [sale],
      creditNotes: [scrapReturnCn],
    });

    assert.equal(report.reportTitle, 'Pharmacy Gross Margin & Tax Report');
    assert.equal(report.netTaxableSalesPaise, 0);
    assert.equal(report.netCogsPaise, 0, 'COGS must be reversed so cost is not double-counted');
    assert.equal(report.grossProfitPaise, 0);
    assert.equal(report.wasteAndExpiryLossPaise, 6000);
    assert.equal(report.netMarginAfterWastePaise, -6000, 'Actual economic loss must equal ₹60 (6000 paise), not ₹120');
  });

  await t.test('2. Resellable RESTOCK return reverses COGS with zero waste loss', () => {
    const sale = {
      totalsPaise: { taxablePaise: 10000, totalTaxPaise: 1200, grandTotalPaise: 11200, costPaise: 6000 },
    };
    const restockCn = {
      totalsPaise: {
        taxablePaise: 10000,
        totalTaxPaise: 1200,
        grandTotalPaise: 11200,
        costReversalPaise: 6000,
        wasteLossPaise: 0,
      },
    };

    const report = computeMarginSummaryFromLedger({
      invoices: [sale],
      creditNotes: [restockCn],
    });
    assert.equal(report.netTaxableSalesPaise, 0);
    assert.equal(report.netCogsPaise, 0);
    assert.equal(report.wasteAndExpiryLossPaise, 0);
    assert.equal(report.netMarginAfterWastePaise, 0);
  });

  await t.test('3. CashShift schema enforces unique partial index (max 1 OPEN shift per counter) & blocks concurrent opening', async () => {
    const partialIdx = CashShift.schema.indexes().find(
      ([fields, opts]) =>
        fields.tenantId === 1 &&
        fields.counterCode === 1 &&
        opts.unique === true &&
        opts.partialFilterExpression?.status === 'OPEN'
    );
    assert.ok(partialIdx, 'Unique partial index on (tenantId, counterCode) for OPEN shifts must exist');

    const tenantId = new mongoose.Types.ObjectId();
    const userId = new mongoose.Types.ObjectId();
    const origFindOne = CashShift.findOne;
    CashShift.findOne = async () => ({ shiftNumber: 'SHF-EXISTING-01', status: 'OPEN' });

    try {
      await assert.rejects(
        () => openCashShift({ tenantId, userId, counterCode: 'COUNTER-1', openingFloatPaise: 0 }),
        (err) => err.statusCode === 409 && err.code === 'SHIFT_ALREADY_OPEN'
      );
    } finally {
      CashShift.findOne = origFindOne;
    }
  });

  await t.test('4. Closed shift rejects cash movements & cash refund payouts cleanly (409 SHIFT_CLOSED)', async () => {
    const tenantId = new mongoose.Types.ObjectId();
    const userId = new mongoose.Types.ObjectId();
    const shiftId = new mongoose.Types.ObjectId();
    const cnId = new mongoose.Types.ObjectId();

    const closedShift = new CashShift({
      _id: shiftId,
      shiftNumber: 'SHF-CLOSED-01',
      counterCode: 'COUNTER-1',
      status: 'CLOSED',
      openedBy: userId,
      tenantId,
    });

    const pendingCn = new CreditNote({
      _id: cnId,
      creditNoteNumber: 'CN-2D-01',
      payoutPaise: 5000,
      returnChannel: 'COUNTER',
      invoiceId: new mongoose.Types.ObjectId(),
      originalInvoiceNumber: 'CB-1',
      billingAddress: { name: 'Walk-in' },
      financialSummary: { taxableAmount: 50, grandTotal: 50 },
      totalsPaise: { grandTotalPaise: 5000 },
      refundStatus: 'PENDING_PAYOUT',
      issuedBy: userId,
      tenantId,
    });

    const origFindOneAndUpdate = CashShift.findOneAndUpdate;
    const origShiftFindOne = CashShift.findOne;
    const origCnFindOne = CreditNote.findOne;

    CashShift.findOneAndUpdate = async () => null;
    CashShift.findOne = (q) => ({
      lean: async () => closedShift,
      session: async () => closedShift,
    });
    CreditNote.findOne = () => ({ session: async () => pendingCn });

    try {
      await assert.rejects(
        () => recordShiftCashMovement({ tenantId, shiftId, userId, type: 'DEPOSIT', amountPaise: 50000 }),
        (err) => err.statusCode === 409 && err.code === 'SHIFT_CLOSED'
      );

      await assert.rejects(
        () => completeCreditNoteRefundPayout({ tenantId, creditNoteId: cnId, refundMethod: 'CASH', shiftId, userId, session: {} }),
        (err) => err.statusCode === 409 && err.code === 'SHIFT_CLOSED'
      );
    } finally {
      CashShift.findOneAndUpdate = origFindOneAndUpdate;
      CashShift.findOne = origShiftFindOne;
      CreditNote.findOne = origCnFindOne;
    }
  });

  await t.test('5. Shift expected cash calculation separates split payments, deposits, withdrawals, and ONLY completed CASH refunds', () => {
    const result = calculateShiftExpectedCash({
      openingFloatPaise: 100000, // ₹1000 float
      invoices: [
        {
          paymentBreakdown: [
            { method: 'CASH', amountPaise: 40000 }, // ₹400 cash
            { method: 'UPI', amountPaise: 60000 },  // ₹600 UPI
          ],
        },
        {
          paymentBreakdown: [
            { method: 'CREDIT', amountPaise: 25000 }, // ₹250 patient credit
          ],
        },
      ],
      cashMovements: [
        { type: 'DEPOSIT', amountPaise: 20000 },   // +₹200
        { type: 'WITHDRAWAL', amountPaise: 15000 }, // -₹150
      ],
      refundedCreditNotes: [
        { refundStatus: 'REFUNDED', refundMethod: 'CASH', totalsPaise: { grandTotalPaise: 5000 } }, // -₹50 cash payout
        { refundStatus: 'PENDING_PAYOUT', refundMethod: 'NONE', totalsPaise: { grandTotalPaise: 10000 } }, // Pending: must NOT reduce drawer
        { refundStatus: 'REFUNDED', refundMethod: 'UPI', totalsPaise: { grandTotalPaise: 8000 } }, // UPI refund: must NOT reduce cash drawer
      ],
    });

    assert.equal(result.byMethodPaise.CASH, 40000);
    assert.equal(result.byMethodPaise.UPI, 60000);
    assert.equal(result.byMethodPaise.CREDIT, 25000);
    assert.equal(result.cashRefundsPaise, 5000);
    // 100000 + 40000 + 20000 - 15000 - 5000 = 140000 (₹1400)
    assert.equal(result.expectedCashPaise, 140000);
  });
});
