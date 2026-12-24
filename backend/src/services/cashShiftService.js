'use strict';

const { branchFilter, requireInvoiceBranch } = require('../core/permissions/drawers');
const crypto = require('crypto');
const mongoose = require('mongoose');
const CashShift = require('../models/CashShift');
const Invoice = require('../models/Invoice');
const CreditNote = require('../models/CreditNote');

/**
 * Compute expected cash drawer & payment method breakdown for a shift.
 */
function calculateShiftExpectedCash({
  openingFloatPaise = 0,
  invoices = [],
  cashMovements = [],
  refundedCreditNotes = [],
}) {
  const byMethodPaise = { CASH: 0, UPI: 0, CARD: 0, BANK_TRANSFER: 0, CREDIT: 0 };

  for (const inv of invoices) {
    if (Array.isArray(inv.paymentBreakdown) && inv.paymentBreakdown.length > 0) {
      for (const p of inv.paymentBreakdown) {
        const m = String(p.method || 'CASH').toUpperCase();
        byMethodPaise[m] = (byMethodPaise[m] || 0) + (Number(p.amountPaise) || 0);
      }
    } else {
      const gt = inv.totalsPaise?.grandTotalPaise ?? Math.round((inv.financialSummary?.grandTotal || 0) * 100);
      byMethodPaise.CASH += gt;
    }
  }

  let depositsPaise = 0;
  let withdrawalsPaise = 0;
  let cashMovementsRefundPaise = 0;
  for (const m of cashMovements) {
    const amt = Math.max(0, Math.trunc(Number(m.amountPaise) || 0));
    if (m.type === 'DEPOSIT') depositsPaise += amt;
    else if (m.type === 'WITHDRAWAL') withdrawalsPaise += amt;
    else if (m.type === 'CASH_REFUND') cashMovementsRefundPaise += amt;
  }

  // Only completed CASH payouts (never PENDING_PAYOUT or UPI/STORE_CREDIT) reduce cash drawer
  let cashRefundsFromCnPaise = 0;
  for (const cn of refundedCreditNotes) {
    if (cn.refundStatus === 'REFUNDED' && cn.refundMethod === 'CASH') {
      const refAmt = cn.payoutPaise ?? cn.totalsPaise?.grandTotalPaise ?? Math.round((cn.financialSummary?.grandTotal || 0) * 100);
      cashRefundsFromCnPaise += refAmt;
    }
  }

  const cashRefundsPaise = Math.max(cashMovementsRefundPaise, cashRefundsFromCnPaise);
  const expectedCashPaise =
    Math.trunc(Number(openingFloatPaise) || 0) +
    byMethodPaise.CASH +
    depositsPaise -
    withdrawalsPaise -
    cashRefundsPaise;

  return {
    byMethodPaise,
    depositsPaise,
    withdrawalsPaise,
    cashRefundsPaise,
    expectedCashPaise,
  };
}

/**
 * Open a cash shift for a counter (enforces max 1 OPEN shift per counter).
 */
async function openCashShift({
  tenantId,
  userId,
  counterCode,
  warehouseId = null,
  openingFloatPaise,
}) {
  const code = typeof counterCode === 'string' ? counterCode.trim().toUpperCase() : '';
  if (!code || !Number.isSafeInteger(openingFloatPaise) || openingFloatPaise < 0) {
    throw Object.assign(new Error('Enter a counter and a non-negative opening cash amount in paise'), { statusCode: 400 });
  }
  const existingOpen = await CashShift.findOne({ tenantId, counterCode: code, status: 'OPEN' });
  if (existingOpen) {
    const err = new Error(`Counter "${code}" already has an active open shift (${existingOpen.shiftNumber})`);
    err.statusCode = 409;
    err.code = 'SHIFT_ALREADY_OPEN';
    throw err;
  }

  const shiftNumber = `SHF-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
  try {
    const shift = await CashShift.create({
      shiftNumber,
      counterCode: code,
      warehouseId: warehouseId || null,
      status: 'OPEN',
      openedBy: userId,
      openedAt: new Date(),
      openingFloatPaise,
      tenantId,
    });
    return shift;
  } catch (err) {
    if (err.code === 11000) {
      const conflict = new Error(`Concurrent open shift conflict on counter "${code}"`);
      conflict.statusCode = 409;
      conflict.code = 'SHIFT_ALREADY_OPEN';
      throw conflict;
    }
    throw err;
  }
}

/**
 * Record cash deposit or withdrawal on an OPEN shift (rejects CLOSED shifts).
 */
async function recordShiftCashMovement({ assignedWarehouseIds = [], tenantId, shiftId, userId, type, amountPaise, reason = '' }) {
  if (!['DEPOSIT', 'WITHDRAWAL'].includes(type)) {
    const err = new Error('type must be DEPOSIT or WITHDRAWAL');
    err.statusCode = 400;
    throw err;
  }
  const amt = Math.trunc(Number(amountPaise) || 0);
  if (amt < 1) {
    const err = new Error('amountPaise must be >= 1');
    err.statusCode = 400;
    throw err;
  }

  const updated = await CashShift.findOneAndUpdate(
    { _id: shiftId, tenantId, openedBy: userId, ...branchFilter(assignedWarehouseIds), status: 'OPEN' },
    {
      $push: {
        cashMovements: {
          type,
          amountPaise: amt,
          reason,
          recordedBy: userId,
          recordedAt: new Date(),
        },
      },
    },
    { new: true }
  );

  if (!updated) {
    const existing = await CashShift.findOne({ _id: shiftId, tenantId, openedBy: userId, ...branchFilter(assignedWarehouseIds) }).lean();
    if (!existing) {
      const err = new Error('CashShift not found');
      err.statusCode = 404;
      throw err;
    }
    const err = new Error(`Shift "${existing.shiftNumber}" is CLOSED and cannot be modified`);
    err.statusCode = 409;
    err.code = 'SHIFT_CLOSED';
    throw err;
  }

  return updated;
}

// Reduce receivables once, at issue for new returns or at settlement for legacy notes.
async function allocateReturnCredit(invoice, amountPaise, session) {
  const due = Math.round(invoice.financialSummary.amountDue * 100);
  if (!Number.isSafeInteger(due) || due < 0 || !Number.isSafeInteger(amountPaise) || amountPaise < 0 ||
      invoice.status === 'CANCELLED') {
    throw Object.assign(new Error('Invalid invoice balance for return'), { statusCode: 409 });
  }
  const appliedToDuePaise = Math.min(due, amountPaise);
  const payoutPaise = amountPaise - appliedToDuePaise;
  const allocation = { appliedToDuePaise, payoutPaise };
  if (appliedToDuePaise > 0) {
    allocation.allocatedToInvoiceId = invoice._id;
    const remaining = due - appliedToDuePaise;
    const update = { 'financialSummary.amountDue': remaining / 100 };
    if (!remaining) update.status = 'PAID';
    await Invoice.updateOne({ _id: invoice._id, tenantId: invoice.tenantId }, { $set: update }, { session });
    if (invoice.companyId) {
      const Company = require('../models/Company');
      const buyer = await Company.findOne({ _id: invoice.companyId, tenantId: invoice.tenantId }).session(session);
      if (!buyer) throw Object.assign(new Error('Missing receivable account'), { statusCode: 409 });
      buyer.outstandingBalance = Math.max(0, Math.round(buyer.outstandingBalance * 100) - appliedToDuePaise) / 100;
      await buyer.save({ session });
    }
  }
  if (!payoutPaise) {
    allocation.status = 'ALLOCATED';
    allocation.refundStatus = 'APPLIED_TO_CREDIT';
    allocation.refundMethod = 'STORE_CREDIT';
  }
  return allocation;
}

/**
 * Complete refund payout on an issued Credit Note separately from Credit Note creation.
 */
async function completeCreditNoteRefundPayout({
  tenantId,
  assignedWarehouseIds = [],
  creditNoteId,
  refundMethod = 'CASH',
  shiftId = null,
  userId,
  session: externalSession = null,
}) {
  const method = String(refundMethod || 'CASH').toUpperCase();
  if (!['CASH', 'UPI', 'CARD', 'BANK_TRANSFER', 'STORE_CREDIT'].includes(method)) {
    const err = new Error('Invalid refundMethod');
    err.statusCode = 400;
    throw err;
  }

  const runTx = async (session) => {
    const cn = await CreditNote.findOne({ _id: creditNoteId, tenantId }).session(session);
    if (!cn) {
      const err = new Error('CreditNote not found');
      err.statusCode = 404;
      throw err;
    }
    if (assignedWarehouseIds.length) {
      const invoice = await Invoice.findOne({ tenantId, _id: cn.invoiceId }).select('shiftId').session(session);
      await requireInvoiceBranch(invoice, tenantId, assignedWarehouseIds, session);
    }
    if (cn.refundStatus !== 'PENDING_PAYOUT' || cn.status !== 'ISSUED') {
      const err = new Error(`CreditNote "${cn.creditNoteNumber}" refund is already completed`);
      err.statusCode = 409;
      throw err;
    }

    if (cn.payoutPaise == null && (cn.rmaId || cn.returnChannel === 'COUNTER')) {
      const invoice = await Invoice.findOne({ _id: cn.invoiceId, tenantId }).session(session);
      if (!invoice) throw Object.assign(new Error('Original invoice unavailable'), { statusCode: 409 });
      const total = cn.totalsPaise?.grandTotalPaise || Math.round(cn.financialSummary.grandTotal * 100);
      cn.set(await allocateReturnCredit(invoice, total, session));
      if (!cn.payoutPaise) return cn.save({ session });
    }
    const payoutPaise = cn.payoutPaise ?? Math.round(cn.financialSummary.grandTotal * 100);
    if (method === 'STORE_CREDIT' && cn.payoutPaise != null) {
      throw Object.assign(new Error('Invoice credit already applied. Select a payout method for the remainder.'), {
        statusCode: 409,
      });
    }

    if (method === 'CASH') {
      if (!shiftId) {
        const err = new Error('Open shiftId is required for a CASH refund payout');
        err.statusCode = 400;
        throw err;
      }
      const shift = await CashShift.findOne({ _id: shiftId, tenantId, openedBy: userId, ...branchFilter(assignedWarehouseIds) }).session(session);
      if (!shift) {
        const err = new Error('CashShift not found');
        err.statusCode = 404;
        throw err;
      }
      if (shift.status !== 'OPEN') {
        const err = new Error(`Cannot pay cash refund from closed shift "${shift.shiftNumber}"`);
        err.statusCode = 409;
        err.code = 'SHIFT_CLOSED';
        throw err;
      }
      shift.cashMovements.push({
        type: 'CASH_REFUND',
        amountPaise: payoutPaise,
        reason: `Refund payout for ${cn.creditNoteNumber}`,
        referenceId: cn._id,
        recordedBy: userId,
        recordedAt: new Date(),
      });
      await shift.save({ session });
    }

    cn.refundStatus = method === 'STORE_CREDIT' ? 'APPLIED_TO_CREDIT' : 'REFUNDED';
    cn.status = method === 'STORE_CREDIT' ? 'ALLOCATED' : 'REFUNDED';
    cn.refundMethod = method;
    cn.refundPaidAt = new Date();
    cn.refundShiftId = method === 'CASH' ? shiftId : null;
    await cn.save({ session });

    return cn;
  };

  if (externalSession) return runTx(externalSession);
  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => {
      result = await runTx(session);
    });
    return result;
  } finally {
    await session.endSession();
  }
}

/**
 * Close an OPEN shift, freezing expected cash, counted cash, variance, and approval state.
 */
async function closeCashShift({ assignedWarehouseIds = [], tenantId, shiftId, userId, countedCashPaise, varianceNotes = '' }) {
  const counted = countedCashPaise;
  if (!Number.isSafeInteger(counted) || counted < 0) {
    const err = new Error('countedCashPaise must be a non-negative integer');
    err.statusCode = 400;
    throw err;
  }

  const session = await mongoose.startSession();
  try {
    let closedShift;
    let summary;

    await session.withTransaction(async () => {
      const shift = await CashShift.findOne({ _id: shiftId, tenantId, openedBy: userId, ...branchFilter(assignedWarehouseIds) }).session(session);
      if (!shift) {
        const err = new Error('CashShift not found');
        err.statusCode = 404;
        throw err;
      }
      if (shift.status !== 'OPEN') {
        const err = new Error(`Shift "${shift.shiftNumber}" is already CLOSED`);
        err.statusCode = 409;
        err.code = 'SHIFT_CLOSED';
        throw err;
      }

      const [invoices, refundedCns] = await Promise.all([
        Invoice.find({ tenantId, shiftId: shift._id }).lean().session(session),
        CreditNote.find({ tenantId, refundShiftId: shift._id, refundStatus: 'REFUNDED' }).lean().session(session),
      ]);

      summary = calculateShiftExpectedCash({
        openingFloatPaise: shift.openingFloatPaise,
        invoices,
        cashMovements: shift.cashMovements,
        refundedCreditNotes: refundedCns,
      });

      const variancePaise = counted - summary.expectedCashPaise;
      shift.expectedCashPaise = summary.expectedCashPaise;
      shift.countedCashPaise = counted;
      shift.variancePaise = variancePaise;
      shift.varianceApprovalStatus = variancePaise === 0 ? 'NONE' : 'PENDING_REVIEW';
      shift.varianceNotes = varianceNotes;
      shift.status = 'CLOSED';
      shift.closedBy = userId;
      shift.closedAt = new Date();

      await shift.save({ session });
      closedShift = shift;
    });

    return { shift: closedShift, summary };
  } finally {
    await session.endSession();
  }
}

/**
 * Approve variance on a closed shift.
 */
async function approveShiftVariance({ tenantId, shiftId, adminUserId, notes = '', assignedWarehouseIds = [] }) {
  const shift = await CashShift.findOneAndUpdate({
    _id: shiftId, tenantId, ...branchFilter(assignedWarehouseIds),
    status: 'CLOSED', varianceApprovalStatus: 'PENDING_REVIEW',
    openedBy: { $ne: adminUserId }, closedBy: { $ne: adminUserId },
  }, { $set: { varianceApprovalStatus: 'APPROVED', varianceApprovedBy: adminUserId,
    varianceApprovedAt: new Date(), ...(notes ? { varianceNotes: notes } : {}) } }, { new: true });
  if (!shift) throw Object.assign(new Error('No eligible variance for independent approval'), { statusCode: 409 });
  return shift;
}

module.exports = {
  allocateReturnCredit,
  calculateShiftExpectedCash,
  openCashShift,
  recordShiftCashMovement,
  completeCreditNoteRefundPayout,
  closeCashShift,
  approveShiftVariance,
};
