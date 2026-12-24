'use strict';

const crypto = require('crypto');
const mongoose = require('mongoose');
const Company = require('../models/Company');
const Item = require('../models/Item');
const InventoryLot = require('../models/InventoryLot');
const TradePriceRule = require('../models/TradePriceRule');
const SalesOrder = require('../models/SalesOrder');
const StockReservation = require('../models/StockReservation');
const StockLedger = require('../models/StockLedger');
const Invoice = require('../models/Invoice');
const Counter = require('../models/Counter');
const { resolveEffectiveTaxProfile } = require('./pricingService');
const {
  normalizePackConfig,
  getSellablePackState,
  reserveLotStock,
  releaseReservedLotStock,
  fulfillReservedLotStock,
} = require('./lotBucketService');

/**
 * Resolve effective wholesale rate per pack (in integer paise, ex-GST) using precedence:
 * 1. Active buyer-specific TradePriceRule with highest qualifying minPacks
 * 2. Active tier TradePriceRule matching buyer.priceTier with highest qualifying minPacks
 * 3. Default item sellingPricePaise / MRP fallback
 */
function selectTradePriceRule({
  rules = [],
  buyerId,
  priceTier = 'STANDARD',
  productId,
  packsCount = 1,
  mrpPaise = 0,
  defaultWholesalePaise = 0,
  asOfDate = new Date(),
}) {
  const now = new Date(asOfDate);
  const eligible = (rules || []).filter((r) => {
    if (r.isActive === false) return false;
    if (String(r.productId) !== String(productId)) return false;
    if ((Number(r.minPacks) || 1) > packsCount) return false;
    if (r.effectiveFrom && new Date(r.effectiveFrom) > now) return false;
    if (r.effectiveTo && new Date(r.effectiveTo) < now) return false;
    if (r.scope === 'BUYER') return buyerId && String(r.buyerId) === String(buyerId);
    if (r.scope === 'TIER') return r.priceTier === priceTier;
    return false;
  });

  // Sort: BUYER before TIER, then highest minPacks, then most recent effectiveFrom
  eligible.sort((a, b) => {
    const scopeScore = (x) => (x.scope === 'BUYER' ? 2 : 1);
    if (scopeScore(b) !== scopeScore(a)) return scopeScore(b) - scopeScore(a);
    if ((b.minPacks || 1) !== (a.minPacks || 1)) return (b.minPacks || 1) - (a.minPacks || 1);
    return new Date(b.effectiveFrom || 0) - new Date(a.effectiveFrom || 0);
  });

  const best = eligible[0] || null;
  let packRateExGstPaise = Math.max(0, Math.round(Number(defaultWholesalePaise) || 0));
  let pricingRuleApplied = 'DEFAULT_WHOLESALE';
  let freePacks = 0;

  if (best) {
    if (best.rateExGstPaisePerPack != null) {
      packRateExGstPaise = Math.max(0, Math.round(Number(best.rateExGstPaisePerPack)));
    } else if (best.ptrPaise != null) {
      packRateExGstPaise = Math.max(0, Math.round(Number(best.ptrPaise)));
    } else if (best.discountOffMrpPercent != null) {
      packRateExGstPaise = Math.max(
        0,
        Math.round((mrpPaise * (100 - Number(best.discountOffMrpPercent))) / 100)
      );
    }
    if (best.schemeBuyPacks > 0 && best.schemeFreePacks > 0 && packsCount >= best.schemeBuyPacks) {
      freePacks = Math.floor(packsCount / best.schemeBuyPacks) * best.schemeFreePacks;
    }
    pricingRuleApplied = `${best.scope}:${best.name} (min ${best.minPacks || 1} packs${freePacks > 0 ? `, +${freePacks} free` : ''})`;
  }

  return {
    packRateExGstPaise,
    pricingRuleApplied,
    ruleId: best?._id || null,
    freePacks,
    ptrPaise: best?.ptrPaise ?? null,
    ptsPaise: best?.ptsPaise ?? null,
  };
}

/**
 * Pure trade order line calculator (ex-GST rate per pack/box -> GST split -> grand total in paise).
 * Free scheme packs are dispatched physically with zero taxable charge.
 */
function calculateTradeLinePaise({
  packRateExGstPaise,
  packsPerBox = 1,
  dispenseMode = 'PACK',
  quantity = 1,
  freePacks = 0,
  taxRatePercent = 12,
  isInterState = false,
}) {
  const safeQty = Math.max(1, Math.trunc(Number(quantity) || 1));
  const safeFreePacks = Math.max(0, Math.trunc(Number(freePacks) || 0));
  const safePacksPerBox = Math.max(1, Math.trunc(Number(packsPerBox) || 1));
  const packsEquivalent = dispenseMode === 'BOX' ? safeQty * safePacksPerBox : safeQty;
  const totalDispatchPacks = packsEquivalent + safeFreePacks;
  const unitRatePaise = dispenseMode === 'BOX' ? packRateExGstPaise * safePacksPerBox : packRateExGstPaise;

  const taxablePaise = packsEquivalent * packRateExGstPaise;
  const totalTaxPaise = Math.round((taxablePaise * Number(taxRatePercent || 0)) / 100);

  let cgstPaise = 0;
  let sgstPaise = 0;
  let igstPaise = 0;
  if (isInterState) {
    igstPaise = totalTaxPaise;
  } else {
    cgstPaise = Math.floor(totalTaxPaise / 2);
    sgstPaise = totalTaxPaise - cgstPaise;
  }

  return {
    packsEquivalent,
    freePacks: safeFreePacks,
    totalDispatchPacks,
    unitRatePaise,
    taxablePaise,
    cgstPaise,
    sgstPaise,
    igstPaise,
    totalTaxPaise,
    lineTotalPaise: taxablePaise + totalTaxPaise,
  };
}

/**
 * Enforce B2B buyer drug licence validity and credit limit / credit block gates.
 */
function validateWholesaleBuyerCompliance({
  buyer,
  orderTotalPaise = 0,
  paymentMode = 'CREDIT',
  asOfDate = new Date(),
}) {
  if (!buyer || buyer.isActive === false) {
    const err = new Error('Buyer account is inactive or missing');
    err.statusCode = 403;
    throw err;
  }

  const now = new Date(asOfDate);
  const cp = buyer.complianceProfile || {};

  if (!cp.licenseExempt) {
    if (!cp.drugLicenseNo || !String(cp.drugLicenseNo).trim()) {
      const err = new Error(`Buyer "${buyer.name}" lacks a valid Drug Licence number.`);
      err.statusCode = 403;
      err.code = 'BUYER_LICENSE_INVALID';
      throw err;
    }
    if (!cp.drugLicenseExpiry || new Date(cp.drugLicenseExpiry) <= now) {
      const err = new Error(`Buyer "${buyer.name}" Drug Licence (${cp.drugLicenseNo}) has expired or has no expiry date.`);
      err.statusCode = 403;
      err.code = 'BUYER_LICENSE_INVALID';
      throw err;
    }
  }

  if (String(paymentMode).toUpperCase() === 'CREDIT') {
    const hasOverride = buyer.creditOverrideUntil && new Date(buyer.creditOverrideUntil) > now;
    if (buyer.isCreditBlocked && !hasOverride) {
      const err = new Error(`Buyer "${buyer.name}" is credit-blocked: ${buyer.creditBlockReason || 'Clear overdue balance'}`);
      err.statusCode = 409;
      err.code = 'BUYER_CREDIT_BLOCKED';
      throw err;
    }

    const limitPaise = Math.round((Number(buyer.creditLimit) || 0) * 100);
    const outstandingPaise = Math.round((Number(buyer.outstandingBalance) || 0) * 100);
    if (limitPaise <= 0 && !hasOverride) {
      const err = new Error(`Buyer "${buyer.name}" has zero credit limit configured. Switch to ADVANCE/COD or increase credit limit.`);
      err.statusCode = 409;
      err.code = 'CREDIT_LIMIT_EXCEEDED';
      throw err;
    }
    if (outstandingPaise + orderTotalPaise > limitPaise && !hasOverride) {
      const err = new Error(
        `Credit limit exceeded for "${buyer.name}": outstanding ₹${(outstandingPaise / 100).toFixed(2)} + order ₹${(orderTotalPaise / 100).toFixed(2)} > limit ₹${(limitPaise / 100).toFixed(2)}`
      );
      err.statusCode = 409;
      err.code = 'CREDIT_LIMIT_EXCEEDED';
      throw err;
    }
  }

  return true;
}

/**
 * Create a Pharma Wholesale Trade Order draft with resolved buyer/tier/quantity pricing.
 */
async function createTradeOrderDraft({ tenantId, userId, payload, session = null }) {
  const {
    companyId,
    warehouseId = null,
    paymentMode = 'CREDIT',
    isInterState = false,
    expectedDeliveryDate = null,
    notes = '',
    lines = [],
  } = payload;

  if (!companyId || !Array.isArray(lines) || lines.length === 0) {
    const err = new Error('companyId and at least one trade order line are required');
    err.statusCode = 400;
    throw err;
  }

  const buyer = await Company.findOne({ _id: companyId, tenantId }).lean();
  if (!buyer) {
    const err = new Error('Buyer company not found');
    err.statusCode = 404;
    throw err;
  }

  const productIds = lines.map((l) => l.productId);
  const [items, rules] = await Promise.all([
    Item.find({ _id: { $in: productIds }, tenantId }).lean(),
    TradePriceRule.find({ tenantId, productId: { $in: productIds }, isActive: true }).lean(),
  ]);
  const itemMap = new Map(items.map((i) => [String(i._id), i]));

  const now = new Date();
  const orderItems = [];
  let totalTaxablePaise = 0;
  let totalCgstPaise = 0;
  let totalSgstPaise = 0;
  let totalIgstPaise = 0;
  let grandTotalPaise = 0;

  for (const reqLine of lines) {
    const item = itemMap.get(String(reqLine.productId));
    if (!item) {
      const err = new Error(`Product ${reqLine.productId} not found`);
      err.statusCode = 404;
      throw err;
    }

    const dispenseMode = reqLine.dispenseMode === 'BOX' ? 'BOX' : 'PACK';
    const qty = Math.max(1, Math.trunc(Number(reqLine.quantity) || 1));
    const unitsPerPack = Math.max(1, Math.trunc(Number(item.verticalData?.unitsPerPack) || 1));
    const packsPerBox = Math.max(1, Math.trunc(Number(item.verticalData?.packsPerBox) || 1));
    const packsCount = dispenseMode === 'BOX' ? qty * packsPerBox : qty;
    const baseUnitsOrdered = packsCount * unitsPerPack;

    const mrpPaise = item.mrpPaise != null ? item.mrpPaise : Math.round((item.mrp || item.salesPrice || 0) * 100);
    const defaultWholesalePaise = item.sellingPricePaise != null
      ? item.sellingPricePaise
      : Math.round(mrpPaise * 0.8); // default 20% trade margin off MRP when no rule

    const resolvedPrice = selectTradePriceRule({
      rules,
      buyerId: buyer._id,
      priceTier: buyer.priceTier || 'STANDARD',
      productId: item._id,
      packsCount,
      mrpPaise,
      defaultWholesalePaise,
      asOfDate: now,
    });

    const taxProfile = resolveEffectiveTaxProfile(item, now);
    const lineCalc = calculateTradeLinePaise({
      packRateExGstPaise: resolvedPrice.packRateExGstPaise,
      packsPerBox,
      dispenseMode,
      quantity: qty,
      taxRatePercent: taxProfile.taxRatePercent,
      isInterState,
    });

    totalTaxablePaise += lineCalc.taxablePaise;
    totalCgstPaise += lineCalc.cgstPaise;
    totalSgstPaise += lineCalc.sgstPaise;
    totalIgstPaise += lineCalc.igstPaise;
    grandTotalPaise += lineCalc.lineTotalPaise;

    orderItems.push({
      productId: item._id,
      quantity: qty,
      unitPrice: lineCalc.unitRatePaise / 100,
      dispenseMode,
      unitsPerPack,
      packsPerBox,
      baseUnitsOrdered,
      baseUnitsReserved: 0,
      mrpPaise,
      unitRatePaise: lineCalc.unitRatePaise,
      pricingRuleApplied: resolvedPrice.pricingRuleApplied,
      taxRatePercent: taxProfile.taxRatePercent,
      taxablePaise: lineCalc.taxablePaise,
      cgstPaise: lineCalc.cgstPaise,
      sgstPaise: lineCalc.sgstPaise,
      igstPaise: lineCalc.igstPaise,
      lineTotalPaise: lineCalc.lineTotalPaise,
      lotAllocations: [],
    });
  }

  validateWholesaleBuyerCompliance({
    buyer,
    orderTotalPaise: grandTotalPaise,
    paymentMode,
    asOfDate: now,
  });

  const totalTaxPaise = totalCgstPaise + totalSgstPaise + totalIgstPaise;
  const soNumber = `TO-${now.toISOString().slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;

  const [order] = await SalesOrder.create([{
    soNumber,
    orderChannel: 'PHARMA_TRADE',
    companyId: buyer._id,
    warehouseId: warehouseId || null,
    priceTierApplied: buyer.priceTier || 'STANDARD',
    paymentMode,
    isInterState,
    buyer: {
      name: buyer.name,
      email: buyer.email,
      phone: buyer.phone,
      address: `${buyer.address?.street || ''}, ${buyer.address?.city || ''}`.trim(),
    },
    items: orderItems,
    totalsPaise: {
      taxablePaise: totalTaxablePaise,
      cgstPaise: totalCgstPaise,
      sgstPaise: totalSgstPaise,
      igstPaise: totalIgstPaise,
      totalTaxPaise,
      grandTotalPaise,
    },
    expectedDeliveryDate: expectedDeliveryDate ? new Date(expectedDeliveryDate) : null,
    notes,
    status: 'draft',
    createdBy: userId,
    tenantId,
  }], { session });

  return order;
}

/**
 * Confirm Trade Order: validates licence + credit, allocates FEFO lots, and reserves exact sealed boxes/packs.
 */
async function confirmTradeOrder({ tenantId, location = {}, orderId, userId, session: externalSession = null }) {
  const runTx = async (session) => {
    const order = await SalesOrder.findOne({ _id: orderId, tenantId, ...location }).session(session);
    if (!order) {
      const err = new Error('Trade order not found');
      err.statusCode = 404;
      throw err;
    }
    if (order.status !== 'draft') {
      const err = new Error(`Trade order "${order.soNumber}" is already ${order.status}`);
      err.statusCode = 409;
      throw err;
    }

    const buyer = await Company.findOne({ _id: order.companyId, tenantId }).session(session);
    validateWholesaleBuyerCompliance({
      buyer,
      orderTotalPaise: order.totalsPaise?.grandTotalPaise || Math.round((order.totalValue || 0) * 100),
      paymentMode: order.paymentMode || 'CREDIT',
    });

    const now = new Date();
    for (const line of order.items) {
      const lotFilter = {
        tenantId,
        productId: line.productId,
        status: 'ACTIVE',
        expiryDate: { $gt: now },
        remainingQty: { $gt: 0 },
      };
      if (order.warehouseId) lotFilter.warehouseId = order.warehouseId;

      const candidateLots = await InventoryLot.find(lotFilter)
        .sort({ expiryDate: 1, createdAt: 1 })
        .session(session);

      let packsRemainingToReserve = line.quantity;
      const allocated = [];
      let totalReservedUnits = 0;

      for (const lot of candidateLots) {
        if (packsRemainingToReserve <= 0) break;
        const sellable = getSellablePackState(lot);
        const cfg = normalizePackConfig(lot);

        let packBreakdown = null;
        let unitsTake = 0;
        let containersTaken = 0;

        if (line.dispenseMode === 'BOX') {
          containersTaken = Math.min(sellable.sealedBoxes, packsRemainingToReserve);
          if (containersTaken > 0) {
            packBreakdown = { sealedBoxes: containersTaken, sealedPacks: 0, looseUnits: 0 };
            unitsTake = containersTaken * cfg.packsPerBox * cfg.unitsPerPack;
          }
        } else {
          containersTaken = Math.min(sellable.sealedPacks, packsRemainingToReserve);
          if (containersTaken > 0) {
            packBreakdown = { sealedBoxes: 0, sealedPacks: containersTaken, looseUnits: 0 };
            unitsTake = containersTaken * cfg.unitsPerPack;
          }
        }

        if (containersTaken <= 0) continue;

        const { movedBreakdown, baseUnits } = await reserveLotStock({
          tenantId,
          lotId: lot._id,
          packBreakdown,
          session,
        });

        const resCode = `TRSV-${Date.now()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
        const [reservation] = await StockReservation.create([{
          reservationCode: resCode,
          orderId: order._id,
          orderLineId: line._id,
          productId: line.productId,
          warehouseId: lot.warehouseId || order.warehouseId || null,
          lotId: lot._id,
          reservedQty: baseUnits,
          packBreakdown: movedBreakdown,
          status: 'ACTIVE',
          expiresAt: new Date(Date.now() + 72 * 3600000),
          createdBy: userId,
          tenantId,
        }], { session });

        allocated.push({
          lotId: lot._id,
          lotNumber: lot.lotNumber,
          expiryDate: lot.expiryDate,
          reservationId: reservation._id,
          packBreakdown: movedBreakdown,
          baseUnits,
          pickedBaseUnits: 0,
        });

        packsRemainingToReserve -= containersTaken;
        totalReservedUnits += baseUnits;
      }

      if (packsRemainingToReserve > 0) {
        const err = new Error(
          `Insufficient sealed ${line.dispenseMode} stock for line item ${line.productId} (short ${packsRemainingToReserve})`
        );
        err.statusCode = 409;
        throw err;
      }

      line.lotAllocations = allocated;
      line.baseUnitsReserved = totalReservedUnits;
      line.reservedQty = totalReservedUnits;
    }

    order.status = 'confirmed';
    order.confirmedBy = userId;
    order.confirmedAt = now;
    await order.save({ session });
    return order;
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
 * Record physical batch picking verification before dispatch.
 */
async function pickTradeOrderBatches({ tenantId, location = {}, orderId, picks = [], userId }) {
  const order = await SalesOrder.findOne({ _id: orderId, tenantId, ...location });
  if (!order) {
    const err = new Error('Trade order not found');
    err.statusCode = 404;
    throw err;
  }
  if (!['confirmed', 'picking'].includes(order.status)) {
    const err = new Error(`Order "${order.soNumber}" must be confirmed before batch picking`);
    err.statusCode = 409;
    throw err;
  }

  const now = new Date();
  if (Array.isArray(picks) && picks.length > 0) {
    for (const p of picks) {
      const line = order.items.id(p.orderLineId);
      if (!line) continue;
      const alloc = line.lotAllocations.find((a) => String(a.lotId) === String(p.lotId));
      if (!alloc) {
        const err = new Error(`Lot ${p.lotId} is not allocated to order line ${p.orderLineId}`);
        err.statusCode = 400;
        throw err;
      }
      if (alloc.expiryDate && new Date(alloc.expiryDate) <= now) {
        const err = new Error(`Cannot pick expired lot "${alloc.lotNumber}"`);
        err.statusCode = 400;
        throw err;
      }
      alloc.pickedBaseUnits = Math.min(alloc.baseUnits, Math.max(0, Math.trunc(Number(p.pickedBaseUnits) || alloc.baseUnits)));
      alloc.pickedAt = now;
      alloc.pickedBy = userId;
    }
  } else {
    // Auto-confirm full reserved allocations picked
    for (const line of order.items) {
      for (const alloc of line.lotAllocations) {
        alloc.pickedBaseUnits = alloc.baseUnits;
        alloc.pickedAt = now;
        alloc.pickedBy = userId;
      }
    }
  }

  order.status = 'picking';
  await order.save();
  return order;
}

/**
 * Dispatch Trade Order: fulfills reserved lots, writes StockLedger OUT, creates GST TRADE Invoice, and updates Buyer AR balance.
 */
async function dispatchTradeOrder({ tenantId, location = {}, orderId, dispatchMeta = {}, userId, userRole, session: externalSession = null }) {
  const runTx = async (session) => {
    const order = await SalesOrder.findOne({ _id: orderId, tenantId, ...location }).session(session);
    if (!order) {
      const err = new Error('Trade order not found');
      err.statusCode = 404;
      throw err;
    }
    if (!['confirmed', 'picking'].includes(order.status)) {
      const err = new Error(`Trade order "${order.soNumber}" cannot be dispatched in status ${order.status}`);
      err.statusCode = 409;
      throw err;
    }

    const buyer = await Company.findOne({ _id: order.companyId, tenantId }).session(session);
    const grandTotalPaise = order.totalsPaise?.grandTotalPaise || Math.round((order.totalValue || 0) * 100);
    validateWholesaleBuyerCompliance({
      buyer,
      orderTotalPaise: grandTotalPaise,
      paymentMode: order.paymentMode || 'CREDIT',
    });

    const now = new Date();
    const itemIds = order.items.map((l) => l.productId);
    const itemsList = await Item.find({ _id: { $in: itemIds }, tenantId }).session(session);
    const itemMap = new Map(itemsList.map((i) => [String(i._id), i]));

    const invoiceLines = [];
    const ledgerIds = [];
    let totalCostPaise = 0;
    let totalGrossProfitPaise = 0;

    for (const line of order.items) {
      const item = itemMap.get(String(line.productId));
      for (const alloc of line.lotAllocations) {
        const lot = await InventoryLot.findOne({ _id: alloc.lotId, tenantId, ...location }).session(session);
        if (!lot || (lot.expiryDate && new Date(lot.expiryDate) <= now) || lot.status === 'RECALLED') {
          const err = new Error(`Allocated lot "${alloc.lotNumber}" is expired or recalled and cannot be dispatched.`);
          err.statusCode = 400;
          throw err;
        }

        await fulfillReservedLotStock({
          tenantId,
          lotId: lot._id,
          packBreakdown: alloc.packBreakdown,
          qty: alloc.baseUnits,
          session,
        });

        if (alloc.reservationId) {
          await StockReservation.updateOne(
            { _id: alloc.reservationId, tenantId },
            { $set: { status: 'FULFILLED', fulfilledAt: now } },
            { session }
          );
        }

        const [ledger] = await StockLedger.create([{
          productId: line.productId,
          warehouseId: lot.warehouseId || order.warehouseId || undefined,
          type: 'OUT',
          quantity: alloc.baseUnits,
          lotAllocations: [{
            lotId: lot._id,
            lotNumber: lot.lotNumber,
            quantity: alloc.baseUnits,
            expiryDate: lot.expiryDate,
          }],
          partyDetails: { customerName: buyer.name },
          notes: `Wholesale dispatch ${order.soNumber}`,
          createdBy: userId,
          role: userRole,
          tenantId,
        }], { session });
        ledgerIds.push(ledger._id);

        const unitsPerPack = Math.max(1, lot.unitsPerPack || line.unitsPerPack || 1);
        const unitCost = Math.round((lot.costPaise || 0) / unitsPerPack);
        const allocCostPaise = unitCost * alloc.baseUnits;
        const shareRatio = line.baseUnitsReserved > 0 ? alloc.baseUnits / line.baseUnitsReserved : 1;
        const allocTaxable = Math.round((line.taxablePaise || 0) * shareRatio);
        const allocCgst = Math.round((line.cgstPaise || 0) * shareRatio);
        const allocSgst = Math.round((line.sgstPaise || 0) * shareRatio);
        const allocIgst = Math.round((line.igstPaise || 0) * shareRatio);
        const allocTotal = allocTaxable + allocCgst + allocSgst + allocIgst;
        const allocGp = allocTaxable - allocCostPaise;

        totalCostPaise += allocCostPaise;
        totalGrossProfitPaise += allocGp;

        invoiceLines.push({
          productId: line.productId,
          name: item?.name || 'Medicine',
          sku: item?.sku || '',
          hsnCode: item?.hsn || '3004',
          uom: line.dispenseMode === 'BOX' ? 'BOX' : (item?.uom || 'STRIP'),
          quantity: Math.max(1, Math.round(alloc.baseUnits / (line.dispenseMode === 'BOX' ? unitsPerPack * (line.packsPerBox || 1) : unitsPerPack))),
          unitPrice: (line.unitRatePaise || 0) / 100,
          discountPercent: 0,
          taxRatePercent: line.taxRatePercent || 0,
          taxableAmount: allocTaxable / 100,
          cgstAmount: allocCgst / 100,
          sgstAmount: allocSgst / 100,
          igstAmount: allocIgst / 100,
          lineTotal: allocTotal / 100,
          lotId: lot._id,
          batchNumber: lot.lotNumber,
          expiryDate: lot.expiryDate,
          dispenseMode: line.dispenseMode,
          baseUnitsDeducted: alloc.baseUnits,
          mrpPaise: lot.mrpPaise || line.mrpPaise || 0,
          unitSellingPaise: Math.round((line.unitRatePaise || 0) / unitsPerPack),
          taxablePaise: allocTaxable,
          cgstPaise: allocCgst,
          sgstPaise: allocSgst,
          igstPaise: allocIgst,
          costPaise: allocCostPaise,
          grossProfitPaise: allocGp,
          lineTotalPaise: allocTotal,
        });
      }
      line.fulfilledQty = line.quantity;
    }

    const invoiceNumber = await Counter.getNextSequence(tenantId, 'TRADE_INVOICE', 'TINV', 8, session);
    const dueDays = order.paymentMode === 'CREDIT' ? (buyer.creditDays || 30) : 0;
    const dueDate = new Date(now.getTime() + dueDays * 86400000);
    const isCredit = order.paymentMode === 'CREDIT';

    const [invoice] = await Invoice.create([{
      invoiceNumber,
      salesOrderId: order._id,
      saleChannel: 'TRADE',
      companyId: buyer._id,
      invoiceDate: now,
      dueDate,
      billingAddress: {
        name: buyer.name,
        gstin: buyer.taxId || '',
        street: buyer.address?.street || '',
        city: buyer.address?.city || '',
        state: buyer.address?.state || 'Maharashtra',
        stateCode: buyer.stateCode || '27',
        pincode: buyer.address?.zipCode || '',
      },
      items: invoiceLines,
      totalsPaise: {
        taxablePaise: order.totalsPaise?.taxablePaise || 0,
        cgstPaise: order.totalsPaise?.cgstPaise || 0,
        sgstPaise: order.totalsPaise?.sgstPaise || 0,
        igstPaise: order.totalsPaise?.igstPaise || 0,
        totalTaxPaise: order.totalsPaise?.totalTaxPaise || 0,
        grandTotalPaise,
        costPaise: totalCostPaise,
        grossProfitPaise: totalGrossProfitPaise,
      },
      financialSummary: {
        taxableAmount: (order.totalsPaise?.taxablePaise || 0) / 100,
        cgst: (order.totalsPaise?.cgstPaise || 0) / 100,
        sgst: (order.totalsPaise?.sgstPaise || 0) / 100,
        igst: (order.totalsPaise?.igstPaise || 0) / 100,
        totalTax: (order.totalsPaise?.totalTaxPaise || 0) / 100,
        roundOff: 0,
        grandTotal: grandTotalPaise / 100,
        amountPaid: isCredit ? 0 : grandTotalPaise / 100,
        amountDue: isCredit ? grandTotalPaise / 100 : 0,
        isInterState: Boolean(order.isInterState),
      },
      status: isCredit ? 'ISSUED' : 'PAID',
      paymentTerms: isCredit ? 'NET_30' : 'COD',
      notes: `Wholesale Trade Invoice for ${order.soNumber} (DL: ${buyer.complianceProfile?.drugLicenseNo || 'N/A'})`,
      createdBy: userId,
      tenantId,
    }], { session });

    if (isCredit) {
      await Company.updateOne(
        { _id: buyer._id, tenantId },
        { $inc: { outstandingBalance: grandTotalPaise / 100 } },
        { session }
      );
    }

    order.status = 'dispatched';
    order.fulfillmentStatus = 'FULFILLED';
    order.dispatchedBy = userId;
    order.dispatchedAt = now;
    order.dispatchMeta = {
      lrNumber: dispatchMeta.lrNumber || '',
      vehicleNo: dispatchMeta.vehicleNo || '',
      transporterName: dispatchMeta.transporterName || '',
    };
    order.ledgerEntries = ledgerIds;
    order.linkedInvoiceId = invoice._id;
    await order.save({ session });

    return { order, invoice };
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
 * Cancel Trade Order: releases all reserved physical boxes/packs back to sellable without repacking.
 */
async function cancelTradeOrder({ tenantId, location = {}, orderId, reason = 'Order cancelled', session: externalSession = null }) {
  const runTx = async (session) => {
    const order = await SalesOrder.findOne({ _id: orderId, tenantId, ...location }).session(session);
    if (!order) {
      const err = new Error('Trade order not found');
      err.statusCode = 404;
      throw err;
    }
    if (['dispatched', 'delivered', 'cancelled'].includes(order.status)) {
      const err = new Error(`Cannot cancel order in status ${order.status}`);
      err.statusCode = 409;
      throw err;
    }

    const now = new Date();
    for (const line of order.items) {
      for (const alloc of line.lotAllocations || []) {
        await releaseReservedLotStock({
          tenantId,
          lotId: alloc.lotId,
          packBreakdown: alloc.packBreakdown,
          qty: alloc.baseUnits,
          session,
        });
        if (alloc.reservationId) {
          await StockReservation.updateOne(
            { _id: alloc.reservationId, tenantId },
            { $set: { status: 'RELEASED', releasedAt: now, releasedReason: reason } },
            { session }
          );
        }
      }
      line.reservedQty = 0;
      line.baseUnitsReserved = 0;
    }

    order.status = 'cancelled';
    order.notes = `${order.notes ? `${order.notes} | ` : ''}Cancelled: ${reason}`;
    await order.save({ session });
    return order;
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

module.exports = {
  selectTradePriceRule,
  calculateTradeLinePaise,
  validateWholesaleBuyerCompliance,
  createTradeOrderDraft,
  confirmTradeOrder,
  pickTradeOrderBatches,
  dispatchTradeOrder,
  cancelTradeOrder,
};
