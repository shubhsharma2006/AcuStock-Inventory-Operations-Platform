const { requireActions, creditChange, scope, warehouseFilter } = require('../middleware/businessActions');
const { scopedRows, requireInvoiceBranch } = require('../core/permissions/drawers');
const express = require('express');
const mongoose = require('mongoose');
const Item = require('../models/Item');
const InventoryLot = require('../models/InventoryLot');
const Invoice = require('../models/Invoice');
const ScheduleH1Register = require('../models/ScheduleH1Register');
const { requireAuth, requireTenantId, validateObjectId } = require('../middleware/auth');
const { requireModuleAccess } = require('../middleware/requireModuleAccess');
const { idempotency, commitMutation } = require('../middleware/idempotency');
const { receivePharmacyBatch, executeCounterCheckout } = require('../services/checkoutService');
const {
  getFiveBucketBatchSummary,
  quarantineLotStock,
  releaseQuarantinedLotStock,
  recallBatch,
  sweepExpiredLots,
  normalizePackConfig,
  getSellablePackState,
  availableContainers,
  unpackPhysicalState,
  syncLotBuckets,
  assertLotInvariants,
} = require('../services/lotBucketService');
const {
  previewSupplierCsv,
  previewOcrSupplierBill,
  commitSupplierInvoiceImport,
  importOpeningStock,
} = require('../services/pharmacyImportService');
const {
  executeCounterReturn,
  executeSupplierRtv,
} = require('../services/returnService');
const {
  openCashShift,
  recordShiftCashMovement,
  completeCreditNoteRefundPayout,
  closeCashShift,
  approveShiftVariance,
} = require('../services/cashShiftService');
const {
  getPharmacyMarginReport,
  getExpiryRiskReport,
  getDailyReconciliationReport,
} = require('../services/pharmacyReportsService');
const CashShift = require('../models/CashShift');
const Warehouse = require('../models/Warehouse');
const Company = require('../models/Company');
const SalesOrder = require('../models/SalesOrder');
const TradePriceRule = require('../models/TradePriceRule');
const {
  createTradeOrderDraft,
  confirmTradeOrder,
  pickTradeOrderBatches,
  dispatchTradeOrder,
  cancelTradeOrder,
} = require('../services/wholesaleService');
const {
  generateCounterReceiptPdf,
  generateTradeGstInvoicePdf,
} = require('../services/pdfGenerator');
const { validateVerticalItemData } = require('../config/verticalSchemas');
const Tenant = require('../models/Tenant');
const { logBusinessEvent } = require('../utils/auditHelper');
const logger = require('../utils/logger');
const { escapeRegex } = require('../utils/regex');

const router = express.Router();
router.use(requireTenantId);

function assignedLocations(user) {
  return user?.assignedWarehouses?.length ? user.assignedWarehouses : (user?.assignedWarehouseId ? [user.assignedWarehouseId] : []);
}

async function counterLocations(req) {
  const assigned = assignedLocations(req.user);
  const filter = { tenantId: req.tenantId, isActive: true };
  if (assigned.length) filter._id = { $in: assigned };
  return Warehouse.find(filter).select('name code').sort({ name: 1 }).lean();
}

router.post('/import/ocr-preview', requireAuth, requireModuleAccess('stock-in', 'FULL_ACCESS', 'pharmacy.batch.receive'), async (req, res) => {
  try {
    const { supplierId = null, extractedLines = [] } = req.body || {};
    if (!Array.isArray(extractedLines) || !extractedLines.length) {
      return res.status(400).json({ success: false, error: 'extractedLines array is required' });
    }
    const preview = await previewOcrSupplierBill({ tenantId: req.tenantId, supplierId, extractedLines });
    return res.json({ success: true, ...preview });
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message });
  }
});

router.get('/receiving/locations', requireAuth, requireModuleAccess('stock-in', 'READ_ONLY'), async (req,res,next) => {
  try {
    res.json({ locations: await counterLocations(req) });
  } catch (error) { next(error); }
});

async function validateReceiving(req, res, next) {
  try {
    const locations = await counterLocations(req);
    const allowed = new Set(locations.map(location => String(location._id)));
    const { warehouseId, rows } = req.body || {};
    const opening = req.path === '/import/opening-stock';
    if (opening && (!Array.isArray(rows) || !rows.length)) return res.sendStatus(400);
    const ids = opening ? rows.map(row => row?.warehouseId ?? warehouseId) : [warehouseId];
    if (warehouseId != null) ids.push(warehouseId);
    if (ids.some(id => !allowed.has(id))) {
      return res.status(403).json({error:'Select an active assigned warehouse for every row.'});
    }
    next();
  } catch (error) { next(error); }
}

router.get('/shifts/locations', requireAuth, requireModuleAccess('counter-billing', 'READ_ONLY'), async (req, res) => {
  try {
    const locations = await counterLocations(req);
    return res.json({ locations, required: Boolean(locations.length || assignedLocations(req.user).length) });
  } catch (err) {
    return res.status(500).json({ success: false, error: 'Unable to load counter locations' });
  }
});

/**
 * GET /api/pharmacy/catalog
 * Search medicines by name, SKU, or salt composition, with active non-expired FEFO batches.
 */
router.get('/catalog', requireAuth, requireModuleAccess('counter-billing', 'READ_ONLY'), async (req, res) => {
  try {
    const search = (req.query.search || '').toString().trim();
    const filter = { tenantId: req.tenantId, isActive: true };
    const posLookup = req.query.lookup === 'pos';
    const assigned = assignedLocations(req.user);
    const location = assigned.length ? { warehouseId: { $in: assigned } } : {};
    if (req.query.shiftId !== undefined) {
      if (!mongoose.isObjectIdOrHexString(req.query.shiftId)) {
        return res.status(400).json({ success: false, error: 'Invalid shift' });
      }
      const shift = await CashShift.findOne({
        _id: req.query.shiftId, openedBy: req.user._id, tenantId: req.tenantId, status: 'OPEN',
      }).select('warehouseId').lean();
      if (!shift) return res.status(409).json({ success: false, error: 'Select an open shift belonging to this cashier' });
      if (assigned.length && !assigned.some(id => String(id) === String(shift.warehouseId))) {
        return res.status(403).json({ success: false, error: 'Open a counter at an assigned location' });
      }
      if (shift.warehouseId) location.warehouseId = shift.warehouseId;
    }
    let exactProductId = null;
    let items = [];
    if (posLookup && search) {
      // Resolve identifiers before limiting text results. A barcode may also be another item's SKU.
      items = await Item.find({
        ...filter,
        $or: [{ barcode: search }, { sku: search.toUpperCase() }],
      }).sort({ name: 1, _id: 1 }).limit(40).lean();
      if (items.length === 1) exactProductId = items[0]._id;
    }
    if (!items.length) {
      if (search) {
        const pattern = { $regex: escapeRegex(search), $options: 'i' };
        filter.$or = [{ name: pattern }, { sku: pattern }, { barcode: search }, { 'verticalData.saltComposition': pattern }];
      }
      items = await Item.find(filter).sort({ name: 1, _id: 1 }).limit(40).lean();
    }
    const itemIds = items.map((i) => i._id);
    const now = new Date();

    const lots = await InventoryLot.find({
      ...location,
      tenantId: req.tenantId,
      productId: { $in: itemIds },
      status: 'ACTIVE',
      expiryDate: { $gt: now },
      remainingQty: { $gt: 0 },
    })
      .sort({ expiryDate: 1, _id: 1 })
      .lean();

    const lotsByProduct = new Map();
    for (const lot of lots) {
      const key = String(lot.productId);
      if (!lotsByProduct.has(key)) lotsByProduct.set(key, []);
      if (posLookup) {
        lot.availablePacks = availableContainers(lot, 'PACK');
      }
      lotsByProduct.get(key).push(lot);
    }

    const enriched = items.map((item) => ({
      ...item,
      activeLots: lotsByProduct.get(String(item._id)) || [],
    }));

    return res.json({ success: true, items: enriched, ...(posLookup && { exactProductId }) });
  } catch (err) {
    logger.error('Pharmacy catalog fetch error:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/pharmacy/items
 * Create a pharmacy medicine item validated against the vertical schema.
 */
router.post('/items', requireAuth, requireModuleAccess('products', 'FULL_ACCESS'), async (req, res) => {
  try {
    const tenant = await Tenant.findById(req.tenantId).select('businessProfile').lean();
    const profile = tenant?.businessProfile || 'PHARMACY_RETAIL';

    const { verticalData, ...coreFields } = req.body || {};
    const validation = validateVerticalItemData(profile, verticalData);
    if (!validation.valid) {
      return res.status(400).json({ success: false, errors: validation.errors });
    }

    const item = await Item.create({
      ...coreFields,
      trackingMode: 'BATCH',
      lotPolicy: { allocationStrategy: 'FEFO', ...(coreFields.lotPolicy || {}) },
      verticalData: validation.value,
      createdBy: req.user._id,
      tenantId: req.tenantId,
    });

    return res.status(201).json({ success: true, item });
  } catch (err) {
    logger.error('Create pharmacy item error:', err);
    return res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/pharmacy/receive-batch
 * Receive one batch line (in boxes/packs -> whole-number base units + shortage tracking).
 */
router.post('/receive-batch', requireAuth, requireModuleAccess('stock-in', 'FULL_ACCESS'), requireActions('inventory.stock.receive','pharmacy.batch.receive'), validateReceiving, idempotency(), async (req, res) => {
  try {
    const lot = await commitMutation(req, receivePharmacyBatch, {
      tenantId: req.tenantId,
      userId: req.user._id,
      userRole: req.userRole,
      payload: req.body || {},
    }, 201, 'lot');

    await logBusinessEvent({
      req,
      action: 'PHARMACY_BATCH_RECEIVED',
      entityType: 'InventoryLot',
      entityId: lot._id,
      changes: { lotNumber: lot.lotNumber, initialQty: lot.initialQty, shortageQty: lot.shortageQty },
    });

    return res.status(201).json({ success: true, lot });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/pharmacy/counter-bills
 * Idempotent, transactional Counter Billing checkout.
 */
router.post('/counter-bills', requireAuth, requireModuleAccess('counter-billing', 'FULL_ACCESS', 'pos.sale.create'), idempotency({ required: true, transactionalCheckout: true }), async (req, res, next) => {
  try {
    const { idempotentReplay, ...invoice } = await executeCounterCheckout({
      tenantId: req.tenantId,
      userId: req.user._id,
      userRole: req.userRole,
      checkoutRequest: req.checkoutRequest,
      mayVerifyPrescription: req.actions?.['pharmacy.prescription.verify'] === true,
      assignedWarehouseIds: assignedLocations(req.user),
      payload: req.body || {},
    });

    if (idempotentReplay) return res.status(201).json({ success: true, invoice, idempotentReplay });

    await logBusinessEvent({
      req,
      action: 'PHARMACY_COUNTER_BILL_ISSUED',
      entityType: 'Invoice',
      entityId: invoice._id,
      changes: { after: { invoiceNumber: invoice.invoiceNumber, grandTotalPaise: invoice.totalsPaise?.grandTotalPaise } },
    });

    return res.status(201).json({ success: true, invoice });
  } catch (err) {
    if (err.statusCode >= 400 && err.statusCode < 500) {
      res.locals.diagnosticError = err;
      return res.status(err.statusCode).json({ success: false, error: err.message });
    }
    return next(err);
  }
});

/**
 * GET /api/pharmacy/schedule-h1-register
 * View Schedule H1 statutory dispensing register.
 */
router.get('/schedule-h1-register', requireAuth, requireModuleAccess('schedule-h1-register', 'READ_ONLY'), requireActions('pharmacy.register.read'), async (req, res) => {
  try {
    const entries = await scopedRows(ScheduleH1Register, {tenantId:req.tenantId},
      assignedLocations(req.user), {sort:{dispensedAt:-1},limit:100});
    return res.json({ success: true, entries });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/pharmacy/batches/summary
 * 5-bucket inventory visibility: sellable, reserved, quarantined, expired, and IN_TRANSIT (via StockTransfer).
 */
router.get('/batches/summary', requireAuth, requireModuleAccess('lots', 'READ_ONLY'), async (req, res) => {
  try {
    const { warehouseId = null, productId = null } = req.query;
    const summary = await getFiveBucketBatchSummary({
      tenantId: req.tenantId,
      warehouseId: warehouseFilter(req, warehouseId),
      productId: productId || null,
    });
    return res.json({ success: true, ...summary });
  } catch (err) {
    logger.error('Pharmacy batch summary error:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/pharmacy/batches/:lotId/open-packs
 * Explicitly open sealed boxes -> sealed packs, or sealed packs -> loose tablets.
 */
router.post('/batches/:lotId/open-packs', requireAuth, requireModuleAccess('lots', 'FULL_ACCESS', 'pharmacy.batch.manage'), validateObjectId('lotId'), async (req, res) => {
  const session = await mongoose.startSession();
  try {
    let updatedLot;
    await session.withTransaction(async () => {
      const lot = await InventoryLot.findOne({ _id: req.params.lotId, tenantId: req.tenantId, ...scope(req) }).session(session);
      if (!lot) {
        const err = new Error('Lot not found');
        err.statusCode = 404;
        throw err;
      }
      if (lot.status !== 'ACTIVE' || (lot.expiryDate && new Date(lot.expiryDate) <= new Date())) {
        const err = new Error('Cannot unpack an expired, blocked, or recalled lot');
        err.statusCode = 409;
        throw err;
      }
      const config = normalizePackConfig(lot);
      const currentSellable = getSellablePackState(lot);
      const nextSellable = unpackPhysicalState(currentSellable, config, req.body || {});
      lot.sellablePackState = nextSellable;
      syncLotBuckets(lot);
      assertLotInvariants(lot);
      await lot.save({ session });
      updatedLot = lot;
    });
    return res.json({ success: true, lot: updatedLot });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ success: false, error: err.message });
  } finally {
    await session.endSession();
  }
});

/**
 * POST /api/pharmacy/batches/:lotId/quarantine
 * Quarantine partial or full sellable units without blocking healthy remaining stock unless requested.
 */
router.post('/batches/:lotId/quarantine', requireAuth, requireModuleAccess('lots', 'FULL_ACCESS', 'pharmacy.batch.manage'), validateObjectId('lotId'), async (req, res) => {
  try {
    const { qty = null, packBreakdown = null, reason = '', sourceType = 'MANUAL_QUARANTINE', blockWholeLot = false } = req.body || {};
    const result = await quarantineLotStock({
      location: scope(req),
      tenantId: req.tenantId,
      lotId: req.params.lotId,
      qty,
      packBreakdown,
      reason,
      sourceType,
      userId: req.user._id,
      blockWholeLot,
    });
    await logBusinessEvent({
      req,
      action: 'PHARMACY_BATCH_QUARANTINED',
      entityType: 'InventoryLot',
      entityId: result.lot._id,
      changes: { quarantinedUnits: result.baseUnits, blockWholeLot, reason },
    });
    return res.json({ success: true, lot: result.lot, quarantinedUnits: result.baseUnits });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/pharmacy/batches/:lotId/release
 * Release quarantined units back to sellable stock (only if non-expired and not recalled).
 */
router.post('/batches/:lotId/release', requireAuth, requireModuleAccess('lots', 'FULL_ACCESS', 'pharmacy.batch.manage'), validateObjectId('lotId'), async (req, res) => {
  try {
    const { qty = null, packBreakdown = null, reason = 'QC clearance approved' } = req.body || {};
    const result = await releaseQuarantinedLotStock({
      location: scope(req),
      tenantId: req.tenantId,
      lotId: req.params.lotId,
      qty,
      packBreakdown,
      reason,
      userId: req.user._id,
    });
    await logBusinessEvent({
      req,
      action: 'PHARMACY_BATCH_RELEASED',
      entityType: 'InventoryLot',
      entityId: result.lot._id,
      changes: { releasedUnits: result.baseUnits, reason },
    });
    return res.json({ success: true, lot: result.lot, releasedUnits: result.baseUnits });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/pharmacy/batches/:lotId/recall
 * Whole-batch recall moving remaining sellable stock to quarantine and setting RECALLED status.
 */
router.post('/batches/:lotId/recall', requireAuth, requireModuleAccess('lots', 'FULL_ACCESS', 'pharmacy.batch.recall'), validateObjectId('lotId'), async (req, res) => {
  try {
    const { recallRef = '', reason = 'Batch recall initiated' } = req.body || {};
    const result = await recallBatch({
      assignedWarehouseIds: assignedLocations(req.user),
      tenantId: req.tenantId,
      lotId: req.params.lotId,
      recallRef,
      reason,
      userId: req.user._id,
    });
    await logBusinessEvent({
      req,
      action: 'PHARMACY_BATCH_RECALLED',
      entityType: 'InventoryLot',
      entityId: result.lot._id,
      changes: { recallRef, recalledUnits: result.recalledUnits, reason },
    });
    return res.json({ success: true, lot: result.lot, recalledUnits: result.recalledUnits });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/pharmacy/batches/sweep-expired
 * Sweep past-expiry lots into expiredQty & EXPIRED status.
 */
router.post('/batches/sweep-expired', requireAuth, requireModuleAccess('lots', 'FULL_ACCESS', 'pharmacy.batch.manage'), async (req, res) => {
  try {
    const result = await sweepExpiredLots({
      location: scope(req), tenantId: req.tenantId });
    return res.json({ success: true, ...result });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/pharmacy/import/supplier-csv/preview
 * Parse supplier CSV and auto-resolve reusable mappings + shortages before posting.
 */
router.post('/import/supplier-csv/preview', requireAuth, requireModuleAccess('stock-in', 'READ_ONLY'), async (req, res) => {
  try {
    const { supplierId, csvText, columnMap, taxCreditEligible, isInterState } = req.body || {};
    const preview = await previewSupplierCsv({
      tenantId: req.tenantId, supplierId, csvText, columnMap, taxCreditEligible, isInterState,
    });
    return res.json({ success: true, ...preview });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/pharmacy/import/supplier-csv/commit
 * Commit reviewed supplier invoice receipt (VendorBill + InventoryLot + StockLedger + ImportHistory).
 */
router.post('/import/supplier-csv/commit', requireAuth, requireModuleAccess('stock-in', 'FULL_ACCESS'), requireActions('inventory.stock.receive','pharmacy.batch.receive'), validateReceiving, idempotency({ required: true }), async (req, res) => {
  try {
    const result = await commitMutation(req, commitSupplierInvoiceImport, {
      tenantId: req.tenantId,
      userId: req.user._id,
      userRole: req.userRole,
      payload: req.body || {},
    }, 201);
    await logBusinessEvent({
      req,
      action: 'PHARMACY_SUPPLIER_CSV_COMMITTED',
      entityType: 'VendorBill',
      entityId: result.vendorBill._id,
      changes: {
        billNumber: result.vendorBill.billNumber,
        vendorInvoiceNumber: result.vendorBill.vendorInvoiceNumber,
        lotsCreated: result.lotIds.length,
      },
    });
    return res.status(201).json({ success: true, ...result });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ success: false, error: err.message, code: err.code });
  }
});

/**
 * POST /api/pharmacy/import/opening-stock
 * Day-1 opening-stock migration preserving physical sealed boxes/strips/loose counts.
 */
router.post('/import/opening-stock', requireAuth, requireModuleAccess('stock-in', 'FULL_ACCESS'), requireActions('inventory.stock.receive','pharmacy.batch.receive'), validateReceiving, idempotency({ required: true }), async (req, res) => {
  try {
    const result = await commitMutation(req, importOpeningStock, {
      tenantId: req.tenantId,
      userId: req.user._id,
      userRole: req.userRole,
      fileName: req.body.fileName,
      rows: req.body.rows.map(row => ({ ...row, warehouseId: row.warehouseId ?? req.body.warehouseId })),
    }, 201);
    await logBusinessEvent({
      req,
      action: 'PHARMACY_OPENING_STOCK_IMPORTED',
      entityType: 'ImportHistory',
      entityId: result.importRecord._id,
      changes: { importNumber: result.importRecord.importNumber, lotsCreated: result.lotIds.length },
    });
    return res.status(201).json({ success: true, ...result });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/pharmacy/invoices/lookup
 * Lookup counter/trade bills by invoice number or patient phone for returns processing.
 */
router.get('/invoices/lookup', requireAuth, requireModuleAccess('rma', 'READ_ONLY'), async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    const filter = { tenantId: req.tenantId };
    if (q) {
      filter.$or = [
        { invoiceNumber: { $regex: q, $options: 'i' } },
        { 'customerMeta.patientPhone': { $regex: q, $options: 'i' } },
        { 'customerMeta.patientName': { $regex: q, $options: 'i' } },
      ];
    }
    const invoices = await scopedRows(Invoice, filter, assignedLocations(req.user), { sort: { invoiceDate: -1 }, limit: 20 });
    return res.json({ success: true, invoices });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/pharmacy/returns
 * Process counter/batch customer returns with pharmacist gate, atomic line lock, and GST component rounding.
 */
router.post('/returns', requireAuth, requireModuleAccess('rma', 'FULL_ACCESS', 'pos.return.create'), idempotency({ required: true }), async (req, res) => {
  try {
    const result = await commitMutation(req, executeCounterReturn, {
      assignedWarehouseIds: assignedLocations(req.user),
      tenantId: req.tenantId,
      user: req.user,
      userRole: req.userRole,
      payload: req.body || {},
    }, 201);
    await logBusinessEvent({
      req,
      action: 'PHARMACY_COUNTER_RETURN_ISSUED',
      entityType: 'CreditNote',
      entityId: result.creditNote._id,
      changes: {
        rmaNumber: result.rma.rmaNumber,
        creditNoteNumber: result.creditNote.creditNoteNumber,
        refundPaise: result.creditNote.totalsPaise?.grandTotalPaise,
      },
    });
    return res.status(201).json({ success: true, ...result });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ success: false, error: err.message, code: err.code });
  }
});

/**
 * POST /api/pharmacy/rtv
 * Supplier Return-to-Vendor from expired, quarantined, or sellable buckets.
 */
router.post('/rtv', requireAuth, requireModuleAccess('rma', 'FULL_ACCESS'), requireActions('pharmacy.batch.manage'), idempotency({ required: true }), async (req, res) => {
  try {
    const result = await commitMutation(req, executeSupplierRtv, {
      assignedWarehouseIds: assignedLocations(req.user),
      tenantId: req.tenantId,
      userId: req.user._id,
      userRole: req.userRole,
      payload: req.body || {},
    }, 201);
    await logBusinessEvent({
      req,
      action: 'PHARMACY_SUPPLIER_RTV',
      entityType: 'RMA',
      entityId: result.rtv._id,
      changes: { rmaNumber: result.rtv.rmaNumber, returnedBaseUnits: result.returnedBaseUnits },
    });
    return res.status(201).json({ success: true, ...result });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ success: false, error: err.message });
  }
});

/**
 * CashShift Lifecycle & Payout Decoupling Routes (2D)
 */
router.get('/shifts', requireAuth, requireModuleAccess('counter-billing', 'READ_ONLY'), async (req, res) => {
  try {
    const filter = { tenantId: req.tenantId };
    const assigned = assignedLocations(req.user);
    if (assigned.length) filter.warehouseId = { $in: assigned };
    if (req.userRole === 'USER' || req.query.mine === 'true') filter.openedBy = req.user._id;
    if (req.query.status) filter.status = String(req.query.status).toUpperCase();
    const shifts = await CashShift.find(filter).sort({ openedAt: -1 }).limit(50).lean();
    return res.json({ success: true, shifts });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/shifts/open', requireAuth, requireModuleAccess('counter-billing', 'FULL_ACCESS', 'pos.shift.open'), async (req, res) => {
  try {
    const locations = await counterLocations(req);
    const selected = req.body?.warehouseId || (locations.length === 1 ? locations[0]._id : null);
    if (selected && !locations.some(location => String(location._id) === String(selected))) {
      return res.status(403).json({ success: false, error: 'Counter location is unavailable to this cashier' });
    }
    if (!selected && (locations.length || assignedLocations(req.user).length)) {
      return res.status(400).json({ success: false, error: 'Select an active counter location' });
    }
    const shift = await openCashShift({
      counterCode: req.body?.counterCode,
      openingFloatPaise: req.body?.openingFloatPaise,
      warehouseId: selected,
      tenantId: req.tenantId,
      userId: req.user._id,

    });
    return res.status(201).json({ success: true, shift });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ success: false, error: err.message, code: err.code });
  }
});

router.post('/shifts/:shiftId/movement', requireAuth, requireModuleAccess('counter-billing', 'FULL_ACCESS', 'pos.cash.move'), validateObjectId('shiftId'), async (req, res) => {
  try {
    const shift = await recordShiftCashMovement({
      assignedWarehouseIds: assignedLocations(req.user),
      type: req.body?.type,
      amountPaise: req.body?.amountPaise,
      reason: req.body?.reason,
      tenantId: req.tenantId,
      shiftId: req.params.shiftId,
      userId: req.user._id,

    });
    return res.json({ success: true, shift });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ success: false, error: err.message, code: err.code });
  }
});

router.post('/shifts/:shiftId/close', requireAuth, requireModuleAccess('counter-billing', 'FULL_ACCESS', 'pos.shift.close'), validateObjectId('shiftId'), async (req, res) => {
  try {
    const result = await closeCashShift({
      assignedWarehouseIds: assignedLocations(req.user),
      countedCashPaise: req.body?.countedCashPaise,
      varianceNotes: req.body?.varianceNotes,
      tenantId: req.tenantId,
      shiftId: req.params.shiftId,
      userId: req.user._id,

    });
    return res.json({ success: true, ...result });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ success: false, error: err.message, code: err.code });
  }
});

router.post('/shifts/:shiftId/approve-variance', requireAuth, requireModuleAccess('reports', 'FULL_ACCESS', 'pos.variance.approve'), validateObjectId('shiftId'), async (req, res) => {
  try {
    const shift = await approveShiftVariance({
      assignedWarehouseIds: assignedLocations(req.user),
      tenantId: req.tenantId,
      shiftId: req.params.shiftId,
      adminUserId: req.user._id,
      notes: req.body?.notes || '',
    });
    return res.json({ success: true, shift });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ success: false, error: err.message });
  }
});

router.post('/credit-notes/:creditNoteId/payout', requireAuth, requireModuleAccess('rma', 'FULL_ACCESS', 'pos.refund.approve'), validateObjectId('creditNoteId'), idempotency({ required: true }), async (req, res) => {
  try {
    const creditNote = await commitMutation(req, completeCreditNoteRefundPayout, {
      assignedWarehouseIds: assignedLocations(req.user),
      refundMethod: req.body?.refundMethod,
      shiftId: req.body?.shiftId,
      tenantId: req.tenantId,
      creditNoteId: req.params.creditNoteId,
      userId: req.user._id,

    }, 200, 'creditNote');
    return res.json({ success: true, creditNote });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ success: false, error: err.message, code: err.code });
  }
});

/**
 * Pharmacy Gross Margin, Expiry Risk & Reconciliation Reports (2D)
 */
router.get('/reports/margins', requireAuth, requireModuleAccess('reports', 'READ_ONLY'), async (req, res) => {
  try {
    const report = await getPharmacyMarginReport({
      tenantId: req.tenantId,
      from: req.query.from || null,
      to: req.query.to || null,
      channel: req.query.channel || 'ALL',
    });
    return res.json({ success: true, report });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/reports/expiry-risk', requireAuth, requireModuleAccess('reports', 'READ_ONLY'), async (req, res) => {
  try {
    const report = await getExpiryRiskReport({
      tenantId: req.tenantId,
      warehouseId: warehouseFilter(req, req.query.warehouseId),
    });
    return res.json({ success: true, ...report });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/reports/reconciliation', requireAuth, requireModuleAccess('reports', 'READ_ONLY'), async (req, res) => {
  try {
    const report = await getDailyReconciliationReport({
      assignedWarehouseIds: assignedLocations(req.user),
      tenantId: req.tenantId,
      date: req.query.date || null,
      counterCode: req.query.counterCode || null,
    });
    for (const row of report.shifts) {
      row.mine = String(row.shift.openedBy?._id || row.shift.openedBy) === String(req.user._id);
    }
    return res.json({ success: true, ...report });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * =========================================================================
 * Phase 3: Pharma Wholesale & Multi-Branch Trade Orders, Pricing & Buyers
 * =========================================================================
 */

// GET /api/pharmacy/buyers - List wholesale B2B buyer companies with licence & credit status
router.get('/buyers', requireAuth, requireModuleAccess('trade-orders', 'READ_ONLY', 'pharmacy.trade.read'), async (req, res) => {
  try {
    const includeAll = req.query.all === '1' || req.query.all === 'true';
    const filter = {
      tenantId: req.tenantId,
      isActive: { $ne: false },
      ...(includeAll ? {} : { type: { $in: ['BUYER', 'BOTH', 'CUSTOMER'] } }),
    };
    const buyers = await Company.find(filter)
      .sort({ name: 1 })
      .limit(200)
      .lean();
    return res.json({ success: true, buyers });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// PATCH /api/pharmacy/buyers/:companyId/compliance - Update buyer DL, price tier, and credit gates
router.patch('/buyers/:companyId/compliance', requireAuth, requireModuleAccess('companies', 'FULL_ACCESS'), creditChange, validateObjectId('companyId'), async (req, res) => {
  try {
    const {
      priceTier,
      stateCode,
      complianceProfile,
      creditLimit,
      creditDays,
      isCreditBlocked,
      creditBlockReason,
      creditOverrideUntil,
    } = req.body || {};

    const buyer = await Company.findOne({ _id: req.params.companyId, tenantId: req.tenantId });
    if (!buyer) {
      return res.status(404).json({ success: false, error: 'Buyer company not found' });
    }

    if (priceTier) buyer.priceTier = priceTier;
    if (stateCode !== undefined) buyer.stateCode = String(stateCode).trim();
    if (complianceProfile && typeof complianceProfile === 'object') {
      buyer.complianceProfile = {
        ...(buyer.complianceProfile?.toObject ? buyer.complianceProfile.toObject() : buyer.complianceProfile || {}),
        ...complianceProfile,
      };
    }
    if (creditLimit !== undefined) buyer.creditLimit = Math.max(0, Number(creditLimit) || 0);
    if (creditDays !== undefined) buyer.creditDays = Math.max(0, Math.trunc(Number(creditDays) || 0));
    if (isCreditBlocked !== undefined) buyer.isCreditBlocked = Boolean(isCreditBlocked);
    if (creditBlockReason !== undefined) buyer.creditBlockReason = String(creditBlockReason || '').trim();
    if (creditOverrideUntil !== undefined) {
      buyer.creditOverrideUntil = creditOverrideUntil ? new Date(creditOverrideUntil) : null;
    }

    await buyer.save();
    await logBusinessEvent({
      req,
      action: 'PHARMACY_BUYER_COMPLIANCE_UPDATED',
      entityType: 'Company',
      entityId: buyer._id,
      changes: {
        priceTier: buyer.priceTier,
        drugLicenseNo: buyer.complianceProfile?.drugLicenseNo,
        drugLicenseExpiry: buyer.complianceProfile?.drugLicenseExpiry,
        creditLimit: buyer.creditLimit,
        isCreditBlocked: buyer.isCreditBlocked,
      },
    });
    return res.json({ success: true, buyer });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ success: false, error: err.message });
  }
});

// GET /api/pharmacy/trade-pricing - List wholesale pricing rules
router.get('/trade-pricing', requireAuth, requireModuleAccess('trade-orders', 'READ_ONLY', 'pharmacy.trade.read'), async (req, res) => {
  try {
    const filter = { tenantId: req.tenantId };
    if (req.query.productId && mongoose.Types.ObjectId.isValid(req.query.productId)) {
      filter.productId = req.query.productId;
    }
    if (req.query.buyerId && mongoose.Types.ObjectId.isValid(req.query.buyerId)) {
      filter.buyerId = req.query.buyerId;
    }
    const rules = await TradePriceRule.find(filter)
      .populate('productId', 'name sku uom mrp mrpPaise')
      .populate('buyerId', 'name priceTier')
      .sort({ scope: 1, minPacks: -1, createdAt: -1 })
      .limit(200)
      .lean();
    return res.json({ success: true, rules });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/pharmacy/trade-pricing - Create a buyer/tier/qty-tier wholesale pricing rule
router.post('/trade-pricing', requireAuth, requireModuleAccess('trade-orders', 'FULL_ACCESS', 'pharmacy.trade.manage'), async (req, res) => {
  try {
    const {
      name,
      scope = 'TIER',
      buyerId = null,
      priceTier = 'STANDARD',
      productId,
      minPacks = 1,
      rateExGstPaisePerPack = null,
      discountOffMrpPercent = null,
      effectiveFrom = null,
      effectiveTo = null,
    } = req.body || {};

    if (!name || !productId) {
      return res.status(400).json({ success: false, error: 'name and productId are required' });
    }
    if (rateExGstPaisePerPack == null && discountOffMrpPercent == null) {
      return res.status(400).json({
        success: false,
        error: 'Provide either rateExGstPaisePerPack or discountOffMrpPercent',
      });
    }

    const rule = await TradePriceRule.create({
      name: String(name).trim(),
      scope,
      buyerId: scope === 'BUYER' ? buyerId : null,
      priceTier,
      productId,
      minPacks: Math.max(1, Math.trunc(Number(minPacks) || 1)),
      rateExGstPaisePerPack: rateExGstPaisePerPack != null ? Math.max(0, Math.round(Number(rateExGstPaisePerPack))) : null,
      discountOffMrpPercent: discountOffMrpPercent != null ? Math.min(100, Math.max(0, Number(discountOffMrpPercent))) : null,
      effectiveFrom: effectiveFrom ? new Date(effectiveFrom) : new Date(),
      effectiveTo: effectiveTo ? new Date(effectiveTo) : null,
      isActive: true,
      createdBy: req.user._id,
      tenantId: req.tenantId,
    });

    return res.status(201).json({ success: true, rule });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ success: false, error: err.message });
  }
});

// GET /api/pharmacy/trade-orders - List pharma wholesale trade orders
router.get('/trade-orders', requireAuth, requireModuleAccess('trade-orders', 'READ_ONLY', 'pharmacy.trade.read'), async (req, res) => {
  try {
    const filter = { tenantId: req.tenantId, orderChannel: 'PHARMA_TRADE' };
    const assigned = assignedLocations(req.user);
    if (assigned.length) filter.warehouseId = { $in: assigned };
    if (req.query.mine === 'true') filter.createdBy = req.user._id;
    if (req.query.status) filter.status = String(req.query.status).toLowerCase();
    const orders = await SalesOrder.find(filter)
      .populate('companyId', 'name priceTier complianceProfile creditLimit outstandingBalance isCreditBlocked')
      .populate('warehouseId', 'name code')
      .populate('items.productId', 'name sku uom verticalData')
      .populate('linkedInvoiceId', 'invoiceNumber status totalsPaise financialSummary')
      .sort({ createdAt: -1 })
      .limit(100)
      .lean();
    return res.json({ success: true, orders });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/pharmacy/trade-orders - Create draft Trade Order
router.post('/trade-orders', requireAuth, require('../middleware/businessActions').requireBranch('warehouseId'), requireModuleAccess('trade-orders', 'FULL_ACCESS', 'pharmacy.trade.manage'), idempotency({ required: true }), async (req, res) => {
  try {
    const order = await commitMutation(req, createTradeOrderDraft, {
      tenantId: req.tenantId,
      userId: req.user._id,
      payload: req.body || {},
    }, 201, 'order');
    await logBusinessEvent({
      req,
      action: 'PHARMACY_TRADE_ORDER_CREATED',
      entityType: 'SalesOrder',
      entityId: order._id,
      changes: {
        soNumber: order.soNumber,
        companyId: order.companyId,
        grandTotalPaise: order.totalsPaise?.grandTotalPaise,
      },
    });
    return res.status(201).json({ success: true, order });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ success: false, error: err.message, code: err.code });
  }
});

// POST /api/pharmacy/trade-orders/:id/confirm - Confirm & FEFO-reserve sealed boxes/packs
router.post('/trade-orders/:id/confirm', requireAuth, requireModuleAccess('trade-orders', 'FULL_ACCESS', 'pharmacy.trade.manage'), validateObjectId('id'), idempotency({ required: true }), async (req, res) => {
  try {
    const order = await commitMutation(req, confirmTradeOrder, {
      tenantId: req.tenantId,
      orderId: req.params.id, location: scope(req),
      userId: req.user._id,
    }, 200, 'order');
    await logBusinessEvent({
      req,
      action: 'PHARMACY_TRADE_ORDER_CONFIRMED',
      entityType: 'SalesOrder',
      entityId: order._id,
      changes: { soNumber: order.soNumber, status: order.status },
    });
    return res.json({ success: true, order });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ success: false, error: err.message, code: err.code });
  }
});

// POST /api/pharmacy/trade-orders/:id/pick - Record batch picking verification
router.post('/trade-orders/:id/pick', requireAuth, requireModuleAccess('trade-orders', 'FULL_ACCESS', 'pharmacy.trade.manage'), validateObjectId('id'), async (req, res) => {
  try {
    const order = await pickTradeOrderBatches({
      tenantId: req.tenantId,
      orderId: req.params.id, location: scope(req),
      picks: req.body?.picks || [],
      userId: req.user._id,
    });
    return res.json({ success: true, order });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ success: false, error: err.message, code: err.code });
  }
});

// POST /api/pharmacy/trade-orders/:id/dispatch - Dispatch order, emit TRADE GST Invoice & update AR
router.post('/trade-orders/:id/dispatch', requireAuth, requireModuleAccess('trade-orders', 'FULL_ACCESS', 'pharmacy.trade.manage'), validateObjectId('id'), idempotency({ required: true }), async (req, res) => {
  try {
    const result = await commitMutation(req, dispatchTradeOrder, {
      tenantId: req.tenantId,
      orderId: req.params.id, location: scope(req),
      dispatchMeta: req.body?.dispatchMeta || {},
      userId: req.user._id,
      userRole: req.userRole,
    }, 200);
    await logBusinessEvent({
      req,
      action: 'PHARMACY_TRADE_ORDER_DISPATCHED',
      entityType: 'Invoice',
      entityId: result.invoice._id,
      changes: {
        soNumber: result.order.soNumber,
        invoiceNumber: result.invoice.invoiceNumber,
        grandTotalPaise: result.invoice.totalsPaise?.grandTotalPaise,
      },
    });
    return res.json({ success: true, ...result });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ success: false, error: err.message, code: err.code });
  }
});

// POST /api/pharmacy/trade-orders/:id/cancel - Cancel & release reserved boxes/packs intact
router.post('/trade-orders/:id/cancel', requireAuth, requireModuleAccess('trade-orders', 'FULL_ACCESS', 'pharmacy.trade.manage'), validateObjectId('id'), async (req, res) => {
  try {
    const order = await cancelTradeOrder({
      tenantId: req.tenantId,
      orderId: req.params.id, location: scope(req),
      reason: req.body?.reason || 'Cancelled via wholesale trade desk',
    });
    await logBusinessEvent({
      req,
      action: 'PHARMACY_TRADE_ORDER_CANCELLED',
      entityType: 'SalesOrder',
      entityId: order._id,
      changes: { soNumber: order.soNumber, reason: req.body?.reason || '' },
    });
    return res.json({ success: true, order });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ success: false, error: err.message, code: err.code });
  }
});

// GET /api/pharmacy/invoices/:id/pdf - Stream 80mm thermal POS receipt or A4 B2B Pharma GST invoice PDF
router.get('/invoices/:id/pdf', requireAuth, validateObjectId('id'), async (req, res) => {
  try {
    const [invoice, tenant] = await Promise.all([
      Invoice.findOne({ _id: req.params.id, tenantId: req.tenantId }).populate('companyId').lean(),
      Tenant.findById(req.tenantId).lean(),
    ]);

    if (!invoice) {
      return res.status(404).json({ success: false, error: 'Invoice not found' });
    }

    if (invoice.saleChannel === 'COUNTER') {
      await requireInvoiceBranch(invoice, req.tenantId, assignedLocations(req.user));
    }
    const format = String(req.query.format || (invoice.saleChannel === 'COUNTER' ? 'thermal' : 'a4')).toLowerCase();
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${invoice.invoiceNumber || 'invoice'}-${format}.pdf"`
    );

    if (format === 'thermal') {
      generateCounterReceiptPdf(invoice, tenant, res);
    } else {
      generateTradeGstInvoicePdf(invoice, tenant, res);
    }
  } catch (err) {
    if (err.statusCode === 404) return res.status(404).json({ error: 'Invoice not found' });
    if (!res.headersSent) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }
});

module.exports = router;
