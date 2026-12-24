'use strict';

const { requireInvoiceBranch, branchFilter } = require('../core/permissions/drawers');
const crypto = require('crypto');
const mongoose = require('mongoose');
const Invoice = require('../models/Invoice');
const Item = require('../models/Item');
const InventoryLot = require('../models/InventoryLot');
const StockLedger = require('../models/StockLedger');
const RMA = require('../models/RMA');
const Company = require('../models/Company');
const { allocateReturnCredit, completeCreditNoteRefundPayout } = require('./cashShiftService');
const CreditNote = require('../models/CreditNote');
const {
  normalizePackConfig,
  getSellablePackState,
  addPhysicalPacks,
  transferBetweenBuckets,
  syncLotBuckets,
  assertLotInvariants,
} = require('./lotBucketService');

/**
 * Verify that the authenticated caller (NEVER a client-supplied userId) holds valid
 * pharmacist / restock approval authority within this tenant.
 * ADMIN role alone does NOT bypass professional pharmacist verification.
 */
function assertPharmacistAuthorization(user, tenantId) {
  if (!user || user.isActive === false || (user.employmentStatus && user.employmentStatus !== 'ACTIVE')) {
    const err = new Error('Active authenticated user required for pharmacist approval');
    err.statusCode = 403;
    throw err;
  }

  if (user.tenantId && tenantId && String(user.tenantId) !== String(tenantId)) {
    const err = new Error('Cross-tenant pharmacist approval rejected');
    err.statusCode = 403;
    throw err;
  }

  const creds = user.pharmacyCredentials || {};
  const isLicensed = creds.isLicensedPharmacist === true;
  const hasExplicitRestockPerm =
    user.customPermissions?.get?.('canApprovePharmacyRestock') === true ||
    user.customPermissions?.canApprovePharmacyRestock === true;

  if (!isLicensed && !hasExplicitRestockPerm) {
    const err = new Error(
      'Pharmacist authorization required to restock returned medicines (ADMIN access alone is insufficient).'
    );
    err.statusCode = 403;
    err.code = 'PHARMACIST_APPROVAL_REQUIRED';
    throw err;
  }

  if (isLicensed && creds.licenseValidUntil && new Date(creds.licenseValidUntil) <= new Date()) {
    const err = new Error('Pharmacist license has expired; cannot approve medicine restock.');
    err.statusCode = 403;
    err.code = 'PHARMACIST_LICENSE_EXPIRED';
    throw err;
  }

  return user._id;
}

/**
 * Deterministic GST Component Rounding Engine for partial & full returns.
 * Guarantees on EVERY Credit Note:
 *   refundPaise === taxablePaise + cgstPaise + sgstPaise + igstPaise
 * And cumulative partial returns reconcile identically to the immutable Invoice line totals.
 */
function allocateReturnPaise(invoiceLine, baseUnitsReturned) {
  const qty = Math.trunc(Number(baseUnitsReturned));
  if (!Number.isInteger(qty) || qty < 1) {
    const err = new Error('baseUnitsReturned must be a positive integer');
    err.statusCode = 400;
    throw err;
  }

  const origUnits = Math.trunc(Number(invoiceLine.baseUnitsDeducted) || Number(invoiceLine.quantity) || 0);
  const prevReturned = Math.trunc(Number(invoiceLine.returnedBaseUnits) || 0);
  const remUnits = origUnits - prevReturned;

  if (qty > remUnits) {
    const err = new Error(
      `Over-return rejected for "${invoiceLine.name}": requested ${qty} base units, only ${remUnits} remaining returnable`
    );
    err.statusCode = 400;
    err.code = 'OVER_RETURN_REJECTED';
    throw err;
  }

  const remLineTotal = Math.max(0, (Number(invoiceLine.lineTotalPaise) || 0) - (Number(invoiceLine.refundedPaise) || 0));
  const remTaxable = Math.max(0, (Number(invoiceLine.taxablePaise) || 0) - (Number(invoiceLine.refundedTaxablePaise) || 0));
  const remCgst = Math.max(0, (Number(invoiceLine.cgstPaise) || 0) - (Number(invoiceLine.refundedCgstPaise) || 0));
  const remSgst = Math.max(0, (Number(invoiceLine.sgstPaise) || 0) - (Number(invoiceLine.refundedSgstPaise) || 0));
  const remIgst = Math.max(0, (Number(invoiceLine.igstPaise) || 0) - (Number(invoiceLine.refundedIgstPaise) || 0));
  const remCost = Math.max(0, (Number(invoiceLine.costPaise) || 0) - (Number(invoiceLine.refundedCostPaise) || 0));

  if (qty === remUnits) {
    const refundPaise = remTaxable + remCgst + remSgst + remIgst;
    return {
      taxablePaise: remTaxable,
      cgstPaise: remCgst,
      sgstPaise: remSgst,
      igstPaise: remIgst,
      totalTaxPaise: remCgst + remSgst + remIgst,
      refundPaise,
      costReversalPaise: remCost,
      prevReturned,
      isFinalLineReturn: true,
    };
  }

  const targetTotal = Math.floor((remLineTotal * qty) / remUnits);
  const taxablePaise = Math.min(remTaxable, Math.floor((remTaxable * qty) / remUnits));
  const costReversalPaise = Math.min(remCost, Math.floor((remCost * qty) / remUnits));

  const remTotalTax = remCgst + remSgst + remIgst;
  const targetTax = Math.min(remTotalTax, Math.max(0, targetTotal - taxablePaise));

  let cgstPaise = 0;
  let sgstPaise = 0;
  let igstPaise = 0;

  if (remIgst > 0 && remCgst === 0 && remSgst === 0) {
    igstPaise = targetTax;
  } else if (remTotalTax > 0) {
    if (remCgst >= remSgst) {
      cgstPaise = Math.min(remCgst, Math.ceil(targetTax / 2));
      sgstPaise = Math.min(remSgst, targetTax - cgstPaise);
      const leftover = targetTax - cgstPaise - sgstPaise;
      if (leftover > 0) {
        cgstPaise = Math.min(remCgst, cgstPaise + leftover);
      }
    } else {
      sgstPaise = Math.min(remSgst, Math.ceil(targetTax / 2));
      cgstPaise = Math.min(remCgst, targetTax - sgstPaise);
      const leftover = targetTax - cgstPaise - sgstPaise;
      if (leftover > 0) {
        sgstPaise = Math.min(remSgst, sgstPaise + leftover);
      }
    }
  }

  const totalTaxPaise = cgstPaise + sgstPaise + igstPaise;
  const refundPaise = taxablePaise + totalTaxPaise;

  return {
    taxablePaise,
    cgstPaise,
    sgstPaise,
    igstPaise,
    totalTaxPaise,
    refundPaise,
    costReversalPaise,
    prevReturned,
    isFinalLineReturn: false,
  };
}

/**
 * Execute an atomic Counter / Walk-in or Batch Return with:
 * - Return safety & pharmacist approval enforcement
 * - Atomic per-line conditional return guards (concurrent return protection)
 * - Exact GST component rounding
 * - Physical pack restock (never creating sealed packs from loose returns) or quarantine/scrap
 */
async function executeCounterReturn({ assignedWarehouseIds = [], tenantId, user, userRole, payload, session: externalSession = null }) {
  const {
    invoiceId,
    lines = [],
    reason = 'CUSTOMER_CANCELLATION',
    reasonDetails = '',
    packagingIntact = false,
    coldChainMaintained = true,
    completeRefundNow = false,
    refundMethod = 'NONE',
    refundShiftId = null,
  } = payload;

  if (!invoiceId || !Array.isArray(lines) || lines.length === 0) {
    const err = new Error('invoiceId and at least one return line are required');
    err.statusCode = 400;
    throw err;
  }

  const runTx = async (session) => {
    const now = new Date();
    const invoice = await Invoice.findOne({ _id: invoiceId, tenantId }).session(session);
    if (!invoice) {
      const err = new Error('Original invoice not found');
      err.statusCode = 404;
      throw err;
    }

    await requireInvoiceBranch(invoice, tenantId, assignedWarehouseIds, session);
    const rmaItems = [];
    const creditNoteItems = [];
    let totalTaxablePaise = 0;
    let totalCgstPaise = 0;
    let totalSgstPaise = 0;
    let totalIgstPaise = 0;
    let totalRefundPaise = 0;
    let totalCostReversalPaise = 0;
    let totalWasteLossPaise = 0;
    let unitsRestocked = 0;
    let unitsScrapped = 0;
    let pharmacistId = null;

    for (const reqLine of lines) {
      const {
        invoiceItemId,
        returnQty,
        requestedDisposition = 'QUARANTINE',
        dispositionNotes = '',
      } = reqLine;

      const origLine = invoice.items.id(invoiceItemId);
      if (!origLine) {
        const err = new Error(`Invoice line ${invoiceItemId} not found on invoice ${invoice.invoiceNumber}`);
        err.statusCode = 404;
        throw err;
      }

      const item = origLine.productId
        ? await Item.findOne({ _id: origLine.productId, tenantId }).session(session)
        : null;
      const lot = origLine.lotId
        ? await InventoryLot.findOne({ _id: origLine.lotId, tenantId }).session(session)
        : null;

      const config = normalizePackConfig(lot || item?.verticalData || {});
      const returnDispenseMode = reqLine.dispenseMode || origLine.dispenseMode || 'LOOSE';
      const reqQtyInt = Math.trunc(Number(returnQty));
      if (!Number.isInteger(reqQtyInt) || reqQtyInt < 1) {
        const err = new Error('returnQty must be a positive integer');
        err.statusCode = 400;
        throw err;
      }

      const baseUnitsReturned =
        returnDispenseMode === 'BOX'
          ? reqQtyInt * config.packsPerBox * config.unitsPerPack
          : returnDispenseMode === 'PACK'
          ? reqQtyInt * config.unitsPerPack
          : reqQtyInt;

      // Resolve effective safe disposition
      let finalDisposition = requestedDisposition;
      const storageCond = item?.verticalData?.storageCondition || 'ROOM_TEMP';
      const scheduleClass = item?.verticalData?.scheduleClass || 'OTC';
      const lotExpired = lot && lot.expiryDate && new Date(lot.expiryDate) <= now;
      const lotRecalled = lot && lot.status === 'RECALLED';

      if (finalDisposition === 'RESTOCK') {
        if (lotExpired || lotRecalled) {
          const err = new Error(`Cannot restock batch "${origLine.batchNumber}" because it is expired or recalled.`);
          err.statusCode = 400;
          throw err;
        }
        if (!packagingIntact || !coldChainMaintained || storageCond !== 'ROOM_TEMP' || scheduleClass === 'X') {
          const err = new Error(
            'Restock rejected by medicine safety policy (requires intact packaging, room-temp stability, and cold-chain verification). Route to QUARANTINE or SCRAP instead.'
          );
          err.statusCode = 400;
          err.code = 'UNSAFE_RESTOCK_BLOCKED';
          throw err;
        }
        // Loose tablets cannot be restocked without explicit licensed-pharmacist approval
        pharmacistId = assertPharmacistAuthorization(user, tenantId);
      }

      const alloc = allocateReturnPaise(origLine, baseUnitsReturned);

      // Atomic conditional line-level return guard against concurrent returns
      const guardedInvoice = await Invoice.findOneAndUpdate(
        {
          _id: invoice._id,
          tenantId,
          items: {
            $elemMatch: {
              _id: origLine._id,
              returnedBaseUnits: alloc.prevReturned,
              baseUnitsDeducted: { $gte: alloc.prevReturned + baseUnitsReturned },
            },
          },
        },
        {
          $inc: {
            'items.$.returnedBaseUnits': baseUnitsReturned,
            'items.$.refundedPaise': alloc.refundPaise,
            'items.$.refundedTaxablePaise': alloc.taxablePaise,
            'items.$.refundedCgstPaise': alloc.cgstPaise,
            'items.$.refundedSgstPaise': alloc.sgstPaise,
            'items.$.refundedIgstPaise': alloc.igstPaise,
            'items.$.refundedCostPaise': alloc.costReversalPaise,
          },
        },
        { new: true, session }
      );

      if (!guardedInvoice) {
        const err = new Error('Concurrent return conflict on invoice line; please reload and retry.');
        err.statusCode = 409;
        throw err;
      }

      // Sync lot & ledger based on safe disposition
      if (lot) {
        if (finalDisposition === 'RESTOCK') {
          const addition =
            returnDispenseMode === 'BOX'
              ? { sealedBoxes: reqQtyInt }
              : returnDispenseMode === 'PACK'
              ? { sealedPacks: reqQtyInt }
              : { looseUnits: baseUnitsReturned };
          lot.sellablePackState = addPhysicalPacks(getSellablePackState(lot), addition);
          if (lot.status === 'DEPLETED') lot.status = 'ACTIVE';
          syncLotBuckets(lot);
          assertLotInvariants(lot);
          await lot.save({ session });
          unitsRestocked += baseUnitsReturned;

          await StockLedger.create([{
            productId: origLine.productId,
            warehouseId: lot.warehouseId || undefined,
            locationId: lot.locationId || null,
            type: 'ADJUSTMENT_IN',
            reasonCode: 'FOUND',
            quantity: baseUnitsReturned,
            lotAllocations: [{ lotId: lot._id, lotNumber: lot.lotNumber, quantity: baseUnitsReturned, expiryDate: lot.expiryDate }],
            notes: `Pharmacist-approved restock return against ${invoice.invoiceNumber}`,
            createdBy: user._id,
            role: userRole,
            tenantId,
          }], { session });
        } else if (finalDisposition === 'QUARANTINE') {
          const qAddition =
            returnDispenseMode === 'BOX'
              ? { sealedBoxes: reqQtyInt }
              : returnDispenseMode === 'PACK'
              ? { sealedPacks: reqQtyInt }
              : { looseUnits: baseUnitsReturned };
          lot.quarantinedPackState = addPhysicalPacks(lot.quarantinedPackState, qAddition);
          lot.quarantineEvents.push({
            qty: baseUnitsReturned,
            packBreakdown: qAddition,
            reason: dispositionNotes || `Customer return quarantine (${invoice.invoiceNumber})`,
            sourceType: 'RETURN_INSPECTION',
            recordedBy: user._id,
            recordedAt: now,
          });
          syncLotBuckets(lot);
          assertLotInvariants(lot);
          await lot.save({ session });

          await StockLedger.create([{
            productId: origLine.productId,
            warehouseId: lot.warehouseId || undefined,
            locationId: lot.locationId || null,
            type: 'ADJUSTMENT_IN',
            reasonCode: 'QC_REJECTION',
            quantity: baseUnitsReturned,
            lotAllocations: [{ lotId: lot._id, lotNumber: lot.lotNumber, quantity: baseUnitsReturned, expiryDate: lot.expiryDate }],
            notes: `Quarantined customer return against ${invoice.invoiceNumber}`,
            createdBy: user._id,
            role: userRole,
            tenantId,
          }], { session });
        } else {
          // SCRAP: returned medicine disposed (waste loss recognized once; sale COGS reversed cleanly)
          unitsScrapped += baseUnitsReturned;
          totalWasteLossPaise += alloc.costReversalPaise;

          await StockLedger.create([{
            productId: origLine.productId,
            warehouseId: lot.warehouseId || undefined,
            locationId: lot.locationId || null,
            type: 'ADJUSTMENT_OUT',
            reasonCode: 'SCRAP',
            quantity: baseUnitsReturned,
            lotAllocations: [{ lotId: lot._id, lotNumber: lot.lotNumber, quantity: baseUnitsReturned, expiryDate: lot.expiryDate }],
            notes: `Scrapped customer return against ${invoice.invoiceNumber}`,
            createdBy: user._id,
            role: userRole,
            tenantId,
          }], { session });
        }
      } else if (finalDisposition === 'SCRAP') {
        unitsScrapped += baseUnitsReturned;
        totalWasteLossPaise += alloc.costReversalPaise;
      }

      totalTaxablePaise += alloc.taxablePaise;
      totalCgstPaise += alloc.cgstPaise;
      totalSgstPaise += alloc.sgstPaise;
      totalIgstPaise += alloc.igstPaise;
      totalRefundPaise += alloc.refundPaise;
      totalCostReversalPaise += alloc.costReversalPaise;

      rmaItems.push({
        productId: origLine.productId,
        name: origLine.name,
        sku: origLine.sku || '',
        hsnCode: origLine.hsnCode || '3004',
        quantityRequested: reqQtyInt,
        quantityReceived: reqQtyInt,
        unitPrice: origLine.unitPrice || 0,
        taxRatePercent: origLine.taxRatePercent || 0,
        disposition: finalDisposition,
        invoiceItemId: origLine._id,
        lotId: origLine.lotId || null,
        batchNumber: origLine.batchNumber || '',
        expiryDate: origLine.expiryDate || null,
        dispenseMode: returnDispenseMode,
        baseUnitsReturned,
        taxablePaise: alloc.taxablePaise,
        cgstPaise: alloc.cgstPaise,
        sgstPaise: alloc.sgstPaise,
        igstPaise: alloc.igstPaise,
        costReversalPaise: alloc.costReversalPaise,
        refundPaise: alloc.refundPaise,
        restockedLotId: finalDisposition === 'RESTOCK' ? origLine.lotId : null,
        dispositionNotes,
      });

      creditNoteItems.push({
        productId: origLine.productId,
        name: origLine.name,
        sku: origLine.sku || '',
        hsnCode: origLine.hsnCode || '3004',
        quantity: reqQtyInt,
        unitPrice: (alloc.taxablePaise / reqQtyInt) / 100,
        taxableAmount: alloc.taxablePaise / 100,
        gstRate: origLine.taxRatePercent || 0,
        cgstAmount: alloc.cgstPaise / 100,
        sgstAmount: alloc.sgstPaise / 100,
        igstAmount: alloc.igstPaise / 100,
        total: alloc.refundPaise / 100,
        lotId: origLine.lotId || null,
        batchNumber: origLine.batchNumber || '',
        dispenseMode: returnDispenseMode,
        baseUnitsReturned,
        disposition: finalDisposition,
        taxablePaise: alloc.taxablePaise,
        cgstPaise: alloc.cgstPaise,
        sgstPaise: alloc.sgstPaise,
        igstPaise: alloc.igstPaise,
        costReversalPaise: alloc.costReversalPaise,
        refundPaise: alloc.refundPaise,
      });
    }

    const rmaNumber = `RMA-${now.toISOString().slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    const creditNoteNumber = `CN-${now.toISOString().slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    const rmaId = new mongoose.Types.ObjectId();
    const cnId = new mongoose.Types.ObjectId();

    const totalTaxPaise = totalCgstPaise + totalSgstPaise + totalIgstPaise;
    const isInterState = totalIgstPaise > 0 && totalCgstPaise === 0;

    const [rma] = await RMA.create([{
      _id: rmaId,
      rmaNumber,
      returnChannel: invoice.saleChannel || 'COUNTER',
      returnDirection: 'CUSTOMER_RETURN',
      invoiceId: invoice._id,
      companyId: invoice.companyId || undefined,
      status: 'COMPLETED',
      returnType: 'CUSTOMER_RETURN',
      reason,
      reasonDetails,
      packagingIntact: Boolean(packagingIntact),
      coldChainMaintained: Boolean(coldChainMaintained),
      pharmacistVerifiedBy: pharmacistId,
      items: rmaItems,
      creditNoteId: cnId,
      inspectionSummary: {
        totalUnitsReceived: rmaItems.reduce((s, i) => s + i.baseUnitsReturned, 0),
        unitsRestocked,
        unitsScrapped,
        unitsRtv: 0,
        inspectedAt: now,
      },
      requestedBy: user._id,
      inspectedBy: user._id,
      tenantId,
    }], { session });

    const allocation = await allocateReturnCredit(invoice, totalRefundPaise, session);
    const [creditNote] = await CreditNote.create([{
      _id: cnId,
      creditNoteNumber,
      returnChannel: invoice.saleChannel || 'COUNTER',
      rmaId: rma._id,
      invoiceId: invoice._id,
      originalInvoiceNumber: invoice.invoiceNumber,
      originalInvoiceDate: invoice.invoiceDate,
      companyId: invoice.companyId || undefined,
      creditNoteDate: now,
      billingAddress: {
        name: invoice.billingAddress?.name || invoice.customerMeta?.patientName || 'Walk-in Patient',
      },
      items: creditNoteItems,
      financialSummary: {
        taxableAmount: totalTaxablePaise / 100,
        cgst: totalCgstPaise / 100,
        sgst: totalSgstPaise / 100,
        igst: totalIgstPaise / 100,
        totalTax: totalTaxPaise / 100,
        roundOff: 0,
        grandTotal: totalRefundPaise / 100,
        isInterState,
      },
      totalsPaise: {
        taxablePaise: totalTaxablePaise,
        cgstPaise: totalCgstPaise,
        sgstPaise: totalSgstPaise,
        igstPaise: totalIgstPaise,
        totalTaxPaise,
        grandTotalPaise: totalRefundPaise,
        costReversalPaise: totalCostReversalPaise,
        wasteLossPaise: totalWasteLossPaise,
      },
      ...allocation,
      issuedBy: user._id,
      tenantId,
    }], { session });

    if (completeRefundNow && allocation.payoutPaise > 0) {
      const paid = await completeCreditNoteRefundPayout({
        tenantId, creditNoteId: creditNote._id, userId: user._id,
        refundMethod: refundMethod === 'NONE' ? 'CASH' : refundMethod,
        shiftId: refundShiftId, session, assignedWarehouseIds,
      });
      return { rma, creditNote: paid };
    }
    return { rma, creditNote };
  };

  if (externalSession) {
    return runTx(externalSession);
  }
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
 * Supplier Return-to-Vendor (RTV) deducting from expired, quarantined, or sellable bucket cleanly.
 */
async function executeSupplierRtv({ assignedWarehouseIds = [], tenantId, userId, userRole, payload, session: externalSession = null }) {
  const {
    lotId,
    supplierId,
    sourceBucket = 'EXPIRED', // 'EXPIRED' | 'QUARANTINE' | 'SELLABLE'
    qty = null,
    packBreakdown = null,
    reason = sourceBucket === 'EXPIRED' ? 'EXPIRED_SHELF_LIFE' : 'OTHER',
    notes = '',
  } = payload;

  if (!['EXPIRED', 'QUARANTINE', 'SELLABLE'].includes(sourceBucket)) {
    throw Object.assign(new Error('Invalid return stock bucket'), { statusCode: 400 });
  }
  if (packBreakdown != null) {
    const parts = ['sealedBoxes','sealedPacks','looseUnits'].map(k => packBreakdown[k] ?? 0);
    if (qty != null || parts.some(v => !Number.isSafeInteger(v) || v < 0) || !parts.some(Boolean)) {
      throw Object.assign(new Error('Invalid supplier return pack quantities'), { statusCode: 400 });
    }
  } else if (!Number.isSafeInteger(qty) || qty < 1) {
    throw Object.assign(new Error('Enter a positive whole number of base units'), { statusCode: 400 });
  }
  if (!mongoose.isObjectIdOrHexString(lotId) || !mongoose.isObjectIdOrHexString(supplierId)) {
    const err = new Error('lotId and supplierId are required for Supplier RTV');
    err.statusCode = 400;
    throw err;
  }

  const runTx = async (session) => {
    const lot = await InventoryLot.findOne({ _id: lotId, tenantId, ...branchFilter(assignedWarehouseIds) }).session(session);
    if (!lot) {
      const err = new Error('Batch lot not found');
      err.statusCode = 404;
      throw err;
    }

    const supplier = await Company.exists({
      _id: supplierId, tenantId, type: 'SUPPLIER', isActive: { $ne: false },
      $or: [{ warehouseId: null }, { warehouseId: lot.warehouseId || null }],
    }).session(session);
    if (!supplier || (lot.supplierId && String(lot.supplierId) !== String(supplier._id))) {
      throw Object.assign(new Error('Choose the original supplier for this batch and location'), { statusCode: 409 });
    }
    if (sourceBucket === 'SELLABLE' && (lot.status !== 'ACTIVE' ||
        (lot.expiryDate && new Date(lot.expiryDate) <= new Date()))) {
      throw Object.assign(new Error('Use quarantine or sweep expired stock before returning this batch'), { statusCode: 409 });
    }
    const config = normalizePackConfig(lot);
    const sourceState =
      sourceBucket === 'EXPIRED'
        ? lot.expiredPackState
        : sourceBucket === 'QUARANTINE'
        ? lot.quarantinedPackState
        : getSellablePackState(lot);

    const { sourceState: nextBucketState, baseUnits } = transferBetweenBuckets(
      sourceState,
      {},
      config,
      { packBreakdown, qty }
    );

    if (sourceBucket === 'EXPIRED') lot.expiredPackState = nextBucketState;
    else if (sourceBucket === 'QUARANTINE') lot.quarantinedPackState = nextBucketState;
    else lot.sellablePackState = nextBucketState;

    syncLotBuckets(lot);
    assertLotInvariants(lot);
    await lot.save({ session });

    await StockLedger.create([{
      productId: lot.productId,
      warehouseId: lot.warehouseId || undefined,
      locationId: lot.locationId || null,
      type: 'OUT',
      reasonCode: sourceBucket === 'EXPIRED' ? 'EXPIRED' : 'QC_REJECTION',
      quantity: baseUnits,
      lotAllocations: [{ lotId: lot._id, lotNumber: lot.lotNumber, quantity: baseUnits, expiryDate: lot.expiryDate }],
      notes: notes || `Supplier RTV (${sourceBucket}) for batch ${lot.lotNumber}`,
      createdBy: userId,
      role: userRole,
      tenantId,
    }], { session });

    const rmaNumber = `RTV-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    const [rtv] = await RMA.create([{
      rmaNumber,
      returnChannel: 'TRADE',
      returnDirection: 'SUPPLIER_RTV',
      companyId: supplierId,
      warehouseId: lot.warehouseId,
      status: 'COMPLETED',
      returnType: 'DEFECT_REPLACEMENT',
      reason,
      reasonDetails: notes,
      items: [{
        productId: lot.productId,
        name: `Batch ${lot.lotNumber}`,
        quantityRequested: baseUnits,
        quantityReceived: baseUnits,
        unitPrice: (lot.costPaise || 0) / (100 * Math.max(1, lot.unitsPerPack || 1)),
        disposition: 'RETURN_TO_VENDOR',
        lotId: lot._id,
        batchNumber: lot.lotNumber,
        expiryDate: lot.expiryDate,
        baseUnitsReturned: baseUnits,
      }],
      inspectionSummary: {
        totalUnitsReceived: baseUnits,
        unitsRestocked: 0,
        unitsScrapped: 0,
        unitsRtv: baseUnits,
        inspectedAt: new Date(),
      },
      requestedBy: userId,
      inspectedBy: userId,
      tenantId,
    }], { session });

    return { lot, rtv, returnedBaseUnits: baseUnits };
  };

  if (externalSession) {
    return runTx(externalSession);
  }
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
  assertPharmacistAuthorization,
  allocateReturnPaise,
  executeCounterReturn,
  executeSupplierRtv,
};
