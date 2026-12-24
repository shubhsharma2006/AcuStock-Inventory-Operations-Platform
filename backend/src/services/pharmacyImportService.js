'use strict';

const crypto = require('crypto');
const mongoose = require('mongoose');
const Item = require('../models/Item');
const InventoryLot = require('../models/InventoryLot');
const StockLedger = require('../models/StockLedger');
const VendorBill = require('../models/VendorBill');
const ImportHistory = require('../models/ImportHistory');
const RMA = require('../models/RMA');
const StockReservation = require('../models/StockReservation');
const SupplierCatalogMapping = require('../models/SupplierCatalogMapping');
const {
  buildInitialPackState,
  syncLotBuckets,
  assertLotInvariants,
} = require('./lotBucketService');

/**
 * Deterministic ex-GST supplier purchase cost allocator.
 * Handles purchase discounts, free/bonus quantities, recoverable input GST exclusion,
 * shortage claim policies (CLAIMABLE_SHORTAGE vs ABSORBED_BY_BUSINESS), and modulo paise remainders.
 */
function calculateSupplierPurchaseCost({
  paidPacks,
  freeBonusPacks = 0,
  physicalPacksReceived,
  unitsPerPack = 1,
  billedRateExGstPaisePerPack = 0,
  purchaseDiscountPercent = 0,
  gstRatePercent = 0,
  isInterState = false,
  taxCreditEligible = true,
  shortagePolicy = 'CLAIMABLE_SHORTAGE',
}) {
  const safePaidPacks = Math.max(0, Math.trunc(Number(paidPacks) || 0));
  const safeFreePacks = Math.max(0, Math.trunc(Number(freeBonusPacks) || 0));
  const safePhysicalPacks = Math.max(0, Math.trunc(Number(physicalPacksReceived) || 0));
  const safeUnitsPerPack = Math.max(1, Math.trunc(Number(unitsPerPack) || 1));
  const safeRate = Math.max(0, Math.round(Number(billedRateExGstPaisePerPack) || 0));
  const safeDiscPct = Math.min(100, Math.max(0, Number(purchaseDiscountPercent) || 0));
  const safeGstPct = Math.min(28, Math.max(0, Number(gstRatePercent) || 0));

  const grossPayableExGstPaise = safePaidPacks * safeRate;
  const discountPaise = Math.round((grossPayableExGstPaise * safeDiscPct) / 100);
  const netPayableExGstPaise = Math.max(0, grossPayableExGstPaise - discountPaise);

  const totalInputGstPaise = Math.round((netPayableExGstPaise * safeGstPct) / 100);
  let inputCgstPaise = 0;
  let inputSgstPaise = 0;
  let inputIgstPaise = 0;
  if (isInterState) {
    inputIgstPaise = totalInputGstPaise;
  } else {
    inputCgstPaise = Math.floor(totalInputGstPaise / 2);
    inputSgstPaise = totalInputGstPaise - inputCgstPaise;
  }

  const expectedTotalPacks = safePaidPacks + safeFreePacks;
  const expectedBaseUnits = expectedTotalPacks * safeUnitsPerPack;
  const paidBaseUnits = safePaidPacks * safeUnitsPerPack;
  const freeBonusBaseUnits = safeFreePacks * safeUnitsPerPack;
  const physicalBaseUnits = safePhysicalPacks * safeUnitsPerPack;
  const shortageBaseUnits = Math.max(0, expectedBaseUnits - physicalBaseUnits);

  // Exclude recoverable input GST from inventory acquisition cost
  const capitalizableCostPoolPaise = taxCreditEligible
    ? netPayableExGstPaise
    : netPayableExGstPaise + totalInputGstPaise;

  let batchTotalCostPaise = 0;
  let shortageClaimPaise = 0;

  if (physicalBaseUnits === 0) {
    batchTotalCostPaise = 0;
    shortageClaimPaise = shortagePolicy === 'CLAIMABLE_SHORTAGE' ? capitalizableCostPoolPaise : 0;
  } else if (shortageBaseUnits > 0 && shortagePolicy === 'CLAIMABLE_SHORTAGE' && expectedBaseUnits > 0) {
    // Expected-unit basis: missing strips become a supplier credit claim rather than inflating unit cost
    batchTotalCostPaise = Math.round((capitalizableCostPoolPaise * physicalBaseUnits) / expectedBaseUnits);
    shortageClaimPaise = Math.max(0, capitalizableCostPoolPaise - batchTotalCostPaise);
  } else {
    // Full received or business-absorbed shortage: allocate net cost across physically received units
    batchTotalCostPaise = capitalizableCostPoolPaise;
    shortageClaimPaise = 0;
  }

  const unitCostBasePaise = physicalBaseUnits > 0
    ? Math.floor(batchTotalCostPaise / physicalBaseUnits)
    : 0;
  const costRemainderPaise = physicalBaseUnits > 0
    ? batchTotalCostPaise % physicalBaseUnits
    : 0;
  const packCostPaise = physicalBaseUnits > 0
    ? Math.round((batchTotalCostPaise * safeUnitsPerPack) / physicalBaseUnits)
    : 0;

  const billGrossTotalPaise = netPayableExGstPaise + totalInputGstPaise;

  return {
    paidPacks: safePaidPacks,
    freeBonusPacks: safeFreePacks,
    expectedTotalPacks,
    physicalPacksReceived: safePhysicalPacks,
    expectedBaseUnits,
    paidBaseUnits,
    freeBonusBaseUnits,
    physicalBaseUnits,
    shortageBaseUnits,
    shortagePolicy,
    grossPayableExGstPaise,
    discountPaise,
    netPayableExGstPaise,
    totalInputGstPaise,
    inputCgstPaise,
    inputSgstPaise,
    inputIgstPaise,
    billGrossTotalPaise,
    capitalizableCostPoolPaise,
    batchTotalCostPaise,
    shortageClaimPaise,
    unitCostBasePaise,
    costRemainderPaise,
    packCostPaise,
  };
}

/**
 * Minimal RFC-4180 compliant CSV parser (handles quoted commas and CRLF/LF).
 */
function parseCsvRows(csvText = '') {
  const lines = String(csvText || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .filter((l) => l.trim().length > 0);

  if (lines.length === 0) return { headers: [], rows: [] };

  const parseLine = (line) => {
    const out = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === ',' && !inQuotes) {
        out.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    out.push(cur.trim());
    return out;
  };

  const headers = parseLine(lines[0]);
  const rows = [];
  for (let idx = 1; idx < lines.length; idx += 1) {
    const vals = parseLine(lines[idx]);
    const record = {};
    headers.forEach((h, colIdx) => {
      record[h] = vals[colIdx] !== undefined ? vals[colIdx] : '';
    });
    rows.push({ rowNumber: idx + 1, raw: record });
  }
  return { headers, rows };
}

function normalizeSupplierKey(supplierId) {
  return supplierId ? String(supplierId).trim().toUpperCase() : 'DEFAULT';
}

function normalizeExternalKey(code, name) {
  const primary = String(code || '').trim() || String(name || '').trim();
  return primary.toUpperCase();
}

function parseExpiryDateFlexible(raw) {
  const str = String(raw || '').trim();
  if (!str) return null;
  // Support MM/YY or MM/YYYY (last day of expiry month)
  const mmYy = str.match(/^(\d{1,2})\/(\d{2}|\d{4})$/);
  if (mmYy) {
    const month = parseInt(mmYy[1], 10);
    const year = mmYy[2].length === 2 ? 2000 + parseInt(mmYy[2], 10) : parseInt(mmYy[2], 10);
    if (month >= 1 && month <= 12) {
      return new Date(Date.UTC(year, month, 0, 23, 59, 59));
    }
  }
  const dt = new Date(str);
  return Number.isNaN(dt.getTime()) ? null : dt;
}

/**
 * Preview a supplier CSV invoice and auto-resolve products via reusable SupplierCatalogMapping.
 */
async function previewSupplierCsv({
  tenantId,
  supplierId = null,
  csvText,
  columnMap = {},
  taxCreditEligible = true,
  isInterState = false,
}) {
  const { headers, rows } = parseCsvRows(csvText);
  if (rows.length === 0) {
    const err = new Error('CSV contains no data rows');
    err.statusCode = 400;
    throw err;
  }

  const supplierKey = normalizeSupplierKey(supplierId);
  const [mappings, items] = await Promise.all([
    SupplierCatalogMapping.find({
      tenantId,
      supplierKey: { $in: [supplierKey, 'DEFAULT'] },
    }).lean(),
    Item.find({ tenantId, isDeleted: { $ne: true } })
      .select('name sku barcode verticalData mrpPaise taxRate taxProfiles')
      .lean(),
  ]);

  const mappingByCode = new Map();
  // Prefer supplier-specific mapping over DEFAULT
  for (const m of mappings) {
    if (m.supplierKey === 'DEFAULT') mappingByCode.set(m.externalCodeKey, m);
  }
  for (const m of mappings) {
    if (m.supplierKey === supplierKey) mappingByCode.set(m.externalCodeKey, m);
  }

  const itemById = new Map(items.map((i) => [String(i._id), i]));
  const itemBySku = new Map(
    items.filter((i) => i.sku).map((i) => [i.sku.trim().toUpperCase(), i])
  );
  const itemByBarcode = new Map(
    items.filter((i) => i.barcode).map((i) => [i.barcode.trim().toUpperCase(), i])
  );
  const itemByName = new Map(
    items.map((i) => [i.name.trim().toUpperCase(), i])
  );

  const pick = (raw, key, fallbacks = []) => {
    const mappedCol = columnMap[key];
    if (mappedCol && raw[mappedCol] !== undefined) return raw[mappedCol];
    for (const f of [key, ...fallbacks]) {
      const hit = Object.keys(raw).find((h) => h.toLowerCase() === f.toLowerCase());
      if (hit && raw[hit] !== undefined) return raw[hit];
    }
    return '';
  };

  const now = new Date();
  const previewRows = rows.map(({ rowNumber, raw }) => {
    const externalSku = String(pick(raw, 'externalSku', ['supplier_sku', 'item_code', 'sku', 'code'])).trim();
    const externalName = String(pick(raw, 'externalName', ['item_name', 'medicine', 'product', 'description'])).trim();
    const externalKey = normalizeExternalKey(externalSku, externalName);

    const savedMapping = externalKey ? mappingByCode.get(externalKey) : null;
    let matchedItem = savedMapping ? itemById.get(String(savedMapping.productId)) : null;
    let mappingSource = matchedItem ? 'SUPPLIER_MAPPING' : null;

    if (!matchedItem && externalSku) {
      matchedItem = itemBySku.get(externalSku.toUpperCase()) || itemByBarcode.get(externalSku.toUpperCase());
      if (matchedItem) mappingSource = 'SKU_EXACT';
    }
    if (!matchedItem && externalName) {
      matchedItem = itemByName.get(externalName.toUpperCase());
      if (matchedItem) mappingSource = 'NAME_EXACT';
    }

    const batchNumber = String(pick(raw, 'batchNumber', ['batch', 'lot', 'lot_number'])).trim().toUpperCase();
    const expiryDate = parseExpiryDateFlexible(pick(raw, 'expiryDate', ['expiry', 'exp_date', 'exp']));
    const paidPacks = Math.max(0, Math.trunc(Number(pick(raw, 'paidPacks', ['invoiced_qty', 'billed_qty', 'qty', 'quantity'])) || 0));
    const freeBonusPacks = Math.max(0, Math.trunc(Number(pick(raw, 'freeBonusPacks', ['free', 'free_qty', 'bonus'])) || 0));
    const physicalRaw = pick(raw, 'physicalPacksReceived', ['physical_qty', 'received_qty', 'phys_qty']);
    const physicalPacksReceived = physicalRaw !== ''
      ? Math.max(0, Math.trunc(Number(physicalRaw) || 0))
      : paidPacks + freeBonusPacks;

    const mrpRupees = Number(pick(raw, 'mrp', ['mrp_per_pack']) || 0);
    const rateRupees = Number(pick(raw, 'rate', ['cost', 'purchase_rate', 'pts']) || 0);
    const discountPct = Number(pick(raw, 'purchaseDiscountPercent', ['discount', 'disc_pct']) || 0);
    const gstPct = Number(pick(raw, 'gstRatePercent', ['gst', 'tax_rate']) || matchedItem?.taxRate || 0);
    const shelfBin = String(pick(raw, 'shelfBin', ['rack', 'bin', 'shelf'])).trim();

    const unitsPerPack = savedMapping?.unitsPerPackOverride || matchedItem?.verticalData?.unitsPerPack || 1;
    const packsPerBox = savedMapping?.packsPerBoxOverride || matchedItem?.verticalData?.packsPerBox || 1;

    const costEval = calculateSupplierPurchaseCost({
      paidPacks,
      freeBonusPacks,
      physicalPacksReceived,
      unitsPerPack,
      billedRateExGstPaisePerPack: Math.round(rateRupees * 100),
      purchaseDiscountPercent: discountPct,
      gstRatePercent: gstPct,
      isInterState,
      taxCreditEligible,
      shortagePolicy: 'CLAIMABLE_SHORTAGE',
    });

    const issues = [];
    if (!matchedItem) issues.push('NEEDS_MAPPING');
    if (!batchNumber) issues.push('MISSING_BATCH');
    if (!expiryDate || expiryDate <= now) issues.push('INVALID_EXPIRY');
    if (costEval.shortageBaseUnits > 0) issues.push('SHORTAGE_DETECTED');

    return {
      rowNumber,
      externalSku,
      externalName,
      externalKey,
      mappingSource,
      productId: matchedItem?._id || null,
      productName: matchedItem?.name || null,
      unitsPerPack,
      packsPerBox,
      batchNumber,
      expiryDate: expiryDate ? expiryDate.toISOString() : null,
      shelfBin,
      mrpPaise: mrpRupees > 0 ? Math.round(mrpRupees * 100) : (matchedItem?.mrpPaise || 0),
      rateExGstPaisePerPack: Math.round(rateRupees * 100),
      purchaseDiscountPercent: discountPct,
      gstRatePercent: gstPct,
      costBreakdown: costEval,
      issues,
      status: issues.includes('NEEDS_MAPPING')
        ? 'NEEDS_MAPPING'
        : issues.includes('MISSING_BATCH') || issues.includes('INVALID_EXPIRY')
        ? 'ERROR'
        : issues.includes('SHORTAGE_DETECTED')
        ? 'SHORTAGE_DETECTED'
        : 'READY',
    };
  });

  return { headers, supplierKey, totalRows: previewRows.length, rows: previewRows };
}

/**
 * Commit a reviewed supplier CSV / purchase invoice receipt atomically:
 * - Enforces supplier + vendorInvoiceNumber duplicate check
 * - Persists reusable SupplierCatalogMapping entries
 * - Creates InventoryLot (with ex-GST cost, free bonus dilution, pack state, remainder) + StockLedger IN
 * - Creates VendorBill (payable, due date, input GST, shortage claim) + ImportHistory
 */
async function commitSupplierInvoiceImport({
  tenantId,
  userId,
  userRole,
  payload,
  session: externalSession = null,
}) {
  const {
    supplierId,
    vendorInvoiceNumber,
    vendorInvoiceDate = new Date(),
    dueDate = null,
    supplierGstin = '',
    warehouseId = null,
    locationId = null,
    fileName = 'supplier-invoice.csv',
    isInterState = false,
    taxCreditEligible = true,
    saveMappings = true,
    rows = [],
  } = payload;

  if (!supplierId || !vendorInvoiceNumber || !Array.isArray(rows) || rows.length === 0) {
    const err = new Error('supplierId, vendorInvoiceNumber, and at least one confirmed row are required');
    err.statusCode = 400;
    throw err;
  }

  const normalizedInvNo = String(vendorInvoiceNumber).trim().toUpperCase();
  const invDate = new Date(vendorInvoiceDate);
  const resolvedDueDate = dueDate ? new Date(dueDate) : new Date(invDate.getTime() + 30 * 86400000);
  const supplierKey = normalizeSupplierKey(supplierId);

  const runTx = async (session) => {
    // Duplicate supplier invoice prevention (independent of Idempotency-Key)
    const duplicate = await VendorBill.findOne({
      tenantId,
      supplierId,
      vendorInvoiceNumberNormalized: normalizedInvNo,
      status: { $ne: 'CANCELLED' },
    }).session(session);

    if (duplicate) {
      const err = new Error(`Duplicate supplier invoice "${vendorInvoiceNumber}" already posted as ${duplicate.billNumber}`);
      err.statusCode = 409;
      err.code = 'DUPLICATE_SUPPLIER_INVOICE';
      throw err;
    }

    const now = new Date();
    const createdLotIds = [];
    const billItems = [];
    let totalTaxablePaise = 0;
    let totalCgstPaise = 0;
    let totalSgstPaise = 0;
    let totalIgstPaise = 0;
    let totalShortageClaimPaise = 0;
    let totalVarianceUnits = 0;

    const billNumber = `VB-${now.toISOString().slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    const importNumber = `IMP-${now.toISOString().slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    const billId = new mongoose.Types.ObjectId();
    const importId = new mongoose.Types.ObjectId();

    for (const row of rows) {
      const {
        productId,
        batchNumber,
        expiryDate,
        paidPacks = 0,
        freeBonusPacks = 0,
        physicalPacksReceived = 0,
        mrpPaise = 0,
        rateExGstPaisePerPack = 0,
        purchaseDiscountPercent = 0,
        gstRatePercent = 0,
        shortagePolicy = 'CLAIMABLE_SHORTAGE',
        shelfBin = '',
        externalSku = '',
        externalName = '',
      } = row;

      const parsedExpiry = new Date(expiryDate);
      if (!productId || !batchNumber || Number.isNaN(parsedExpiry.getTime()) || parsedExpiry <= now) {
        const err = new Error(`Invalid product, batchNumber, or future expiryDate on batch "${batchNumber}"`);
        err.statusCode = 400;
        throw err;
      }

      const item = await Item.findOne({ _id: productId, tenantId }).session(session);
      if (!item) {
        const err = new Error(`Product ${productId} not found in tenant catalog`);
        err.statusCode = 404;
        throw err;
      }

      const unitsPerPack = Math.max(1, Math.trunc(Number(row.unitsPerPack || item.verticalData?.unitsPerPack || 1)));
      const packsPerBox = Math.max(1, Math.trunc(Number(row.packsPerBox || item.verticalData?.packsPerBox || 1)));

      const costEval = calculateSupplierPurchaseCost({
        paidPacks,
        freeBonusPacks,
        physicalPacksReceived,
        unitsPerPack,
        billedRateExGstPaisePerPack: rateExGstPaisePerPack,
        purchaseDiscountPercent,
        gstRatePercent,
        isInterState,
        taxCreditEligible,
        shortagePolicy,
      });

      if (costEval.physicalBaseUnits < 1) {
        const err = new Error(`Physical received base units must be >= 1 for batch "${batchNumber}"`);
        err.statusCode = 400;
        throw err;
      }

      // Persist reusable supplier mapping
      const extKey = normalizeExternalKey(externalSku, externalName);
      if (saveMappings && extKey) {
        await SupplierCatalogMapping.findOneAndUpdate(
          { tenantId, supplierKey, externalCodeKey: extKey },
          {
            $set: {
              supplierId,
              externalSku,
              externalName,
              productId: item._id,
              unitsPerPackOverride: unitsPerPack,
              packsPerBoxOverride: packsPerBox,
              lastMrpPaise: mrpPaise,
              lastCostPaise: costEval.packCostPaise,
              createdBy: userId,
            },
          },
          { upsert: true, session }
        );
      }

      const sellablePackState = buildInitialPackState({
        boxes: 0,
        packs: costEval.physicalPacksReceived,
        looseUnits: 0,
      });

      const [lot] = await InventoryLot.create([{
        lotNumber: String(batchNumber).trim().toUpperCase(),
        productId: item._id,
        warehouseId: warehouseId || undefined,
        locationId: locationId || null,
        shelfBin,
        initialQty: costEval.physicalBaseUnits,
        remainingQty: costEval.physicalBaseUnits,
        physicalOnHandQty: costEval.physicalBaseUnits,
        reservedQty: 0,
        quarantinedQty: 0,
        expiredQty: 0,
        packsPerBox,
        unitsPerPack,
        sealedBoxes: sellablePackState.sealedBoxes,
        sealedPacks: sellablePackState.sealedPacks,
        looseUnitsAvailable: sellablePackState.looseUnits,
        sellablePackState,
        invoicedQty: costEval.expectedBaseUnits,
        freeBonusQty: costEval.freeBonusBaseUnits,
        shortageQty: costEval.shortageBaseUnits,
        shortagePolicy,
        mrpPaise: mrpPaise || item.mrpPaise || 0,
        costPaise: costEval.packCostPaise,
        batchTotalCostPaise: costEval.batchTotalCostPaise,
        costRemainderPaise: costEval.costRemainderPaise,
        expiryDate: parsedExpiry,
        supplierId,
        vendorBillId: billId,
        importHistoryId: importId,
        status: 'ACTIVE',
        phase2MigratedAt: now,
        notes: costEval.shortageBaseUnits > 0
          ? `Supplier Inv ${vendorInvoiceNumber}: ${costEval.shortageBaseUnits} base-unit shortage (${shortagePolicy})`
          : `Supplier Inv ${vendorInvoiceNumber}`,
        tenantId,
      }], { session });
      assertLotInvariants(lot);
      createdLotIds.push(lot._id);

      await StockLedger.create([{
        productId: item._id,
        warehouseId: warehouseId || undefined,
        locationId: locationId || null,
        type: 'IN',
        quantity: costEval.physicalBaseUnits,
        lotAllocations: [{
          lotId: lot._id,
          lotNumber: lot.lotNumber,
          quantity: costEval.physicalBaseUnits,
          expiryDate: lot.expiryDate,
        }],
        transactionDetails: {
          transactionId: `VINV-${normalizedInvNo}`,
          transactionDate: invDate,
        },
        notes: `Batch received via ${billNumber} (paid packs: ${paidPacks}, free packs: ${freeBonusPacks})`,
        createdBy: userId,
        role: userRole,
        tenantId,
      }], { session });

      totalTaxablePaise += costEval.netPayableExGstPaise;
      totalCgstPaise += costEval.inputCgstPaise;
      totalSgstPaise += costEval.inputSgstPaise;
      totalIgstPaise += costEval.inputIgstPaise;
      totalShortageClaimPaise += costEval.shortageClaimPaise;
      totalVarianceUnits += costEval.shortageBaseUnits;

      billItems.push({
        productId: item._id,
        name: item.name,
        sku: item.sku || '',
        hsnCode: item.hsn || '3004',
        quantityBilled: Math.max(1, costEval.paidPacks),
        unitPriceBilled: rateExGstPaisePerPack / 100,
        taxableAmount: costEval.netPayableExGstPaise / 100,
        gstRate: gstRatePercent,
        taxAmount: costEval.totalInputGstPaise / 100,
        total: costEval.billGrossTotalPaise / 100,
        freeBonusQty: costEval.freeBonusBaseUnits,
        physicalQtyReceived: costEval.physicalBaseUnits,
        shortageQty: costEval.shortageBaseUnits,
        purchaseDiscountPercent,
        batchNumber: lot.lotNumber,
        lotId: lot._id,
        costPaise: costEval.batchTotalCostPaise,
        inputGstPaise: costEval.totalInputGstPaise,
        shortagePolicy,
      });
    }

    const totalTaxPaise = totalCgstPaise + totalSgstPaise + totalIgstPaise;
    const grandTotalPaise = totalTaxablePaise + totalTaxPaise;

    const [vendorBill] = await VendorBill.create([{
      _id: billId,
      billNumber,
      vendorInvoiceNumber: vendorInvoiceNumber.trim(),
      vendorInvoiceNumberNormalized: normalizedInvNo,
      supplierGstin,
      supplierInvoiceDate: invDate,
      supplierId,
      importHistoryId: importId,
      shortageClaimStatus: totalShortageClaimPaise > 0 ? 'CLAIMED' : 'NONE',
      shortageClaimPaise: totalShortageClaimPaise,
      billDate: invDate,
      dueDate: resolvedDueDate,
      items: billItems,
      financialSummary: {
        taxableAmount: totalTaxablePaise / 100,
        cgst: totalCgstPaise / 100,
        sgst: totalSgstPaise / 100,
        igst: totalIgstPaise / 100,
        totalTax: totalTaxPaise / 100,
        roundOff: 0,
        grandTotal: grandTotalPaise / 100,
        amountPaid: 0,
        amountDue: grandTotalPaise / 100,
        isInterState,
      },
      matchingEngine: {
        status: totalVarianceUnits > 0 ? 'QUANTITY_VARIANCE' : 'PERFECT_MATCH',
        quantityVarianceUnits: totalVarianceUnits,
      },
      status: totalVarianceUnits > 0 ? 'UNDER_REVIEW' : 'APPROVED',
      createdBy: userId,
      tenantId,
    }], { session });

    const [importRecord] = await ImportHistory.create([{
      _id: importId,
      importNumber,
      tenantId,
      entityType: 'STOCK_IN',
      originalFileName: fileName,
      totalRows: rows.length,
      successCount: createdLotIds.length,
      errorCount: 0,
      importedRecordIds: createdLotIds,
      linkedVendorBillId: vendorBill._id,
      status: 'COMPLETED',
      notes: `Supplier Invoice ${vendorInvoiceNumber} -> ${billNumber}`,
      createdBy: userId,
    }], { session });

    return { vendorBill, importRecord, lotIds: createdLotIds };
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
 * Day-1 Opening-Stock Migration preserving explicit physical sealedBoxes, sealedPacks, and looseUnits.
 */
async function importOpeningStock({ tenantId, userId, userRole, fileName = 'opening-stock.csv', rows = [], session: externalSession = null }) {
  if (!Array.isArray(rows) || rows.length === 0) {
    const err = new Error('At least one opening-stock row is required');
    err.statusCode = 400;
    throw err;
  }

  const runTx = async (session) => {
    const now = new Date();
    const createdLotIds = [];
    const importNumber = `OPEN-${now.toISOString().slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

    for (const row of rows) {
      const {
        productId,
        lotNumber,
        expiryDate,
        sealedBoxes = 0,
        sealedPacks = 0,
        looseUnitsAvailable = 0,
        mrpPaise = 0,
        costPaise = 0,
        warehouseId = null,
        locationId = null,
        shelfBin = '',
      } = row;

      const parsedExpiry = new Date(expiryDate);
      if (!productId || !lotNumber || Number.isNaN(parsedExpiry.getTime()) || parsedExpiry <= now) {
        const err = new Error(`Valid productId, lotNumber, and future expiryDate required for "${lotNumber}"`);
        err.statusCode = 400;
        throw err;
      }

      const item = await Item.findOne({ _id: productId, tenantId }).session(session);
      if (!item) {
        const err = new Error(`Product ${productId} not found`);
        err.statusCode = 404;
        throw err;
      }

      const unitsPerPack = Math.max(1, Math.trunc(Number(row.unitsPerPack || item.verticalData?.unitsPerPack || 1)));
      const packsPerBox = Math.max(1, Math.trunc(Number(row.packsPerBox || item.verticalData?.packsPerBox || 1)));

      const sellablePackState = buildInitialPackState({
        boxes: sealedBoxes,
        packs: sealedPacks,
        looseUnits: looseUnitsAvailable,
      });

      const totalBaseUnits =
        sellablePackState.sealedBoxes * packsPerBox * unitsPerPack +
        sellablePackState.sealedPacks * unitsPerPack +
        sellablePackState.looseUnits;

      if (totalBaseUnits < 1) {
        const err = new Error(`Opening stock total base units must be >= 1 for "${lotNumber}"`);
        err.statusCode = 400;
        throw err;
      }

      const unitCostBasePaise = Math.floor(Math.trunc(Number(costPaise) || 0) / unitsPerPack);
      const batchTotalCostPaise = unitCostBasePaise * totalBaseUnits;

      const [lot] = await InventoryLot.create([{
        lotNumber: String(lotNumber).trim().toUpperCase(),
        productId: item._id,
        warehouseId: warehouseId || undefined,
        locationId: locationId || null,
        shelfBin,
        initialQty: totalBaseUnits,
        remainingQty: totalBaseUnits,
        physicalOnHandQty: totalBaseUnits,
        reservedQty: 0,
        quarantinedQty: 0,
        expiredQty: 0,
        packsPerBox,
        unitsPerPack,
        sealedBoxes: sellablePackState.sealedBoxes,
        sealedPacks: sellablePackState.sealedPacks,
        looseUnitsAvailable: sellablePackState.looseUnits,
        sellablePackState,
        invoicedQty: totalBaseUnits,
        shortageQty: 0,
        mrpPaise: mrpPaise || item.mrpPaise || 0,
        costPaise: Math.trunc(Number(costPaise) || 0),
        batchTotalCostPaise,
        expiryDate: parsedExpiry,
        status: 'ACTIVE',
        phase2MigratedAt: now,
        notes: `Opening Stock Migration (${importNumber})`,
        tenantId,
      }], { session });
      assertLotInvariants(lot);
      createdLotIds.push(lot._id);

      await StockLedger.create([{
        productId: item._id,
        warehouseId: warehouseId || undefined,
        locationId: locationId || null,
        type: 'IN',
        quantity: totalBaseUnits,
        lotAllocations: [{
          lotId: lot._id,
          lotNumber: lot.lotNumber,
          quantity: totalBaseUnits,
          expiryDate: lot.expiryDate,
        }],
        transactionDetails: {
          transactionId: importNumber,
          transactionDate: now,
        },
        notes: 'Opening stock migration',
        createdBy: userId,
        role: userRole,
        tenantId,
      }], { session });
    }

    const [importRecord] = await ImportHistory.create([{
      importNumber,
      tenantId,
      entityType: 'STOCK_IN',
      originalFileName: fileName,
      totalRows: rows.length,
      successCount: createdLotIds.length,
      errorCount: 0,
      importedRecordIds: createdLotIds,
      status: 'COMPLETED',
      notes: 'Day-1 Opening Stock Migration',
      createdBy: userId,
    }], { session });

    return { importRecord, lotIds: createdLotIds };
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
 * Safe Compensating Rollback for STOCK_IN imports.
 * Rejects rollback if ANY downstream sale, return, reservation, transfer, adjustment, or bill payment occurred
 * — even if a sale + return brought remainingQty back to initialQty!
 */
async function rollbackStockInImport({ tenantId, importId, userId, session: externalSession = null }) {
  const runTx = async (session) => {
    const importRecord = await ImportHistory.findOne({ _id: importId, tenantId }).session(session);
    if (!importRecord) {
      const err = new Error('Import record not found');
      err.statusCode = 404;
      throw err;
    }
    if (importRecord.isRolledBack) {
      const err = new Error('This import batch has already been rolled back.');
      err.statusCode = 400;
      throw err;
    }
    if (importRecord.entityType !== 'STOCK_IN') {
      const err = new Error(`Expected STOCK_IN import record, found ${importRecord.entityType}`);
      err.statusCode = 400;
      throw err;
    }

    const lotIds = importRecord.importedRecordIds || [];
    if (lotIds.length > 0) {
      const lots = await InventoryLot.find({ _id: { $in: lotIds }, tenantId }).session(session);
      for (const lot of lots) {
        if (
          lot.remainingQty !== lot.initialQty ||
          (lot.reservedQty || 0) > 0 ||
          (lot.quarantinedQty || 0) > 0 ||
          (lot.expiredQty || 0) > 0
        ) {
          const err = new Error(`Cannot rollback: lot "${lot.lotNumber}" quantities have changed since import.`);
          err.statusCode = 409;
          throw err;
        }
      }

      // Check full StockLedger history for ANY downstream movement (blocks even if sale + return restored qty)
      const [downstreamLedgers, allLedgers, rmaCount, resvCount] = await Promise.all([
        StockLedger.countDocuments({
          tenantId,
          'lotAllocations.lotId': { $in: lotIds },
          type: { $in: ['OUT', 'TRANSFER_OUT', 'TRANSFER_IN', 'ADJUSTMENT_IN', 'ADJUSTMENT_OUT'] },
        }).session(session),
        StockLedger.countDocuments({
          tenantId,
          'lotAllocations.lotId': { $in: lotIds },
        }).session(session),
        RMA.countDocuments({
          tenantId,
          'items.lotId': { $in: lotIds },
        }).session(session),
        StockReservation.countDocuments({
          tenantId,
          lotId: { $in: lotIds },
        }).session(session),
      ]);

      if (downstreamLedgers > 0 || allLedgers > lots.length || rmaCount > 0 || resvCount > 0) {
        const err = new Error('Cannot rollback import: downstream sales, returns, transfers, or reservations exist on imported lots.');
        err.statusCode = 409;
        throw err;
      }

      if (importRecord.linkedVendorBillId) {
        const bill = await VendorBill.findOne({ _id: importRecord.linkedVendorBillId, tenantId }).session(session);
        if (bill) {
          if ((bill.financialSummary?.amountPaid || 0) > 0 || (bill.payments?.length || 0) > 0) {
            const err = new Error(`Cannot rollback: VendorBill "${bill.billNumber}" already has payments recorded.`);
            err.statusCode = 409;
            throw err;
          }
          bill.status = 'CANCELLED';
          bill.financialSummary.amountDue = 0;
          await bill.save({ session });
        }
      }

      for (const lot of lots) {
        lot.sellablePackState = { sealedBoxes: 0, sealedPacks: 0, looseUnits: 0 };
        lot.status = 'BLOCKED';
        lot.blockedReason = `Import ${importRecord.importNumber} rolled back`;
        lot.blockedAt = new Date();
        lot.blockedBy = userId;
        syncLotBuckets(lot);
        assertLotInvariants(lot);
        await lot.save({ session });

        await StockLedger.create([{
          productId: lot.productId,
          warehouseId: lot.warehouseId || undefined,
          locationId: lot.locationId || null,
          type: 'ADJUSTMENT_OUT',
          reasonCode: 'CORRECTION',
          quantity: lot.initialQty,
          lotAllocations: [{
            lotId: lot._id,
            lotNumber: lot.lotNumber,
            quantity: lot.initialQty,
            expiryDate: lot.expiryDate,
          }],
          notes: `Compensating rollback for import ${importRecord.importNumber}`,
          createdBy: userId,
          tenantId,
        }], { session });
      }
    }

    importRecord.isRolledBack = true;
    importRecord.rolledBackAt = new Date();
    importRecord.rolledBackBy = userId;
    importRecord.status = 'ROLLED_BACK';
    await importRecord.save({ session });

    return { rolledBackCount: lotIds.length, importRecord };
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
 * Match OCR-extracted supplier invoice lines against the tenant Item catalog
 * and stage validated rows ready for commitSupplierInvoiceImport.
 */
async function previewOcrSupplierBill({ tenantId, supplierId = null, extractedLines = [] }) {
  const items = await Item.find({ tenantId, isActive: { $ne: false } })
    .select('_id name sku barcode taxRate mrp mrpPaise verticalData')
    .lean();
  const mappings = supplierId
    ? await SupplierCatalogMapping.find({ tenantId, supplierId }).lean()
    : [];
  const mappingByCode = new Map(mappings.map((m) => [String(m.supplierSku || '').toUpperCase(), String(m.productId)]));
  const itemById = new Map(items.map((i) => [String(i._id), i]));

  const rows = [];
  for (let idx = 0; idx < extractedLines.length; idx++) {
    const raw = extractedLines[idx] || {};
    const name = String(raw.name || raw.description || '').trim();
    const code = String(raw.sku || raw.supplierSku || raw.barcode || '').trim().toUpperCase();
    const mappedId = code ? mappingByCode.get(code) : null;
    const matchedItem = (mappedId && itemById.get(mappedId)) || items.find((it) =>
      (code && (it.sku?.toUpperCase() === code || it.barcode === code)) ||
      (name && it.name.toLowerCase() === name.toLowerCase()) ||
      (name && it.name.toLowerCase().includes(name.toLowerCase()))
    ) || null;

    const paidPacks = Math.max(0, Math.trunc(Number(raw.paidPacks ?? raw.quantity ?? 0)));
    const freeBonusPacks = Math.max(0, Math.trunc(Number(raw.freeBonusPacks ?? raw.freeQty ?? 0)));
    const billedRateExGstPaisePerPack = Math.round((Number(raw.rate ?? raw.unitPrice ?? 0)) * 100);
    const expiryDate = raw.expiryDate ? parseExpiryDateFlexible(raw.expiryDate) : null;

    rows.push({
      rowNumber: idx + 1,
      rawName: name,
      matchedProductId: matchedItem?._id || null,
      matchedProductName: matchedItem?.name || null,
      lotNumber: String(raw.lotNumber || raw.batch || '').trim(),
      expiryDate,
      paidPacks,
      freeBonusPacks,
      physicalPacksReceived: paidPacks + freeBonusPacks,
      billedRateExGstPaisePerPack,
      mrpPaise: raw.mrp != null ? Math.round(Number(raw.mrp) * 100) : (matchedItem?.mrpPaise || 0),
      gstRatePercent: Number(raw.gstRatePercent ?? matchedItem?.taxRate ?? 12),
      ready: Boolean(matchedItem && raw.lotNumber && expiryDate && paidPacks > 0),
    });
  }

  return {
    totalRows: rows.length,
    matchedCount: rows.filter((r) => r.matchedProductId).length,
    readyCount: rows.filter((r) => r.ready).length,
    rows,
  };
}

module.exports = {
  calculateSupplierPurchaseCost,
  parseCsvRows,
  parseExpiryDateFlexible,
  previewSupplierCsv,
  previewOcrSupplierBill,
  commitSupplierInvoiceImport,
  importOpeningStock,
  rollbackStockInImport,
};
