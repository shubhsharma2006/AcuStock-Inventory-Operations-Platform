'use strict';

const { scopedRows, branchFilter } = require('../core/permissions/drawers');
const Invoice = require('../models/Invoice');
const CreditNote = require('../models/CreditNote');
const InventoryLot = require('../models/InventoryLot');
const StockLedger = require('../models/StockLedger');
const CashShift = require('../models/CashShift');
const VendorBill = require('../models/VendorBill');
const ExpiryAlertService = require('./expiryAlert.service');
const { shiftReview } = require('./shiftReview');
const { calculateShiftExpectedCash } = require('./cashShiftService');

/**
 * Pure margin & waste-loss calculator guaranteeing zero double-counting of COGS:
 * - Every return (RESTOCK, QUARANTINE, or SCRAP) reverses sale revenue AND original sale COGS.
 * - Non-resellable scrapped returns and expired write-offs recognize loss ONCE under wasteAndExpiryLossPaise.
 */
function computeMarginSummaryFromLedger({
  invoices = [],
  creditNotes = [],
  expiredWriteOffCostPaise = 0,
}) {
  let grossSalesPaise = 0;
  let grossTaxableSalesPaise = 0;
  let grossGstCollectedPaise = 0;
  let grossCogsPaise = 0;

  for (const inv of invoices) {
    if (inv.status === 'CANCELLED') continue;
    const tp = inv.totalsPaise;
    if (tp && tp.grandTotalPaise > 0) {
      grossSalesPaise += tp.grandTotalPaise || 0;
      grossTaxableSalesPaise += tp.taxablePaise || 0;
      grossGstCollectedPaise += tp.totalTaxPaise || 0;
      grossCogsPaise += tp.costPaise || 0;
    } else {
      const items = inv.items || [];
      grossSalesPaise += items.reduce((s, l) => s + (l.lineTotalPaise || Math.round((l.lineTotal || 0) * 100)), 0);
      grossTaxableSalesPaise += items.reduce((s, l) => s + (l.taxablePaise || Math.round((l.taxableAmount || 0) * 100)), 0);
      grossGstCollectedPaise += items.reduce(
        (s, l) => s + (l.cgstPaise || 0) + (l.sgstPaise || 0) + (l.igstPaise || 0),
        0
      );
      grossCogsPaise += items.reduce((s, l) => s + (l.costPaise || 0), 0);
    }
  }

  let returnRefundPaise = 0;
  let returnTaxableReversalPaise = 0;
  let returnGstReversalPaise = 0;
  let returnCogsReversalPaise = 0;
  let scrapReturnWasteLossPaise = 0;

  for (const cn of creditNotes) {
    if (cn.status === 'VOID') continue;
    const tp = cn.totalsPaise;
    if (tp && tp.grandTotalPaise > 0) {
      returnRefundPaise += tp.grandTotalPaise || 0;
      returnTaxableReversalPaise += tp.taxablePaise || 0;
      returnGstReversalPaise += tp.totalTaxPaise || 0;
      returnCogsReversalPaise += tp.costReversalPaise || 0;
      scrapReturnWasteLossPaise += tp.wasteLossPaise || 0;
    } else {
      const items = cn.items || [];
      returnRefundPaise += items.reduce((s, l) => s + (l.refundPaise || Math.round((l.total || 0) * 100)), 0);
      returnTaxableReversalPaise += items.reduce((s, l) => s + (l.taxablePaise || Math.round((l.taxableAmount || 0) * 100)), 0);
      returnGstReversalPaise += items.reduce((s, l) => s + (l.cgstPaise || 0) + (l.sgstPaise || 0) + (l.igstPaise || 0), 0);
      returnCogsReversalPaise += items.reduce((s, l) => s + (l.costReversalPaise || 0), 0);
      scrapReturnWasteLossPaise += items
        .filter((l) => l.disposition === 'SCRAP')
        .reduce((s, l) => s + (l.costReversalPaise || 0), 0);
    }
  }

  const netSalesInclGstPaise = grossSalesPaise - returnRefundPaise;
  const netGstCollectedPaise = grossGstCollectedPaise - returnGstReversalPaise;
  const netTaxableSalesPaise = grossTaxableSalesPaise - returnTaxableReversalPaise;
  const netCogsPaise = grossCogsPaise - returnCogsReversalPaise;
  const grossProfitPaise = netTaxableSalesPaise - netCogsPaise;
  const wasteAndExpiryLossPaise = scrapReturnWasteLossPaise + Math.max(0, Math.trunc(Number(expiredWriteOffCostPaise) || 0));
  const netMarginAfterWastePaise = grossProfitPaise - wasteAndExpiryLossPaise;
  const grossMarginPercent =
    netTaxableSalesPaise > 0
      ? Math.round((grossProfitPaise / netTaxableSalesPaise) * 10000) / 100
      : 0;

  return {
    reportTitle: 'Pharmacy Gross Margin & Tax Report',
    grossSalesPaise,
    returnRefundPaise,
    netSalesInclGstPaise,
    grossGstCollectedPaise,
    returnGstReversalPaise,
    netGstCollectedPaise,
    grossTaxableSalesPaise,
    returnTaxableReversalPaise,
    netTaxableSalesPaise,
    grossCogsPaise,
    returnCogsReversalPaise,
    netCogsPaise,
    grossProfitPaise,
    grossMarginPercent,
    scrapReturnWasteLossPaise,
    expiredWriteOffCostPaise: Math.max(0, Math.trunc(Number(expiredWriteOffCostPaise) || 0)),
    wasteAndExpiryLossPaise,
    netMarginAfterWastePaise,
  };
}

/**
 * Query DB and compute Pharmacy Gross Margin Report for a date range & channel.
 */
async function getPharmacyMarginReport({ tenantId, from = null, to = null, channel = 'ALL' }) {
  const dateFilter = {};
  if (from) dateFilter.$gte = new Date(from);
  if (to) dateFilter.$lte = new Date(to);

  const invFilter = { tenantId, status: { $ne: 'CANCELLED' } };
  const cnFilter = { tenantId, status: { $ne: 'VOID' } };
  const ledgerFilter = {
    tenantId,
    type: { $in: ['ADJUSTMENT_OUT', 'OUT'] },
    reasonCode: { $in: ['EXPIRED', 'DAMAGE'] },
  };

  if (Object.keys(dateFilter).length > 0) {
    invFilter.invoiceDate = dateFilter;
    cnFilter.creditNoteDate = dateFilter;
    ledgerFilter.createdAt = dateFilter;
  }
  if (channel && channel !== 'ALL') {
    invFilter.saleChannel = channel;
    cnFilter.returnChannel = channel;
  }

  const [invoices, creditNotes, writeOffLedgers] = await Promise.all([
    Invoice.find(invFilter).read('secondaryPreferred').lean(),
    CreditNote.find(cnFilter).lean(),
    StockLedger.find(ledgerFilter).lean(),
  ]);

  // Estimate expired/damage write-off cost from linked lots if present
  const lotIds = [];
  for (const l of writeOffLedgers) {
    for (const alloc of l.lotAllocations || []) {
      if (alloc.lotId) lotIds.push(alloc.lotId);
    }
  }
  const lots = lotIds.length > 0
    ? await InventoryLot.find({ _id: { $in: lotIds }, tenantId }).select('costPaise unitsPerPack').lean()
    : [];
  const lotMap = new Map(lots.map((lt) => [String(lt._id), lt]));

  let expiredWriteOffCostPaise = 0;
  for (const l of writeOffLedgers) {
    for (const alloc of l.lotAllocations || []) {
      const lot = lotMap.get(String(alloc.lotId));
      if (lot && lot.costPaise) {
        const unitCost = Math.round(lot.costPaise / Math.max(1, lot.unitsPerPack || 1));
        expiredWriteOffCostPaise += unitCost * (alloc.quantity || 0);
      }
    }
  }

  const summary = computeMarginSummaryFromLedger({
    invoices,
    creditNotes,
    expiredWriteOffCostPaise,
  });

  return {
    ...summary,
    invoiceCount: invoices.length,
    creditNoteCount: creditNotes.length,
  };
}

/**
 * Expiry risk valuation report (cost & MRP at risk across urgency buckets + RTV candidates).
 */
async function getExpiryRiskReport({ tenantId, warehouseId = null }) {
  const filter = {
    tenantId,
    $or: [{ remainingQty: { $gt: 0 } }, { reservedQty: { $gt: 0 } }, { quarantinedQty: { $gt: 0 } }, { expiredQty: { $gt: 0 } }],
  };
  if (warehouseId) filter.warehouseId = warehouseId;

  const lots = await InventoryLot.find(filter)
    .populate('productId', 'name sku uom verticalData')
    .sort({ expiryDate: 1 })
    .read('secondaryPreferred')
    .lean();

  const buckets = {
    EXPIRED: { count: 0, units: 0, costAtRiskPaise: 0, mrpAtRiskPaise: 0, lots: [] },
    CRITICAL: { count: 0, units: 0, costAtRiskPaise: 0, mrpAtRiskPaise: 0, lots: [] },
    WARNING: { count: 0, units: 0, costAtRiskPaise: 0, mrpAtRiskPaise: 0, lots: [] },
    NOTICE: { count: 0, units: 0, costAtRiskPaise: 0, mrpAtRiskPaise: 0, lots: [] },
    NORMAL: { count: 0, units: 0, costAtRiskPaise: 0, mrpAtRiskPaise: 0, lots: [] },
  };

  const now = new Date();
  for (const lot of lots) {
    const units = (lot.remainingQty || 0) + (lot.reservedQty || 0) + (lot.quarantinedQty || 0) + (lot.expiredQty || 0);
    if (units <= 0) continue;

    const { daysRemaining, tier } = ExpiryAlertService.categorizeExpiry(lot.expiryDate, now);
    const unitsPerPack = Math.max(1, lot.unitsPerPack || 1);
    const costAtRiskPaise = Math.round((lot.costPaise || 0) * units / unitsPerPack);
    const mrpAtRiskPaise = Math.round((lot.mrpPaise || 0) * units / unitsPerPack);

    const b = buckets[tier] || buckets.NORMAL;
    b.count += 1;
    b.units += units;
    b.costAtRiskPaise += costAtRiskPaise;
    b.mrpAtRiskPaise += mrpAtRiskPaise;
    b.lots.push({
      lotId: lot._id,
      lotNumber: lot.lotNumber,
      productName: lot.productId?.name || 'Unknown',
      sku: lot.productId?.sku || '',
      expiryDate: lot.expiryDate,
      daysRemaining,
      units,
      status: lot.status,
      costAtRiskPaise,
      mrpAtRiskPaise,
      reservedUnits: lot.reservedQty || 0,
      rtvEligible: (lot.expiredQty || 0) > 0 || (lot.quarantinedQty || 0) > 0 ||
        (tier === 'CRITICAL' && lot.status === 'ACTIVE' && lot.remainingQty > 0),
    });
  }

  return { buckets };
}

/**
 * Daily & multi-counter shift reconciliation + pending refund payouts + customer credit & supplier AP summary.
 */
async function getDailyReconciliationReport({ assignedWarehouseIds = [], tenantId, date = null, counterCode = null }) {
  const target = date ? new Date(date) : new Date();
  const startOfDay = new Date(target);
  startOfDay.setHours(0, 0, 0, 0);
  const endOfDay = new Date(target);
  endOfDay.setHours(23, 59, 59, 999);

  const shiftFilter = {
    ...branchFilter(assignedWarehouseIds),
    tenantId,
    $or: [{ status: 'OPEN' }, { openedAt: { $gte: startOfDay, $lte: endOfDay } }],
  };
  if (counterCode) shiftFilter.counterCode = String(counterCode).trim().toUpperCase();

  const [shifts, pendingPayouts, unpaidVendorBills, dayInvoices] = await Promise.all([
    CashShift.find(shiftFilter).populate('openedBy closedBy', 'name email').sort({ openedAt: -1 }).lean(),
    scopedRows(CreditNote, { tenantId, refundStatus: 'PENDING_PAYOUT', status: 'ISSUED' }, assignedWarehouseIds),
    assignedWarehouseIds.length ? [] : VendorBill.find({ tenantId, status: { $in: ['UNDER_REVIEW', 'APPROVED', 'PARTIALLY_PAID'] } })
      .populate('supplierId', 'name')
      .lean(),
    scopedRows(Invoice, {
      tenantId,
      saleChannel: 'COUNTER',
      invoiceDate: { $gte: startOfDay, $lte: endOfDay },
      status: { $ne: 'CANCELLED' },
    }, assignedWarehouseIds),
  ]);

  // Batch reads across the already authorized shifts. Do not load patient fields.
  const shiftIds = shifts.map(s => s._id);
  const [receipts, refunds] = shiftIds.length ? await Promise.all([
    Invoice.find({ tenantId, shiftId: { $in: shiftIds } })
      .select('shiftId paymentBreakdown totalsPaise.grandTotalPaise financialSummary.grandTotal').lean(),
    CreditNote.find({ tenantId, refundShiftId: { $in: shiftIds }, refundStatus: 'REFUNDED' })
      .select('refundShiftId refundStatus refundMethod payoutPaise totalsPaise.grandTotalPaise financialSummary.grandTotal').lean(),
  ]) : [[], []];
  function byDrawer(rows, field) {
    const groups = new Map();
    for (const row of rows) {
      const id = String(row[field]);
      if (!groups.has(id)) groups.set(id, []);
      groups.get(id).push(row);
    }
    return groups;
  }
  const billsByShift = byDrawer(receipts, 'shiftId');
  const refundsByShift = byDrawer(refunds, 'refundShiftId');
  const shiftSummaries = shifts.map(shift => {
    const invoices = billsByShift.get(String(shift._id)) || [];
    const liveCalc = calculateShiftExpectedCash({
      openingFloatPaise: shift.openingFloatPaise,
      invoices,
      cashMovements: shift.cashMovements,
      refundedCreditNotes: refundsByShift.get(String(shift._id)) || [],
    });
    return { shift, liveCalc, review: shiftReview(shift, invoices.length, liveCalc) };
  });

  const dayCollectionsPaise = { CASH: 0, UPI: 0, CARD: 0, BANK_TRANSFER: 0, CREDIT: 0 };
  for (const inv of dayInvoices) {
    if (Array.isArray(inv.paymentBreakdown) && inv.paymentBreakdown.length > 0) {
      for (const p of inv.paymentBreakdown) {
        dayCollectionsPaise[p.method] = (dayCollectionsPaise[p.method] || 0) + (p.amountPaise || 0);
      }
    } else {
      const gt = inv.totalsPaise?.grandTotalPaise ?? Math.round((inv.financialSummary?.grandTotal || 0) * 100);
      dayCollectionsPaise.CASH += gt;
    }
  }

  return {
    date: startOfDay.toISOString().slice(0, 10),
    dayCollectionsPaise,
    shifts: shiftSummaries,
    pendingCreditNotePayouts: {
      count: pendingPayouts.length,
      totalPaise: pendingPayouts.reduce(
        (s, c) => s + (c.payoutPaise ?? c.totalsPaise?.grandTotalPaise ?? Math.round((c.financialSummary?.grandTotal || 0) * 100)),
        0
      ),
      items: pendingPayouts,
    },
    supplierPayablesDue: assignedWarehouseIds.length ? null : {
      count: unpaidVendorBills.length,
      totalAmountDueRupees: unpaidVendorBills.reduce((s, b) => s + (b.financialSummary?.amountDue || 0), 0),
      totalShortageClaimsPaise: unpaidVendorBills.reduce((s, b) => s + (b.shortageClaimPaise || 0), 0),
    },
  };
}

module.exports = {
  computeMarginSummaryFromLedger,
  getPharmacyMarginReport,
  getExpiryRiskReport,
  getDailyReconciliationReport,
};
