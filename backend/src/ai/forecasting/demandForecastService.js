'use strict';

const Item = require('../../models/Item');
const InventoryLot = require('../../models/InventoryLot');
const StockLedger = require('../../models/StockLedger');
const PurchaseOrder = require('../../models/PurchaseOrder');
const VendorBill = require('../../models/VendorBill');
const Company = require('../../models/Company');
const Counter = require('../../models/Counter');

/**
 * Pure demand forecasting + supplier price comparator + budget-constrained purchasing engine.
 */
function computeDemandAndPurchasingPlan({
  items = [],
  lots = [],
  outLedgers = [],
  openPos = [],
  vendorBills = [],
  suppliers = [],
  budgetPaise = 0,
  targetCoverDays = 30,
  now = new Date(),
}) {
  const safeCoverDays = Math.max(7, Math.min(180, Number(targetCoverDays) || 30));
  const sevenDaysAgo = now.getTime() - 7 * 86400000;
  const thirtyDaysAgo = now.getTime() - 30 * 86400000;

  // 1. Sellable stock per product (from active non-expired lots, fallback to Item.currentStock)
  const stockByProduct = new Map();
  for (const lot of lots) {
    if (lot.status !== 'ACTIVE' || (lot.expiryDate && new Date(lot.expiryDate) <= now)) continue;
    const pid = String(lot.productId?._id || lot.productId);
    stockByProduct.set(pid, (stockByProduct.get(pid) || 0) + (Number(lot.remainingQty) || 0));
  }

  // 2. Incoming PO units
  const incomingByProduct = new Map();
  for (const po of openPos) {
    if (!['draft', 'approved', 'sent', 'partially_received'].includes(po.status)) continue;
    for (const line of po.items || []) {
      const pid = String(line.product?._id || line.product);
      const pending = Math.max(0, (Number(line.quantity) || 0) - (Number(line.receivedQuantity) || 0));
      incomingByProduct.set(pid, (incomingByProduct.get(pid) || 0) + pending);
    }
  }

  // 3. Weighted daily velocity (7d=50%, 30d=35%, 90d=15%)
  const salesBuckets = new Map();
  for (const led of outLedgers) {
    if (led.type !== 'OUT' || led.isDeleted) continue;
    const pid = String(led.productId?._id || led.productId);
    const qty = Number(led.quantity) || 0;
    if (qty <= 0) continue;
    const ts = new Date(led.createdAt || now).getTime();
    const rec = salesBuckets.get(pid) || { d7: 0, d30: 0, d90: 0 };
    rec.d90 += qty;
    if (ts >= thirtyDaysAgo) rec.d30 += qty;
    if (ts >= sevenDaysAgo) rec.d7 += qty;
    salesBuckets.set(pid, rec);
  }

  // 4. Supplier price comparison from VendorBills
  const supplierMap = new Map(suppliers.map((s) => [String(s._id), s]));
  const supplierQuotesByProduct = new Map(); // pid -> Map<supplierId, { unitCostPaise, billsCount }>
  for (const bill of vendorBills) {
    if (bill.status === 'CANCELLED' || !bill.supplierId) continue;
    const sid = String(bill.supplierId);
    for (const line of bill.items || []) {
      if (!line.productId) continue;
      const pid = String(line.productId);
      const unitCostPaise = Math.round((Number(line.unitPrice) || 0) * 100);
      if (unitCostPaise <= 0) continue;
      const bySup = supplierQuotesByProduct.get(pid) || new Map();
      const prev = bySup.get(sid);
      if (!prev || unitCostPaise < prev.unitCostPaise) {
        bySup.set(sid, {
          supplierId: sid,
          supplierName: supplierMap.get(sid)?.name || 'Supplier',
          unitCostPaise,
        });
      }
      supplierQuotesByProduct.set(pid, bySup);
    }
  }

  const recommendations = [];

  for (const item of items) {
    const pid = String(item._id);
    const sb = salesBuckets.get(pid) || { d7: 0, d30: 0, d90: 0 };
    const weightedDailyVelocity =
      sb.d7 === 0 && sb.d30 === 0 && sb.d90 === 0
        ? 0
        : (sb.d7 / 7) * 0.5 + (sb.d30 / 30) * 0.35 + (sb.d90 / 90) * 0.15;

    const currentStock = stockByProduct.has(pid)
      ? stockByProduct.get(pid)
      : Math.max(0, Number(item.currentStock) || 0);
    const incomingUnits = incomingByProduct.get(pid) || 0;
    const effectiveStock = currentStock + incomingUnits;
    const leadTimeDays = Math.max(1, Number(item.leadTimeDays) || 5);

    // If zero velocity, only trigger if below static lowStockThreshold
    const daysOfCover =
      weightedDailyVelocity > 0
        ? Math.round((effectiveStock / weightedDailyVelocity) * 10) / 10
        : effectiveStock <= (item.lowStockThreshold ?? 10)
        ? 0
        : 999;

    if (daysOfCover > leadTimeDays + 7 && effectiveStock > (item.lowStockThreshold ?? 10)) {
      continue;
    }

    const desiredUnits =
      weightedDailyVelocity > 0
        ? Math.ceil(weightedDailyVelocity * (safeCoverDays + leadTimeDays))
        : Math.max(Number(item.reorderQuantity) || 20, (item.lowStockThreshold ?? 10) * 2);
    const recommendedQty = Math.max(0, desiredUnits - effectiveStock);
    if (recommendedQty <= 0) continue;

    // Resolve best supplier quote vs preferred supplier
    const quotesMap = supplierQuotesByProduct.get(pid);
    const quotes = quotesMap ? [...quotesMap.values()].sort((a, b) => a.unitCostPaise - b.unitCostPaise) : [];
    const fallbackCostPaise = item.purchaseCostPaise != null
      ? item.purchaseCostPaise
      : Math.round((Number(item.purchasePrice) || 0) * 100);
    const bestQuote = quotes[0] || {
      supplierId: item.preferredSupplierId ? String(item.preferredSupplierId) : null,
      supplierName: item.preferredSupplierId
        ? supplierMap.get(String(item.preferredSupplierId))?.name || 'Preferred Supplier'
        : 'Unassigned Supplier',
      unitCostPaise: fallbackCostPaise,
    };

    const sellingPaise = item.sellingPricePaise != null
      ? item.sellingPricePaise
      : Math.round((Number(item.salesPrice) || Number(item.mrp) || 0) * 100);
    const unitMarginPaise = Math.max(100, sellingPaise - bestQuote.unitCostPaise);
    const marginPerDayAtRiskPaise = Math.round(Math.max(1, weightedDailyVelocity) * unitMarginPaise);
    const estimatedOrderCostPaise = bestQuote.unitCostPaise * recommendedQty;
    const urgencyScore = Math.round(marginPerDayAtRiskPaise / Math.max(0.5, daysOfCover + 0.5));

    recommendations.push({
      productId: item._id,
      name: item.name,
      sku: item.sku || '',
      uom: item.uom || 'PCS',
      currentStock,
      incomingUnits,
      weightedDailyVelocity: Math.round(weightedDailyVelocity * 100) / 100,
      daysOfCover,
      recommendedQty,
      bestSupplierId: bestQuote.supplierId,
      bestSupplierName: bestQuote.supplierName,
      bestUnitCostPaise: bestQuote.unitCostPaise,
      supplierAlternatives: quotes.slice(0, 3),
      estimatedOrderCostPaise,
      urgencyScore,
      withinBudget: true,
    });
  }

  // Sort by highest profit-protection urgency first
  recommendations.sort((a, b) => b.urgencyScore - a.urgencyScore);

  const safeBudgetPaise = Math.max(0, Math.trunc(Number(budgetPaise) || 0));
  let allocatedSpendPaise = 0;
  let totalUnconstrainedCostPaise = 0;

  for (const rec of recommendations) {
    totalUnconstrainedCostPaise += rec.estimatedOrderCostPaise;
    if (safeBudgetPaise > 0) {
      if (allocatedSpendPaise + rec.estimatedOrderCostPaise <= safeBudgetPaise) {
        rec.withinBudget = true;
        allocatedSpendPaise += rec.estimatedOrderCostPaise;
      } else {
        rec.withinBudget = false;
      }
    } else {
      allocatedSpendPaise += rec.estimatedOrderCostPaise;
    }
  }

  return {
    targetCoverDays: safeCoverDays,
    budgetPaise: safeBudgetPaise,
    allocatedSpendPaise,
    totalUnconstrainedCostPaise,
    recommendations,
  };
}

async function getSmartPurchasingPlan({ tenantId, warehouseIds = null, budgetPaise = 0, targetCoverDays = 30 }) {
  const now = new Date();
  const ninetyDaysAgo = new Date(now.getTime() - 90 * 86400000);
  const whFilter = Array.isArray(warehouseIds) ? { warehouseId: { $in: warehouseIds } } : {};

  const [items, lots, outLedgers, openPos, vendorBills, suppliers] = await Promise.all([
    Item.find({ tenantId, isActive: { $ne: false } }).lean(),
    InventoryLot.find({ tenantId, ...whFilter, status: 'ACTIVE', remainingQty: { $gt: 0 } }).lean(),
    StockLedger.find({ tenantId, ...whFilter, type: 'OUT', createdAt: { $gte: ninetyDaysAgo }, isDeleted: false }).lean(),
    PurchaseOrder.find({ tenantId, status: { $in: ['draft', 'approved', 'sent', 'partially_received'] } }).lean(),
    VendorBill.find({ tenantId, createdAt: { $gte: ninetyDaysAgo } }).lean(),
    Company.find({ tenantId, type: { $in: ['SUPPLIER', 'BOTH', 'MANUFACTURER'] }, isActive: { $ne: false } }).lean(),
  ]);

  return computeDemandAndPurchasingPlan({
    items,
    lots,
    outLedgers,
    openPos,
    vendorBills,
    suppliers,
    budgetPaise,
    targetCoverDays,
    now,
  });
}

async function createDraftPurchaseOrdersFromPlan({ tenantId, userId, lines = [], session = null }) {
  const bySupplier = new Map();
  for (const line of lines) {
    if (!line.supplierId || !line.productId || !(Number(line.quantity) > 0)) continue;
    const sid = String(line.supplierId);
    const list = bySupplier.get(sid) || [];
    list.push(line);
    bySupplier.set(sid, list);
  }

  const createdPos = [];
  for (const [supplierId, groupLines] of bySupplier.entries()) {
    let poNumber;
    try {
      poNumber = await Counter.getNextSequence(tenantId, 'PO', 'PO', 6, session);
    } catch {
      poNumber = `PO-${Date.now().toString().slice(-6)}`;
    }

    const [po] = await PurchaseOrder.create([{
      poNumber,
      supplier: supplierId,
      status: 'draft',
      items: groupLines.map((l) => ({
        product: l.productId,
        quantity: Math.trunc(Number(l.quantity)),
        unitPrice: (Number(l.unitCostPaise) || 0) / 100,
      })),
      notes: 'Generated by AcuStock Intelligent Purchasing Engine',
      createdBy: userId,
      tenantId,
    }], { session });
    createdPos.push(po);
  }

  return createdPos;
}

module.exports = {
  computeDemandAndPurchasingPlan,
  getSmartPurchasingPlan,
  createDraftPurchaseOrdersFromPlan,
};
