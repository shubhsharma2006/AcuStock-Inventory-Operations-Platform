'use strict';

const mongoose = require('mongoose');
const Tenant = require('../models/Tenant');
const Item = require('../models/Item');
const InventoryLot = require('../models/InventoryLot');
const StockLedger = require('../models/StockLedger');
const Invoice = require('../models/Invoice');
const CreditNote = require('../models/CreditNote');
const VendorBill = require('../models/VendorBill');
const CashShift = require('../models/CashShift');
const StockTransfer = require('../models/StockTransfer');
const Counter = require('../models/Counter');
const AuditLog = require('../models/AuditLog');
const Notification = require('../models/Notification');
const LossPreventionAction = require('../models/LossPreventionAction');
const { executeSupplierRtv } = require('./returnService');

/**
 * Pure Analyzer 1: Near-expiry batches eligible for Supplier RTV recovery.
 */
function detectExpiryRtvOpportunities({ lots = [], now = new Date(), expiryWindowDays = 60 }) {
  const cutoff = new Date(now.getTime() + expiryWindowDays * 86400000);
  const candidates = [];

  for (const lot of lots) {
    if (!lot || lot.remainingQty <= 0 || !lot.expiryDate) continue;
    if (['RECALLED', 'EXPIRED'].includes(lot.status)) continue;
    const exp = new Date(lot.expiryDate);
    if (exp <= now || exp > cutoff) continue;

    const unitsPerPack = Math.max(1, lot.unitsPerPack || 1);
    const unitCostPaise = Math.round((lot.costPaise || 0) / unitsPerPack);
    const valuePaise = unitCostPaise * lot.remainingQty;
    if (valuePaise <= 0) continue;

    const daysLeft = Math.max(1, Math.ceil((exp.getTime() - now.getTime()) / 86400000));
    candidates.push({
      actionType: 'EXPIRY_RTV',
      severity: daysLeft <= 15 ? 'CRITICAL' : 'HIGH',
      title: `Return near-expiry batch ${lot.lotNumber} (${daysLeft}d left)`,
      summary: `${lot.remainingQty} base units expiring on ${exp.toISOString().slice(0, 10)}. Stage Supplier RTV to recover blocked cost.`,
      atRiskPaise: valuePaise,
      recoverablePaise: valuePaise,
      dedupeKey: `EXPIRY_RTV:${lot._id}`,
      payload: {
        lotId: lot._id,
        lotNumber: lot.lotNumber,
        productId: lot.productId?._id || lot.productId,
        warehouseId: lot.warehouseId || null,
        supplierId: lot.supplierId || null,
        qty: lot.remainingQty,
        bucket: 'SELLABLE',
        daysLeft,
      },
    });
  }

  return candidates;
}

/**
 * Pure Analyzer 2: Cross-branch stock redistribution from slow/excess warehouse to high-demand warehouse.
 */
function detectBranchRedistributionOpportunities({
  lots = [],
  velocityMap = new Map(), // key `${productId}:${warehouseId}` -> dailyUnits
  warehouseIds = [],
}) {
  if (!warehouseIds || warehouseIds.length < 2) return [];

  const byProductWarehouse = new Map();
  for (const lot of lots) {
    if (!lot.warehouseId || lot.remainingQty <= 0 || lot.status !== 'ACTIVE') continue;
    const pid = String(lot.productId?._id || lot.productId);
    const wid = String(lot.warehouseId?._id || lot.warehouseId);
    const key = `${pid}:${wid}`;
    const entry = byProductWarehouse.get(key) || { productId: pid, warehouseId: wid, totalUnits: 0, lots: [] };
    entry.totalUnits += lot.remainingQty;
    entry.lots.push(lot);
    byProductWarehouse.set(key, entry);
  }

  const productIds = new Set([...byProductWarehouse.values()].map((v) => v.productId));
  const candidates = [];

  for (const pid of productIds) {
    const entries = warehouseIds.map((wid) => {
      const k = `${pid}:${String(wid)}`;
      const stock = byProductWarehouse.get(k)?.totalUnits || 0;
      const dailyVel = velocityMap.get(k) || 0;
      const daysCover = dailyVel > 0 ? stock / dailyVel : (stock > 0 ? 999 : 0);
      return {
        warehouseId: String(wid),
        stock,
        dailyVel,
        daysCover,
        lots: byProductWarehouse.get(k)?.lots || [],
      };
    });

    const needy = entries
      .filter((e) => e.dailyVel > 0 && e.daysCover < 10)
      .sort((a, b) => a.daysCover - b.daysCover)[0];
    const donor = entries
      .filter((e) => e.warehouseId !== needy?.warehouseId && e.stock > 0 && e.daysCover > 45)
      .sort((a, b) => b.stock - a.stock)[0];

    if (!needy || !donor || donor.lots.length === 0) continue;

    // Pick earliest-expiry donor lot
    const donorLot = [...donor.lots].sort((a, b) => new Date(a.expiryDate) - new Date(b.expiryDate))[0];
    const neededUnits = Math.max(1, Math.ceil(needy.dailyVel * 20 - needy.stock));
    const safeDonorExcess = Math.max(0, donor.stock - Math.ceil(donor.dailyVel * 15));
    const transferQty = Math.min(donorLot.remainingQty, neededUnits, safeDonorExcess);
    if (transferQty <= 0) continue;

    const unitsPerPack = Math.max(1, donorLot.unitsPerPack || 1);
    const unitCostPaise = Math.round((donorLot.costPaise || 0) / unitsPerPack);
    const savedPurchasePaise = Math.max(1000, unitCostPaise * transferQty);

    candidates.push({
      actionType: 'BRANCH_REDISTRIBUTION',
      severity: needy.daysCover <= 4 ? 'CRITICAL' : 'HIGH',
      title: `Redistribute ${transferQty} units of batch ${donorLot.lotNumber} across branches`,
      summary: `Donor branch has ${Math.round(donor.daysCover)}d cover while destination has ${needy.daysCover.toFixed(1)}d cover. Stage inter-branch transfer to avoid new purchase.`,
      atRiskPaise: savedPurchasePaise,
      recoverablePaise: savedPurchasePaise,
      dedupeKey: `REDIST:${pid}:${donor.warehouseId}:${needy.warehouseId}`,
      payload: {
        productId: pid,
        lotId: donorLot._id,
        lotNumber: donorLot.lotNumber,
        fromWarehouse: donor.warehouseId,
        toWarehouse: needy.warehouseId,
        quantity: transferQty,
      },
    });
  }

  return candidates;
}

/**
 * Pure Analyzer 3: Supplier invoice overcharge detection (> overchargePct above trailing median cost).
 */
function detectSupplierOvercharges({ recentBills = [], medianCostByProduct = new Map(), overchargePct = 5 }) {
  const candidates = [];
  for (const bill of recentBills) {
    if (bill.status === 'CANCELLED') continue;
    for (const line of bill.items || []) {
      const pid = String(line.productId || '');
      const baselinePaise = medianCostByProduct.get(pid);
      if (!baselinePaise || baselinePaise <= 0) continue;

      const billedUnitPaise = Math.round((Number(line.unitPrice) || 0) * 100);
      if (billedUnitPaise <= baselinePaise) continue;

      const pctOver = ((billedUnitPaise - baselinePaise) / baselinePaise) * 100;
      if (pctOver <= overchargePct) continue;

      const excessPaise = (billedUnitPaise - baselinePaise) * Math.max(1, Number(line.quantity) || 1);
      candidates.push({
        actionType: 'SUPPLIER_OVERCHARGE',
        severity: pctOver >= 15 ? 'CRITICAL' : 'HIGH',
        title: `Supplier overcharge (+${pctOver.toFixed(1)}%) on ${bill.vendorInvoiceNumber || bill.billNumber}`,
        summary: `Billed ₹${(billedUnitPaise / 100).toFixed(2)} vs historical ₹${(baselinePaise / 100).toFixed(2)}/unit. Review before settling AP.`,
        atRiskPaise: excessPaise,
        recoverablePaise: excessPaise,
        dedupeKey: `OVERCHARGE:${bill._id}:${pid}`,
        payload: {
          vendorBillId: bill._id,
          billNumber: bill.billNumber,
          productId: pid,
          billedUnitPaise,
          baselinePaise,
        },
      });
    }
  }
  return candidates;
}

/**
 * Pure Analyzer 4: Fraud & revenue leakage detection (unauthorized discounts, repeat cash refunds, CashShift shortages).
 */
function detectFraudAndLeakage({
  invoices = [],
  creditNotes = [],
  shifts = [],
  itemMap = new Map(),
  excessDiscountPct = 5,
}) {
  const candidates = [];

  for (const inv of invoices) {
    if (inv.status === 'CANCELLED') continue;
    for (const line of inv.items || []) {
      const item = itemMap.get(String(line.productId || ''));
      const allowedDisc = Number(item?.verticalData?.defaultDiscountPercent || 0) + excessDiscountPct;
      const actualDisc = Number(line.discountPercent || 0);
      if (actualDisc > allowedDisc && actualDisc > 0) {
        const lineTotalPaise = line.lineTotalPaise || Math.round((line.lineTotal || 0) * 100);
        const leakagePaise = Math.max(100, Math.round((lineTotalPaise * (actualDisc - allowedDisc)) / 100));
        candidates.push({
          actionType: 'UNAUTHORIZED_DISCOUNT',
          severity: actualDisc >= allowedDisc + 10 ? 'CRITICAL' : 'MEDIUM',
          title: `Unauthorized discount (${actualDisc}%) on ${inv.invoiceNumber}`,
          summary: `Item "${line.name}" discounted ${actualDisc}% (policy max ${allowedDisc}%).`,
          atRiskPaise: leakagePaise,
          recoverablePaise: leakagePaise,
          dedupeKey: `DISC:${inv._id}:${line._id || line.name}`,
          payload: { invoiceId: inv._id, invoiceNumber: inv.invoiceNumber, actualDisc, allowedDisc },
        });
      }
    }
  }

  for (const shift of shifts) {
    if (shift.status !== 'CLOSED' || shift.varianceApprovedBy) continue;
    const variance = Number(shift.variancePaise || 0);
    if (variance <= -5000) {
      const shortagePaise = Math.abs(variance);
      candidates.push({
        actionType: 'CASH_SHIFT_VARIANCE',
        severity: shortagePaise >= 50000 ? 'CRITICAL' : 'HIGH',
        title: `Cash drawer shortage ₹${(shortagePaise / 100).toFixed(2)} on ${shift.shiftNumber}`,
        summary: `Closed shift at counter ${shift.counterCode} is short by ₹${(shortagePaise / 100).toFixed(2)} without admin sign-off.`,
        atRiskPaise: shortagePaise,
        recoverablePaise: shortagePaise,
        dedupeKey: `SHIFT_VAR:${shift._id}`,
        payload: { shiftId: shift._id, shiftNumber: shift.shiftNumber, counterCode: shift.counterCode, shortagePaise },
      });
    }
  }

  // Flag high-frequency cash refunds (>3 cash credit notes in recent window)
  const cashRefunds = creditNotes.filter((cn) => cn.refundMethod === 'CASH' && cn.status !== 'VOID');
  if (cashRefunds.length >= 3) {
    const totalCashRefundPaise = cashRefunds.reduce((s, c) => s + (c.totalsPaise?.grandTotalPaise || 0), 0);
    candidates.push({
      actionType: 'FRAUD_REFUND_ANOMALY',
      severity: 'HIGH',
      title: `Unusual cash refund cluster (${cashRefunds.length} refunds)`,
      summary: `${cashRefunds.length} cash refunds totaling ₹${(totalCashRefundPaise / 100).toFixed(2)} detected in recent window. Verify customer receipts.`,
      atRiskPaise: totalCashRefundPaise,
      recoverablePaise: Math.round(totalCashRefundPaise * 0.5),
      dedupeKey: `REFUND_CLUSTER:${new Date().toISOString().slice(0, 10)}`,
      payload: { creditNoteIds: cashRefunds.map((c) => c._id), count: cashRefunds.length },
    });
  }

  return candidates;
}

/**
 * Scan tenant records, persist deduplicated LossPreventionAction recommendations, and return summary.
 */
function actionMatchesWarehouses(action, warehouseSet) {
  if (!warehouseSet) return true;
  const p = action?.payload || {};
  const candidates = [p.warehouseId, p.fromWarehouse, p.toWarehouse].filter(Boolean).map(String);
  return candidates.length === 0 || candidates.some((id) => warehouseSet.has(id));
}

async function assertActionWarehouseAccess(action, tenantId, allowedWarehouseIds) {
  if (!Array.isArray(allowedWarehouseIds)) return;
  const allowed = new Set(allowedWarehouseIds.map(String));
  const p = action?.payload || {};
  const candidates = [p.warehouseId, p.fromWarehouse].filter(Boolean).map(String);
  if (!candidates.length && p.lotId) {
    const lot = await InventoryLot.findOne({ _id: p.lotId, tenantId }).select('warehouseId').lean();
    if (lot?.warehouseId) candidates.push(String(lot.warehouseId));
  }
  if (candidates.length && !candidates.some((id) => allowed.has(id))) {
    const err = new Error('Branch access denied for this loss prevention action');
    err.statusCode = 403;
    err.code = 'BRANCH_ACCESS_DENIED';
    throw err;
  }
}

async function runLossPreventionScan({ tenantId, warehouseIds = null, now = new Date() }) {
  const thirtyDaysAgo = new Date(now.getTime() - 30 * 86400000);
  const ninetyDaysAgo = new Date(now.getTime() - 90 * 86400000);
  const whFilter = Array.isArray(warehouseIds) ? { warehouseId: { $in: warehouseIds } } : {};

  const [tenant, lots, items, outLedgers, recentBills, allBills, recentInvoices, recentCreditNotes, recentShifts] =
    await Promise.all([
      Tenant.findById(tenantId).lean(),
      InventoryLot.find({ tenantId, ...whFilter, remainingQty: { $gt: 0 }, status: 'ACTIVE' }).lean(),
      Item.find({ tenantId, isActive: { $ne: false } }).lean(),
      StockLedger.find({ tenantId, ...whFilter, type: 'OUT', createdAt: { $gte: thirtyDaysAgo }, isDeleted: false }).lean(),
      VendorBill.find({ tenantId, createdAt: { $gte: thirtyDaysAgo } }).lean(),
      VendorBill.find({ tenantId, createdAt: { $gte: ninetyDaysAgo } }).lean(),
      Invoice.find({ tenantId, ...whFilter, createdAt: { $gte: thirtyDaysAgo } }).lean(),
      CreditNote.find({ tenantId, createdAt: { $gte: thirtyDaysAgo } }).lean(),
      CashShift.find({ tenantId, ...whFilter, closedAt: { $gte: thirtyDaysAgo } }).lean(),
    ]);

  const cfg = tenant?.settings?.intelligenceThresholds || {};
  const itemMap = new Map(items.map((i) => [String(i._id), i]));

  // Build velocity map (daily units per product + warehouse)
  const velocityMap = new Map();
  const warehouseSet = new Set();
  for (const lot of lots) {
    if (lot.warehouseId) warehouseSet.add(String(lot.warehouseId));
  }
  for (const led of outLedgers) {
    if (!led.warehouseId) continue;
    const key = `${String(led.productId)}:${String(led.warehouseId)}`;
    velocityMap.set(key, (velocityMap.get(key) || 0) + (Number(led.quantity) || 0) / 30);
    warehouseSet.add(String(led.warehouseId));
  }

  // Build historical median purchase cost per product
  const priceSamples = new Map();
  for (const b of allBills) {
    for (const l of b.items || []) {
      if (!l.productId || !l.unitPrice) continue;
      const pid = String(l.productId);
      const list = priceSamples.get(pid) || [];
      list.push(Math.round(Number(l.unitPrice) * 100));
      priceSamples.set(pid, list);
    }
  }
  const medianCostByProduct = new Map();
  for (const [pid, arr] of priceSamples.entries()) {
    arr.sort((a, b) => a - b);
    medianCostByProduct.set(pid, arr[Math.floor(arr.length / 2)]);
  }

  const allCandidates = [
    ...detectExpiryRtvOpportunities({
      lots,
      now,
      expiryWindowDays: cfg.expiryReturnWindowDays ?? 60,
    }),
    ...detectBranchRedistributionOpportunities({
      lots,
      velocityMap,
      warehouseIds: [...warehouseSet],
    }),
    ...detectSupplierOvercharges({
      recentBills,
      medianCostByProduct,
      overchargePct: cfg.supplierOverchargePct ?? 5,
    }),
    ...detectFraudAndLeakage({
      invoices: recentInvoices,
      creditNotes: recentCreditNotes,
      shifts: recentShifts,
      itemMap,
      excessDiscountPct: cfg.excessDiscountPct ?? 5,
    }),
  ];

  let actionsCreated = 0;
  for (const cand of allCandidates) {
    const existing = await LossPreventionAction.findOne({
      tenantId,
      dedupeKey: cand.dedupeKey,
      status: 'OPEN',
    });
    if (!existing) {
      await LossPreventionAction.create({ ...cand, tenantId, status: 'OPEN' });
      actionsCreated += 1;
    }
  }

  const report = await getDailyHealthReport({ tenantId, warehouseIds, now });
  return { actionsCreated, ...report };
}

/**
 * 1-click Approve & Execute staged LossPreventionAction using deterministic ACID engines.
 */
async function approveAndExecuteAction({ tenantId, actionId, userId, userRole, allowedWarehouseIds = null, session = null }) {
  const action = await LossPreventionAction.findOne({ _id: actionId, tenantId }).session(session);
  if (!action) {
    const err = new Error('Loss prevention action not found');
    err.statusCode = 404;
    throw err;
  }
  if (action.status !== 'OPEN') {
    const err = new Error(`Action is already ${action.status}`);
    err.statusCode = 409;
    throw err;
  }
  await assertActionWarehouseAccess(action, tenantId, allowedWarehouseIds);

  const p = action.payload || {};
  let executedEntityType = 'AuditLog';
  let executedEntityId = null;
  let rtvCompleted = false;

  if (action.actionType === 'EXPIRY_RTV') {
    if (!p.supplierId) {
      const lot = await InventoryLot.findOne({ _id: p.lotId, tenantId }).lean();
      p.supplierId = lot?.supplierId;
    }
    if (p.supplierId) {
      const rtvResult = await executeSupplierRtv({
        session,
        assignedWarehouseIds: Array.isArray(allowedWarehouseIds) ? allowedWarehouseIds : [],
        tenantId,
        userId,
        userRole,
        payload: {
          supplierId: p.supplierId,
          lotId: p.lotId,
          qty: p.qty,
          sourceBucket: p.bucket || 'SELLABLE',
          reason: `Loss Prevention Auto-Staged Expiry RTV (${p.lotNumber})`,
        },
      });
      executedEntityType = 'RMA';
      executedEntityId = rtvResult.rtv?._id || null;
      rtvCompleted = rtvResult.rtv?.status === 'COMPLETED';
    }
  } else if (action.actionType === 'BRANCH_REDISTRIBUTION') {
    let transferNumber;
    try {
      transferNumber = await Counter.getNextSequence(tenantId, 'TRANSFER', 'TRF', 6, session);
    } catch {
      transferNumber = `TRF-${Date.now().toString().slice(-6)}`;
    }
    const [transfer] = await StockTransfer.create([{
      transferNumber,
      fromWarehouse: p.fromWarehouse,
      toWarehouse: p.toWarehouse,
      status: 'DRAFT',
      items: [{
        product: p.productId,
        lotId: p.lotId,
        lotNumber: p.lotNumber || '',
        quantity: p.quantity,
      }],
      requestedBy: userId,
      notes: 'Staged by AcuStock Loss Prevention Redistribution Engine',
      tenantId,
    }], { session });
    executedEntityType = 'StockTransfer';
    executedEntityId = transfer._id;
  } else {
    const [audit] = await AuditLog.create([{
      action: `LOSS_PREVENTION_${action.actionType}`,
      performedBy: userId,
      tenantId,
      details: { actionId: action._id, title: action.title, payload: p },
    }], { session });
    executedEntityId = audit._id;
  }

  action.status = 'APPROVED_EXECUTED';
  action.realizedSavingsPaise = action.recoverablePaise;
  action.executedEntityType = executedEntityType;
  action.executedEntityId = executedEntityId;
  action.approvedBy = userId;
  action.approvedAt = new Date();

  if (['StockTransfer', 'RMA'].includes(executedEntityType) && executedEntityId && !rtvCompleted) {
    action.savingsVerificationStatus = 'STAGED';
    action.stagedSavingsPaise = action.recoverablePaise;
    action.verifiedSavingsPaise = 0;
  } else {
    action.savingsVerificationStatus = 'VERIFIED_REALIZED';
    action.stagedSavingsPaise = 0;
    action.verifiedSavingsPaise = action.recoverablePaise;
    action.verifiedAt = new Date();
  }

  await action.save({ session });

  return action;
}

/**
 * Promote STAGED savings to VERIFIED_REALIZED once the underlying StockTransfer or RMA settles.
 */
async function verifyLinkedActionSavings({
  tenantId,
  executedEntityType,
  executedEntityId,
  verifiedRatio = 1,
  session = null,
}) {
  if (!tenantId || !executedEntityType || !executedEntityId) return null;

  const q = LossPreventionAction.findOne({
    tenantId,
    executedEntityType,
    executedEntityId,
    status: 'APPROVED_EXECUTED',
    savingsVerificationStatus: 'STAGED',
  });
  if (session && typeof session.inTransaction === 'function') {
    q.session(session);
  }
  const action = await q;
  if (!action) return null;

  const ratio = Math.min(1, Math.max(0, Number(verifiedRatio) || 0));
  const basePaise = action.stagedSavingsPaise || action.recoverablePaise || 0;
  const verifiedPaise = Math.max(0, Math.round(basePaise * ratio));

  action.savingsVerificationStatus = 'VERIFIED_REALIZED';
  action.verifiedSavingsPaise = verifiedPaise;
  action.realizedSavingsPaise = verifiedPaise;
  action.verifiedAt = new Date();

  await action.save(session && typeof session.inTransaction === 'function' ? { session } : {});
  return action;
}

async function dismissAction({ tenantId, actionId, userId, allowedWarehouseIds = null, reason = 'Reviewed by owner' }) {
  const action = await LossPreventionAction.findOne({ _id: actionId, tenantId });
  if (!action) {
    const err = new Error('Loss prevention action not found');
    err.statusCode = 404;
    throw err;
  }
  await assertActionWarehouseAccess(action, tenantId, allowedWarehouseIds);
  action.status = 'DISMISSED';
  action.dismissedBy = userId;
  action.dismissedReason = String(reason).trim();
  await action.save();
  return action;
}

/**
 * Morning Business Health Report summarizing ₹ at risk, ₹ recoverable, dead stock capital, and realized savings.
 */
async function getDailyHealthReport({ tenantId, warehouseIds = null, now = new Date() }) {
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
  const deadCutoff = new Date(now.getTime() - 45 * 86400000);
  const whFilter = Array.isArray(warehouseIds) ? { warehouseId: { $in: warehouseIds } } : {};
  const warehouseSet = Array.isArray(warehouseIds) ? new Set(warehouseIds.map(String)) : null;

  const [rawOpenActions, rawExecutedThisMonth, activeLots, recentOutLedgers] = await Promise.all([
    LossPreventionAction.find({ tenantId, status: 'OPEN' })
      .sort({ recoverablePaise: -1, createdAt: -1 })
      .limit(50)
      .lean(),
    LossPreventionAction.find({
      tenantId,
      status: 'APPROVED_EXECUTED',
      approvedAt: { $gte: monthStart },
    }).lean(),
    InventoryLot.find({ tenantId, ...whFilter, remainingQty: { $gt: 0 }, status: 'ACTIVE' }).lean(),
    StockLedger.find({ tenantId, ...whFilter, type: 'OUT', createdAt: { $gte: deadCutoff }, isDeleted: false })
      .select('productId')
      .lean(),
  ]);
  const openActions = rawOpenActions.filter((a) => actionMatchesWarehouses(a, warehouseSet));
  const executedThisMonth = rawExecutedThisMonth.filter((a) => actionMatchesWarehouses(a, warehouseSet));

  const movingProducts = new Set(recentOutLedgers.map((l) => String(l.productId)));
  let capitalBlockedDeadStockPaise = 0;
  for (const lot of activeLots) {
    if (!movingProducts.has(String(lot.productId))) {
      const unitsPerPack = Math.max(1, lot.unitsPerPack || 1);
      capitalBlockedDeadStockPaise += Math.round((lot.costPaise || 0) / unitsPerPack) * lot.remainingQty;
    }
  }

  const potentialLossPaise = openActions.reduce((s, a) => s + (a.atRiskPaise || 0), 0);
  const recoverablePaise = openActions.reduce((s, a) => s + (a.recoverablePaise || 0), 0);
  const stagedSavingsThisMonthPaise = executedThisMonth
    .filter((a) => a.savingsVerificationStatus === 'STAGED')
    .reduce((s, a) => s + (a.stagedSavingsPaise || a.recoverablePaise || 0), 0);
  const verifiedSavingsThisMonthPaise = executedThisMonth
    .filter((a) => a.savingsVerificationStatus === 'VERIFIED_REALIZED' || !a.savingsVerificationStatus)
    .reduce((s, a) => s + (a.verifiedSavingsPaise || a.realizedSavingsPaise || 0), 0);
  const realizedSavingsThisMonthPaise = verifiedSavingsThisMonthPaise + stagedSavingsThisMonthPaise;

  return {
    generatedAt: now,
    potentialLossPaise,
    recoverablePaise,
    capitalBlockedDeadStockPaise,
    stagedSavingsThisMonthPaise,
    verifiedSavingsThisMonthPaise,
    realizedSavingsThisMonthPaise,
    actionsRequiringReview: openActions.length,
    openActions,
    executedThisMonthCount: executedThisMonth.length,
  };
}

async function runDailyIntelligenceDigestForAllTenants({ now = new Date() } = {}) {
  const tenants = await Tenant.find({
    status: { $in: ['active', 'ACTIVE', 'TRIAL'] },
    businessProfile: { $in: ['PHARMACY_RETAIL', 'PHARMA_WHOLESALE', 'GENERAL_INVENTORY'] },
  }).select('_id ownerId name').lean();

  let scanned = 0;
  for (const tenant of tenants) {
    try {
      const report = await runLossPreventionScan({ tenantId: tenant._id, now });
      scanned += 1;
      if (tenant.ownerId && (report.actionsRequiringReview > 0 || report.potentialLossPaise > 0)) {
        const atRiskRs = Math.round((report.potentialLossPaise || 0) / 100).toLocaleString('en-IN');
        const recRs = Math.round((report.recoverablePaise || 0) / 100).toLocaleString('en-IN');
        await Notification.create({
          userId: tenant.ownerId,
          tenantId: tenant._id,
          type: 'INTELLIGENCE_MORNING_DIGEST',
          title: `Morning Health Digest: ₹${atRiskRs} at risk`,
          message: `${report.actionsRequiringReview} action(s) ready for review · ₹${recRs} recoverable.`,
          priority: report.actionsRequiringReview > 0 ? 'HIGH' : 'MEDIUM',
        }).catch(() => {});
      }
    } catch {
      // Isolate per-tenant failure so other tenants continue scanning
    }
  }
  return { tenantsScanned: scanned };
}

module.exports = {
  detectExpiryRtvOpportunities,
  detectBranchRedistributionOpportunities,
  detectSupplierOvercharges,
  detectFraudAndLeakage,
  runLossPreventionScan,
  runDailyIntelligenceDigestForAllTenants,
  approveAndExecuteAction,
  verifyLinkedActionSavings,
  dismissAction,
  getDailyHealthReport,
};
