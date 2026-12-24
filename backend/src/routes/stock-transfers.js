const { scope, branches, requireBranch } = require('../middleware/businessActions');
const { requireModuleAccess } = require('../middleware/requireModuleAccess');
const { prepareReceipt } = require('../utils/transferReceipt');
const express = require('express');
const mongoose = require('mongoose');
const StockTransfer = require('../models/StockTransfer');
const Warehouse = require('../models/Warehouse');
const StockLedger = require('../models/StockLedger');
const InventoryLot = require('../models/InventoryLot');
const Item = require('../models/Item');
const Counter = require('../models/Counter');
const { requireAuth, requireRole, requireTenantId, validateObjectId } = require('../middleware/auth');
const { notifyRoles } = require('../services/notificationHelper');
const {
  normalizePackConfig,
  packStateToBaseUnits,
  shipLotTransferItem,
  receiveLotTransferItem,
  revertLotTransferItem,
} = require('../services/lotBucketService');
const { verifyLinkedActionSavings } = require('../services/lossPreventionService');

const router = express.Router();
router.use(requireTenantId);

// Helper: Calculate current stock of product at specific warehouse
async function getWarehouseStock(warehouseId, productId, tenantId, session = null) {
  const matchFilter = {
    warehouseId: new mongoose.Types.ObjectId(warehouseId),
    productId: new mongoose.Types.ObjectId(productId),
    isDeleted: false
  };
  matchFilter.tenantId = new mongoose.Types.ObjectId(tenantId);

  const agg = StockLedger.aggregate([
    { $match: matchFilter },
    {
      $group: {
        _id: null,
        total: {
          $sum: {
            $cond: [{ $in: ['$type', ['IN', 'TRANSFER_IN']] }, '$quantity', { $multiply: ['$quantity', -1] }]
          }
        }
      }
    }
  ]);

  if (session) agg.session(session);
  const result = await agg;
  return result.length > 0 ? Math.max(0, result[0].total) : 0;
}

/**
 * Helper to execute multi-document mutations atomically within a MongoDB session.
 */
async function executeWithTransaction(fn) {
  return mongoose.connection.transaction(fn);
}

// GET /api/stock-transfers - List transfers
router.get('/', requireAuth, requireModuleAccess('stock-transfers', 'READ_ONLY'), async (req, res) => {
  try {
    const { status, fromWarehouse, toWarehouse, page = 1, limit = 50 } = req.query;
    const filter = {};
    filter.tenantId = req.tenantId;
    if (status) filter.status = status;
    if (fromWarehouse) filter.fromWarehouse = fromWarehouse;
    if (toWarehouse) filter.toWarehouse = toWarehouse;

    if (branches(req).length) filter.$or = [scope(req,'fromWarehouse'),scope(req,'toWarehouse')];

    const skip = (Number(page) - 1) * Number(limit);
    const [transfers, total] = await Promise.all([
      StockTransfer.find(filter)
        .populate('fromWarehouse', 'name code address.zipCode')
        .populate('toWarehouse', 'name code address.zipCode')
        .populate('transporterId', 'name code trackingUrlPattern')
        .populate('requestedBy', 'name email')
        .populate('approvedBy', 'name email')
        .populate('items.product', 'name sku uom')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(Number(limit)),
      StockTransfer.countDocuments(filter)
    ]);

    res.json({
      transfers,
      total,
      page: Number(page),
      totalPages: Math.ceil(total / Number(limit))
    });
  } catch (error) {
    console.error('Error fetching transfers:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /api/stock-transfers/:id - Single transfer
router.get('/:id', requireAuth, requireModuleAccess('stock-transfers', 'READ_ONLY'), validateObjectId, async (req, res) => {
  try {
    const filter = { _id: req.params.id };
    filter.tenantId = req.tenantId;
    if (branches(req).length) filter.$or = [scope(req,'fromWarehouse'),scope(req,'toWarehouse')];

    const transfer = await StockTransfer.findOne(filter)
      .populate('fromWarehouse', 'name code address contactPerson phone')
      .populate('toWarehouse', 'name code address contactPerson phone')
      .populate('transporterId', 'name code trackingUrlPattern contactPerson phone email')
      .populate('requestedBy', 'name email')
      .populate('approvedBy', 'name email')
      .populate('shippedBy', 'name email')
      .populate('receivedBy', 'name email')
      .populate('cancelledBy', 'name email')
      .populate('items.product', 'name shortName sku barcode uom salesPrice purchasePrice');

    if (!transfer) {
      return res.status(404).json({ message: 'Stock transfer not found' });
    }

    res.json(transfer);
  } catch (error) {
    console.error('Error fetching stock transfer:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// POST /api/stock-transfers - Create transfer request (DRAFT)
router.post('/', requireAuth, requireModuleAccess('stock-transfers', 'FULL_ACCESS', 'inventory.transfer.create'), requireBranch('fromWarehouse'), async (req, res) => {
  try {
    const { fromWarehouse, toWarehouse, items, notes } = req.body;

    if (!fromWarehouse || !toWarehouse) {
      return res.status(400).json({ message: 'Both source and destination warehouses are required' });
    }
    if (String(fromWarehouse) === String(toWarehouse)) {
      return res.status(400).json({ message: 'Source and destination warehouses cannot be the same' });
    }
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ message: 'At least one product item is required' });
    }

    // Branch Scoping: Non-admin users can only initiate transfers from their assigned warehouse
    if (req.user.assignedWarehouseId && !['ADMIN', 'SUPER_ADMIN'].includes(req.user.role)) {
      if (String(fromWarehouse) !== String(req.user.assignedWarehouseId)) {
        return res.status(403).json({ message: 'Forbidden: You can only initiate transfers from your assigned warehouse branch.' });
      }
    }

    // Validate warehouse ownership
    const [fromWh, toWh] = await Promise.all([
      Warehouse.findOne({ _id: fromWarehouse, tenantId: req.tenantId, isActive: true }),
      Warehouse.findOne({ _id: toWarehouse, tenantId: req.tenantId, isActive: true })
    ]);
    if (!fromWh) return res.status(404).json({ message: 'Source warehouse not found or inactive' });
    if (!toWh) return res.status(404).json({ message: 'Destination warehouse not found or inactive' });

    // Validate items
    const parsedItems = [];
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (!it.product || !mongoose.Types.ObjectId.isValid(it.product)) {
        return res.status(400).json({ message: `Invalid product ID at index ${i}` });
      }
      const lineItem = {
        product: it.product,
        quantity: Number(it.quantity),
        serialNumbers: Array.isArray(it.serialNumbers) ? it.serialNumbers.map(s => String(s).trim().toUpperCase()) : []
      };

      if (it.lotId) {
        if (!mongoose.Types.ObjectId.isValid(it.lotId)) {
          return res.status(400).json({ message: `Invalid lot ID at index ${i}` });
        }
        const lot = await InventoryLot.findOne({ _id: it.lotId, tenantId: req.tenantId, productId: it.product });
        if (!lot) {
          return res.status(404).json({ message: `Batch lot not found for product at index ${i}` });
        }
        if (lot.warehouseId && String(lot.warehouseId) !== String(fromWarehouse)) {
          return res.status(409).json({ message: `Batch "${lot.lotNumber}" is not in the selected source warehouse` });
        }
        lineItem.lotId = lot._id;
        lineItem.lotNumber = lot.lotNumber;
        lineItem.expiryDate = lot.expiryDate;
        if (it.packBreakdown && typeof it.packBreakdown === 'object') {
          const pb = {
            sealedBoxes: Math.max(0, Math.trunc(Number(it.packBreakdown.sealedBoxes) || 0)),
            sealedPacks: Math.max(0, Math.trunc(Number(it.packBreakdown.sealedPacks) || 0)),
            looseUnits: Math.max(0, Math.trunc(Number(it.packBreakdown.looseUnits) || 0)),
          };
          const pbUnits = packStateToBaseUnits(pb, normalizePackConfig(lot));
          if (pbUnits > 0) {
            lineItem.packBreakdown = pb;
            if (!lineItem.quantity || isNaN(lineItem.quantity)) lineItem.quantity = pbUnits;
          }
        }
      }

      const qty = Number(lineItem.quantity);
      if (isNaN(qty) || qty <= 0) {
        return res.status(400).json({ message: `Quantity must be positive at index ${i}` });
      }
      lineItem.quantity = qty;
      parsedItems.push(lineItem);
    }

    // Generate sequence number
    let transferNumber;
    try {
      transferNumber = await Counter.getNextSequence(req.tenantId, 'TRANSFER', 'TRF', 6);
    } catch (cErr) {
      transferNumber = `TRF-${Date.now().toString().slice(-6)}`;
    }

    const transfer = new StockTransfer({
      transferNumber,
      fromWarehouse,
      toWarehouse,
      status: 'DRAFT',
      items: parsedItems,
      requestedBy: req.user._id,
      notes: notes ? String(notes).trim() : undefined,
      tenantId: req.tenantId
    });

    await transfer.save();
    res.status(201).json(transfer);
  } catch (error) {
    console.error('Error creating stock transfer:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// PUT /api/stock-transfers/:id/approve - Approve transfer
router.put('/:id/approve', requireAuth, requireModuleAccess('stock-transfers', 'FULL_ACCESS', 'inventory.transfer.approve'), requireRole(['ADMIN', 'SUPER_ADMIN', 'MANAGER']), validateObjectId, async (req, res) => {
  try {
    const filter = { _id: req.params.id, tenantId: req.tenantId, ...scope(req, 'fromWarehouse') };

    let transfer = await StockTransfer.findOne(filter);
    if (!transfer) {
      return res.status(404).json({ message: 'Stock transfer not found' });
    }
    if (String(transfer.requestedBy) === String(req.user._id)) return res.status(403).json({error:'Independent approval required.'});
    if (transfer.status !== 'DRAFT') {
      return res.status(400).json({ message: `Cannot approve transfer in status '${transfer.status}'` });
    }

    transfer = await StockTransfer.findOneAndUpdate({...filter,status:'DRAFT',requestedBy:{$ne:req.user._id}},
      {$set:{status:'APPROVED',approvedBy:req.user._id,approvedAt:new Date()}},{new:true});
    if (!transfer) return res.status(409).json({error:'Transfer already reviewed.'});

    notifyRoles(['ADMIN', 'MANAGER'], {
      type: 'system',
      title: `Transfer Approved: ${transfer.transferNumber}`,
      message: `Stock transfer ${transfer.transferNumber} has been approved and is ready to ship.`,
      link: 'stock-transfers',
      priority: 'MEDIUM',
      tenantId: req.tenantId,
      createdBy: req.user._id,
      createdByRole: req.user.role,
      metadata: { transferNumber: transfer.transferNumber }
    }).catch(() => {});

    res.json({ message: 'Transfer approved successfully', transfer });
  } catch (error) {
    console.error('Error approving transfer:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// PUT /api/stock-transfers/:id/ship - Mark IN_TRANSIT & create TRANSFER_OUT ledger
router.put('/:id/ship', requireAuth, requireModuleAccess('stock-transfers', 'FULL_ACCESS', 'inventory.transfer.dispatch'), requireRole(['ADMIN', 'SUPER_ADMIN', 'MANAGER']), validateObjectId, async (req, res) => {
  try {
    const filter = { _id: req.params.id, tenantId: req.tenantId, ...scope(req, 'fromWarehouse') };

    const { transporterId, trackingNumber, estimatedArrival } = req.body;

    const transfer = await executeWithTransaction(async (session) => {
      const q = StockTransfer.findOne(filter);
      if (session) q.session(session);
      const trf = await q;

      if (!trf) {
        const err = new Error('Stock transfer not found');
        err.statusCode = 404;
        throw err;
      }
      if (trf.status !== 'APPROVED') {
        const err = new Error(`Cannot ship transfer in status '${trf.status}'. It must be APPROVED first.`);
        err.statusCode = 400;
        throw err;
      }

      // Branch Scoping: Non-admin users can only ship transfers originating from their assigned warehouse
      if (req.user.assignedWarehouseId && !['ADMIN', 'SUPER_ADMIN'].includes(req.user.role)) {
        if (String(trf.fromWarehouse) !== String(req.user.assignedWarehouseId)) {
          const err = new Error('Forbidden: Only the originating warehouse can dispatch this transfer.');
          err.statusCode = 403;
          throw err;
        }
      }

      // Optional logistics info
      if (transporterId) trf.transporterId = transporterId;
      if (trackingNumber) trf.trackingNumber = String(trackingNumber).trim().toUpperCase();
      if (estimatedArrival) trf.estimatedArrival = new Date(estimatedArrival);

      // Verify stock availability at source warehouse within transaction
      for (const it of trf.items) {
        const availStock = await getWarehouseStock(trf.fromWarehouse, it.product, trf.tenantId, session);
        if (availStock < it.quantity) {
          const itemQuery = Item.findOne({ _id: it.product, tenantId: trf.tenantId });
          if (session) itemQuery.session(session);
          const prod = await itemQuery;
          const name = prod ? prod.name : it.product;
          const err = new Error(`Insufficient stock at source warehouse for '${name}'. Available: ${availStock}, Required: ${it.quantity}`);
          err.statusCode = 400;
          throw err;
        }
      }

      // Create TRANSFER_OUT ledger records (and deduct lot packBreakdown when lotId specified) atomically
      for (const it of trf.items) {
        let lotAllocations = [];
        if (it.lotId) {
          const lotShipped = await shipLotTransferItem({
            tenantId: trf.tenantId,
            fromWarehouse: trf.fromWarehouse,
            item: it,
            session,
          });
          if (lotShipped?.lotAllocation) {
            lotAllocations = [lotShipped.lotAllocation];
          }
        }
        const outLedger = new StockLedger({
          productId: it.product,
          warehouseId: trf.fromWarehouse,
          transferId: trf._id,
          type: 'TRANSFER_OUT',
          quantity: it.quantity,
          serialNumbers: it.serialNumbers || [],
          lotAllocations,
          createdBy: req.user._id,
          role: req.user.role,
          notes: `Transfer out: ${trf.transferNumber}`,
          tenantId: trf.tenantId
        });
        await outLedger.save(session ? { session } : {});
      }

      trf.status = 'IN_TRANSIT';
      trf.shippedBy = req.user._id;
      trf.shippedAt = new Date();
      await trf.save(session ? { session } : {});
      return trf;
    });

    notifyRoles(['ADMIN', 'MANAGER'], {
      type: 'system',
      title: `Transfer In Transit: ${transfer.transferNumber}`,
      message: `Stock transfer ${transfer.transferNumber} is now in transit to the destination warehouse.`,
      link: 'stock-transfers',
      priority: 'MEDIUM',
      tenantId: req.tenantId,
      createdBy: req.user._id,
      createdByRole: req.user.role,
      metadata: { transferNumber: transfer.transferNumber }
    }).catch(() => {});

    res.json({ message: 'Stock dispatched and in transit', transfer });
  } catch (error) {
    if (error.statusCode) {
      return res.status(error.statusCode).json({ message: error.message });
    }
    console.error('Error shipping transfer:', error);
    res.status(500).json({ message: error.message || 'Server error' });
  }
});

// PUT /api/stock-transfers/:id/receive - Confirm receipt & create TRANSFER_IN ledger
router.put('/:id/receive', requireAuth, requireModuleAccess('stock-transfers', 'FULL_ACCESS', 'inventory.transfer.receive'), requireRole(['ADMIN', 'SUPER_ADMIN', 'MANAGER', 'USER']), validateObjectId, async (req, res) => {
  try {
    const filter = { _id: req.params.id, tenantId: req.tenantId, ...scope(req, 'toWarehouse') };
    const { receivedItems, receiptNotes } = req.body;

    const transfer = await executeWithTransaction(async (session) => {
      const q = StockTransfer.findOne(filter);
      if (session) q.session(session);
      const trf = await q;

      if (!trf) {
        const err = new Error('Stock transfer not found');
        err.statusCode = 404;
        throw err;
      }
      if (trf.status !== 'IN_TRANSIT') {
        const err = new Error(`Cannot receive transfer in status '${trf.status}'. It must be IN_TRANSIT.`);
        err.statusCode = 400;
        throw err;
      }

      // Branch Scoping: Non-admin users can only confirm receipt for transfers destined to their assigned warehouse
      if (req.user.assignedWarehouseId && !['ADMIN', 'SUPER_ADMIN'].includes(req.user.role)) {
        if (String(trf.toWarehouse) !== String(req.user.assignedWarehouseId)) {
          const err = new Error('Forbidden: Only the destination warehouse can confirm receipt for this transfer.');
          err.statusCode = 403;
          throw err;
        }
      }

      const receipt = prepareReceipt(trf.items, receivedItems);
      for (const { line: it, quantity: recQty, serials: recSerials, notes: lineDiscrepancy } of receipt) {
        const shortage = it.quantity - recQty;
        it.receivedQuantity = recQty;
        it.shortageQuantity = shortage;
        it.discrepancyNotes = lineDiscrepancy;
        it.receivedSerials = recSerials;

        // Create TRANSFER_IN ledger record (and branch InventoryLot when lotId specified) atomically for received units
        if (recQty > 0) {
          let lotAllocations = [];
          if (it.lotId) {
            const lotReceived = await receiveLotTransferItem({
              tenantId: trf.tenantId,
              toWarehouse: trf.toWarehouse,
              item: it,
              receivedQty: recQty,
              session,
            });
            if (lotReceived?.lotAllocation) {
              lotAllocations = [lotReceived.lotAllocation];
            }
          }
          const inLedger = new StockLedger({
            productId: it.product,
            warehouseId: trf.toWarehouse,
            transferId: trf._id,
            type: 'TRANSFER_IN',
            quantity: recQty,
            serialNumbers: recSerials || [],
            lotAllocations,
            createdBy: req.user._id,
            role: req.user.role,
            notes: `Transfer in: ${trf.transferNumber}${shortage > 0 ? ` (Shortage: ${shortage})` : ''}`,
            tenantId: trf.tenantId
          });
          await inLedger.save(session ? { session } : {});
        }
      }

      trf.status = 'RECEIVED';
      trf.receivedBy = req.user._id;
      trf.receivedAt = new Date();
      if (receiptNotes) trf.receiptNotes = String(receiptNotes).trim();
      await trf.save(session ? { session } : {});

      if (mongoose.connection.readyState === 1) {
        const shippedSum = trf.items.reduce((s, it) => s + (Number(it.quantity) || 0), 0);
        const receivedSum = trf.items.reduce((s, it) => s + (Number(it.receivedQuantity) || 0), 0);
        const ratio = shippedSum > 0 ? receivedSum / shippedSum : 1;
        await verifyLinkedActionSavings({
          tenantId: trf.tenantId,
          executedEntityType: 'StockTransfer',
          executedEntityId: trf._id,
          verifiedRatio: ratio,
          session,
        }).catch(() => {});
      }

      return trf;
    });

    notifyRoles(['ADMIN', 'MANAGER'], {
      type: 'order_completed',
      title: `Transfer Completed: ${transfer.transferNumber}`,
      message: `Stock transfer ${transfer.transferNumber} has been received at the destination warehouse.`,
      link: 'stock-transfers',
      priority: 'HIGH',
      tenantId: req.tenantId,
      createdBy: req.user._id,
      createdByRole: req.user.role,
      metadata: { transferNumber: transfer.transferNumber }
    }).catch(() => {});

    res.json({ message: 'Stock successfully received at destination warehouse', transfer });
  } catch (error) {
    if (error.statusCode) {
      return res.status(error.statusCode).json({ message: error.message });
    }
    console.error('Error receiving transfer:', error);
    res.status(500).json({ message: error.message || 'Server error' });
  }
});

// Resolve one shortage without changing the original receipt.
router.post('/:id/shortages', requireAuth, requireModuleAccess('stock-transfers', 'FULL_ACCESS', 'inventory.transfer.approve'), requireRole(['ADMIN', 'SUPER_ADMIN', 'MANAGER']), validateObjectId, async (req, res) => {
  const { lineId, requestId, outcome, quantity, serials = [], reason } = req.body || {};
  if (typeof requestId !== 'string' || !/^[a-zA-Z0-9-]{1,80}$/.test(requestId) ||
      !mongoose.isObjectIdOrHexString(lineId) || !['ARRIVED', 'AT_SOURCE', 'LOST'].includes(outcome) ||
      !Number.isFinite(quantity) || quantity <= 0 || typeof reason !== 'string' ||
      !reason.trim() || reason.length > 500 || !Array.isArray(serials) ||
      serials.some(value => typeof value !== 'string') || new Set(serials).size !== serials.length) {
    return res.status(400).json({ message: 'Invalid shortage resolution.' });
  }
  const reject = (statusCode, message) => { throw Object.assign(new Error(message), { statusCode }); };
  try {
    const result = await executeWithTransaction(async session => {
      const transfer = await StockTransfer.findOne({ _id: req.params.id, tenantId: req.tenantId }).session(session);
      if (!transfer) reject(404, 'Transfer not found.');
      if (transfer.status !== 'RECEIVED') reject(409, 'Receive the transfer before resolving shortages.');
      const warehouseId = outcome === 'AT_SOURCE' ? transfer.fromWarehouse : transfer.toWarehouse;
      if (branches(req).length && !branches(req).some(id => String(id) === String(warehouseId))) reject(403, 'Outside assigned warehouse.');
      if (req.user.role === 'MANAGER' && req.user.assignedWarehouseId &&
          String(req.user.assignedWarehouseId) !== String(warehouseId)) reject(403, 'Outside assigned warehouse.');
      const line = transfer.items.id(lineId);
      if (!line) reject(404, 'Transfer line not found.');
      const previous = line.resolutions.find(event => event.requestId === requestId);
      const selected = [...serials].sort();
      if (previous) {
        if (previous.quantity !== quantity || previous.outcome !== outcome || previous.reason !== reason.trim() ||
            JSON.stringify(previous.serials) !== JSON.stringify(selected)) reject(409, 'Request ID already used for another resolution.');
        return previous;
      }
      const resolved = line.resolutions.reduce((sum, event) => sum + event.quantity, 0);
      if (quantity > line.shortageQuantity - resolved) reject(409, 'Quantity exceeds outstanding shortage.');
      const accounted = new Set([...line.receivedSerials, ...line.resolutions.flatMap(event => event.serials)]);
      if (selected.length !== (line.serialNumbers.length ? quantity : 0) ||
          selected.some(serial => accounted.has(serial) || !line.serialNumbers.includes(serial))) {
        reject(400, 'Select the outstanding serials for this resolution.');
      }
      let ledgerId;
      if (outcome !== 'LOST') {
        const ledger = new StockLedger({ tenantId: req.tenantId, transferId: transfer._id,
          warehouseId, productId: line.product, type: 'TRANSFER_IN', quantity, serialNumbers: selected,
          createdBy: req.user._id, role: req.user.role, notes: 'Transfer shortage: ' + outcome });
        await ledger.save({ session });
        ledgerId = ledger._id;
      }
      line.resolutions.push({ requestId, outcome, quantity, serials: selected, reason: reason.trim(), recordedBy: req.user._id, ledgerId });
      await transfer.save({ session });
      return line.resolutions.at(-1);
    });
    res.json({ resolution: result });
  } catch (error) {
    res.status(error.statusCode || 500).json({ message: error.statusCode ? error.message : 'Could not record shortage resolution.' });
  }
});

// PUT /api/stock-transfers/:id/cancel - Cancel transfer (Atomic Transaction)
router.put('/:id/cancel', requireAuth, requireModuleAccess('stock-transfers', 'FULL_ACCESS', 'inventory.transfer.approve'), requireRole(['ADMIN', 'SUPER_ADMIN', 'MANAGER']), validateObjectId, async (req, res) => {
  try {
    const filter = { _id: req.params.id, tenantId: req.tenantId, ...scope(req, 'fromWarehouse') };

    const transfer = await executeWithTransaction(async (session) => {
      const q = StockTransfer.findOne(filter);
      if (session) q.session(session);
      const trf = await q;

      if (!trf) {
        const err = new Error('Stock transfer not found');
        err.statusCode = 404;
        throw err;
      }
      if (trf.status === 'RECEIVED') {
        const err = new Error('Cannot cancel an already RECEIVED transfer');
        err.statusCode = 400;
        throw err;
      }
      if (trf.status === 'CANCELLED') {
        const err = new Error('Transfer is already cancelled');
        err.statusCode = 400;
        throw err;
      }

      // If transfer was IN_TRANSIT, reverse the stock back into fromWarehouse atomically!
      if (trf.status === 'IN_TRANSIT') {
        for (const it of trf.items) {
          let lotAllocations = [];
          if (it.lotId) {
            const restoredLot = await revertLotTransferItem({
              tenantId: trf.tenantId,
              item: it,
              session,
            });
            if (restoredLot) {
              lotAllocations = [{
                lotId: restoredLot._id,
                lotNumber: restoredLot.lotNumber,
                quantity: it.quantity,
                expiryDate: restoredLot.expiryDate,
              }];
            }
          }
          const revertLedger = new StockLedger({
            productId: it.product,
            warehouseId: trf.fromWarehouse,
            transferId: trf._id,
            type: 'TRANSFER_IN',
            quantity: it.quantity,
            serialNumbers: it.serialNumbers || [],
            lotAllocations,
            createdBy: req.user._id,
            role: req.user.role,
            notes: `Reversal on transfer cancellation: ${trf.transferNumber}`,
            tenantId: trf.tenantId
          });
          await revertLedger.save(session ? { session } : {});
        }
      }

      trf.status = 'CANCELLED';
      trf.cancelledBy = req.user._id;
      trf.cancelledAt = new Date();
      trf.cancelReason = req.body.reason ? String(req.body.reason).trim() : 'Cancelled by user';
      await trf.save(session ? { session } : {});
      return trf;
    });

    res.json({ message: 'Transfer cancelled successfully', transfer });
  } catch (error) {
    if (error.statusCode) {
      return res.status(error.statusCode).json({ message: error.message });
    }
    console.error('Error cancelling transfer:', error);
    res.status(500).json({ message: error.message || 'Server error' });
  }
});

module.exports = router;
