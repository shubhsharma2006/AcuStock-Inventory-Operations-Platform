const express = require('express');
const mongoose = require('mongoose');
const Shipment = require('../models/Shipment');
const Item = require('../models/Item');
const StockLedger = require('../models/StockLedger');
const SerialAudit = require('../models/SerialAudit');
const Transporter = require('../models/Transporter');
const { requireAuth, requireRole, requireTenantId } = require('../middleware/auth');
const { generateShipmentChallanPdf } = require('../services/pdfGenerator');
const { logBusinessEvent } = require('../utils/auditHelper');
const logger = require('../utils/logger');
const { validateRequest, schemas, escapeRegex } = require('../middleware/validateRequest');
const shiprocketService = require('../services/courier/ShiprocketService');

const router = express.Router();
router.use(requireTenantId);

const openBooking = ['PENDING', 'DISPATCHED'];
const workQueues = {
  dispatch: { type: 'OUT', carrierType: 'SHIPROCKET', status: { $in: openBooking } },
  ready: {
    type: 'OUT', 'carrierBooking.processing': { $ne: true }, 'carrierBooking.stage': { $ne: 'COMPLETE' },
    $or: [{ status: 'PENDING' }, { status: 'DISPATCHED', carrierType: 'SHIPROCKET' }]
  },
  pickup: {
    type: 'OUT', status: { $in: openBooking }, 'carrierBooking.stage': 'COMPLETE',
    'carrierBooking.processing': { $ne: true }
  },
  transit: {
    type: 'OUT', $or: [{ status: { $in: ['IN_TRANSIT', 'OUT_FOR_DELIVERY'] } },
      { status: 'DISPATCHED', carrierType: { $ne: 'SHIPROCKET' }, 'carrierBooking.stage': { $ne: 'COMPLETE' },
        'carrierBooking.processing': { $ne: true } }]
  },
  attention: {
    type: 'OUT', $or: [{ status: 'NDR' }, { status: { $in: openBooking }, 'carrierBooking.processing': true }]
  },
  returns: { type: 'OUT', status: { $in: ['RTO_INITIATED', 'RTO_DELIVERED', 'RETURNED'] } }
};

// GET /api/shipments - Get all shipments (with filters)
router.get('/', requireAuth, async (req, res) => {
  try {
    const { status, type, carrierType, page = 1, limit = 20, search } = req.query;
    const query = {};
    
    query.tenantId = req.tenantId;

    // Role-based filtering:
    if (req.user.role === 'USER' || req.user.role === 'MANAGER') {
      query.createdBy = req.user._id;
    }
    
    if (status) {
      if (status === 'pending') {
        query.status = { $in: ['PENDING', 'DISPATCHED', 'IN_TRANSIT', 'OUT_FOR_DELIVERY'] };
      } else {
        query.status = status.toUpperCase();
      }
    }
    
    if (type) {
      query.type = type.toUpperCase();
    }

    if (carrierType && carrierType !== 'ALL') {
      query.carrierType = carrierType.toUpperCase();
    }
    
    if (req.query.originWarehouse !== undefined) {
      if (typeof req.query.originWarehouse !== 'string' || !req.query.originWarehouse.trim()) {
        return res.status(400).json({ message: 'Select a pickup warehouse.' });
      }
      query.originWarehouse = req.query.originWarehouse.trim();
    }
    if (search) {
      const s = escapeRegex(search);
      query.$or = [
        { reference: { $regex: s, $options: 'i' } },
        { customerName: { $regex: s, $options: 'i' } },
        { companyName: { $regex: s, $options: 'i' } },
        { awb: { $regex: s, $options: 'i' } },
        { 'porterDetails.driverName': { $regex: s, $options: 'i' } },
        { 'porterDetails.vehicleNumber': { $regex: s, $options: 'i' } },
        { 'courierDetails.eWayBill': { $regex: s, $options: 'i' } }
      ];
    }
    
    if (req.query.queue !== undefined) {
      if (typeof req.query.queue !== 'string' || !Object.hasOwn(workQueues, req.query.queue)) {
        return res.status(400).json({ message: 'Unknown shipment queue' });
      }
      query.$and = [workQueues[req.query.queue]];
    }
    const pageNumber = Math.max(1, parseInt(page, 10) || 1);
    const pageSize = Math.max(1, Math.min(200, parseInt(limit, 10) || 20));
    const skip = (pageNumber - 1) * pageSize;
    
    const [shipments, total] = await Promise.all([
      Shipment.find(query)
        .populate('productId', 'name shortName')
        .populate('createdBy', 'name')
        .populate('transporterId', 'name code trackingUrlPattern')
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(pageSize),
      Shipment.countDocuments(query)
    ]);
    
    res.json({
      shipments,
      pagination: {
        page: pageNumber,
        limit: pageSize,
        total,
        pages: Math.ceil(total / pageSize)
      }
    });
  } catch (error) {
    logger.error('Get shipments error:', { error: error.message, stack: error.stack, tenantId: req.tenantId });
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /api/shipments/pending - Get pending deliveries
router.get('/pending', requireAuth, async (req, res) => {
  try {
    // USER and MANAGER see only their own; ADMIN/SUPER_ADMIN see all
    const userId = (req.user.role === 'USER' || req.user.role === 'MANAGER')
      ? req.user._id
      : null;
    const shipments = await Shipment.getPendingDeliveries(userId, 50, req.tenantId);
    const count = await Shipment.getPendingCount(userId, req.tenantId);

    res.json({ shipments, count });
  } catch (error) {
    logger.error('Get pending deliveries error:', { error: error.message, stack: error.stack, tenantId: req.tenantId });
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /api/shipments/stats - Get shipment statistics
router.get('/stats', requireAuth, async (req, res) => {
  try {
    const query = {};
    query.tenantId = req.tenantId;

    if (req.user.role === 'USER' || req.user.role === 'MANAGER') {
      query.createdBy = req.user._id;
    }
    
    const [
      totalShipments,
      totalSupplies,
      pendingDeliveries,
      deliveredCount
    ] = await Promise.all([
      Shipment.countDocuments({ ...query, type: 'OUT' }),
      Shipment.countDocuments({ ...query, type: 'IN' }),
      Shipment.countDocuments({ 
        ...query, 
        type: 'OUT',
        status: { $in: ['PENDING', 'DISPATCHED', 'IN_TRANSIT', 'OUT_FOR_DELIVERY'] }
      }),
      Shipment.countDocuments({ ...query, type: 'OUT', status: 'DELIVERED' })
    ]);
    
    res.json({
      totalShipments,
      totalSupplies,
      pendingDeliveries,
      deliveredCount
    });
  } catch (error) {
    logger.error('Get shipment stats error:', { error: error.message, stack: error.stack, tenantId: req.tenantId });
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /api/shipments/:id - Get single shipment
router.get('/:id', requireAuth, async (req, res) => {
  try {
    const filter = { _id: req.params.id, tenantId: req.tenantId };

    const shipment = await Shipment.findOne(filter)
      .populate('productId', 'name shortName hsnCode')
      .populate('createdBy', 'name email')
      .populate('transporterId', 'name code trackingUrlPattern contactPerson phone email')
      .populate('statusHistory.updatedBy', 'name');
    
    if (!shipment) {
      return res.status(404).json({ message: 'Shipment not found' });
    }
    
    // Users can only view their own shipments
    if (req.user.role === 'USER' && !shipment.createdBy._id.equals(req.user._id)) {
      return res.status(403).json({ message: 'Access denied' });
    }
    
    res.json(shipment);
  } catch (error) {
    logger.error('Get shipment error:', { error: error.message, stack: error.stack, tenantId: req.tenantId });
    res.status(500).json({ message: 'Server error' });
  }
});

// ── GET /api/shipments/:id/pdf - Download Delivery Challan PDF ─
router.get('/:id/pdf', requireAuth, async (req, res) => {
  try {
    if (!req.tenantId) return res.status(403).json({ success: false, error: 'Tenant context required', code: 'TENANT_REQUIRED' });
    const filter = { _id: req.params.id, tenantId: req.tenantId };

    const shipment = await Shipment.findOne(filter)
      .populate('productId', 'name shortName hsnCode')
      .populate('createdBy', 'name email');

    if (!shipment) {
      return res.status(404).json({ success: false, error: 'Shipment not found' });
    }

    if (req.user.role === 'USER' && shipment.createdBy && !shipment.createdBy._id.equals(req.user._id)) {
      return res.status(403).json({ success: false, error: 'Access denied' });
    }

    const filename = `Delivery-Challan-${shipment.reference || 'SHP'}.pdf`;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${filename}"`);

    generateShipmentChallanPdf(shipment, req.tenant, res);
  } catch (err) {
    logger.error('Shipment PDF error:', err);
    if (!res.headersSent) {
      res.status(500).json({ success: false, error: 'Failed to generate challan PDF' });
    }
  }
});

// POST /api/shipments - Create new shipment (OUT) or supply (IN)
router.post('/', requireAuth, requireRole(['ADMIN', 'MANAGER']), validateRequest(schemas.createShipment), async (req, res) => {
  const session = await mongoose.startSession();
  session.startTransaction();
  
  try {
    const {
      productId,
      model,
      quantity,
      serialNumbers = [],
      condition,
      companyName,
      customerName,
      phone,
      email,
      address,
      city,
      state,
      pincode,
      courier,
      transporterId,
      carrierType = 'OTHER',
      porterDetails,
      courierDetails,
      warrantyDetails,
      originWarehouse = 'Main Warehouse',
      destinationGstin,
      trackingUrl,
      awb,
      dispatchDate,
      deliveryType,
      codAmount,
      prepaidAmount,
      courierCharges,
      soldBy,
      dispatchType,
      boxes,
      weight,
      dimensions,
      remarks,
      type = 'OUT'
    } = req.body;
    
    // Validate required fields
    if (!productId || !quantity || !customerName || !phone || !deliveryType) {
      await session.abortTransaction();
      return res.status(400).json({ message: 'Missing required fields' });
    }
    
    // Get product scoped to tenant
    const itemFilter = { _id: productId, tenantId: req.tenantId };

    const item = await Item.findOne(itemFilter).session(session);
    if (!item) {
      await session.abortTransaction();
      return res.status(404).json({ message: 'Product not found' });
    }
    
    // For OUT shipments, check stock availability
    if (type === 'OUT') {
      const currentStock = await item.getCurrentStock();
      if (currentStock < quantity) {
        await session.abortTransaction();
        return res.status(400).json({ message: `Insufficient stock. Available: ${currentStock}` });
      }
      
      // Serial number validation for OUT
      const policy = item.serialPolicy || {};
      if (policy.enableSerial && policy.requireSerialOnOUT && serialNumbers.length === 0) {
        await session.abortTransaction();
        return res.status(400).json({ message: 'Serial numbers are required for this product' });
      }
      
      if (serialNumbers.length > 0 && serialNumbers.length !== quantity) {
        await session.abortTransaction();
        return res.status(400).json({ message: 'Serial numbers count must match quantity' });
      }
      
      // Validate serials are in stock
      if (serialNumbers.length > 0) {
        if (!req.tenantId) throw new Error('Tenant context is required for serial validation');
        const auditMatch = { serial: { $in: serialNumbers }, tenantId: new mongoose.Types.ObjectId(req.tenantId) };

        const existingAudits = await SerialAudit.aggregate([
          { $match: auditMatch },
          { $sort: { createdAt: 1 } },
          { $group: { _id: '$serial', lastAction: { $last: '$action' } } }
        ]).session(session);
        
        const availableMap = new Map(existingAudits.map(a => [a._id, a.lastAction]));
        const notAvailable = serialNumbers.filter(s => availableMap.get(s) !== 'IN');
        
        if (notAvailable.length > 0) {
          await session.abortTransaction();
          return res.status(400).json({
            message: 'Some serial numbers are not in stock',
            serials: notAvailable
          });
        }
      }
    }
    
    // Auto-compute trackingUrl from transporter tracking pattern
    let finalCourier = courier;
    let finalTrackingUrl = trackingUrl || null;

    if (transporterId) {
      const tFilter = { _id: transporterId, tenantId: req.tenantId };
      const carrier = await Transporter.findOne(tFilter).session(session);
      if (carrier) {
        finalCourier = finalCourier || carrier.name;
        if (!finalTrackingUrl && carrier.trackingUrlPattern && awb) {
          finalTrackingUrl = carrier.trackingUrlPattern.replace(/\{awb\}|\{trackingNumber\}|\{tracking_number\}/gi, awb.trim());
        }
      }
    }

    const companyId = req.body.companyId;
    if (companyId && !await require('../models/Company').exists({ _id: companyId, tenantId: req.tenantId }).session(session)) {
      throw new Error('Invalid shipment company');
    }
    // Create shipment
    const shipment = new Shipment({
      companyId,
      productId,
      productName: item.name,
      model,
      quantity,
      serialNumbers,
      condition,
      companyName,
      customerName,
      phone,
      email,
      address,
      city,
      state,
      pincode,
      courier: finalCourier,
      transporterId: transporterId || null,
      carrierType,
      porterDetails: porterDetails || {},
      courierDetails: courierDetails || {},
      warrantyDetails: warrantyDetails || {},
      originWarehouse,
      destinationGstin,
      trackingUrl: finalTrackingUrl,
      awb,

      dispatchDate: dispatchDate ? new Date(dispatchDate) : null,
      deliveryType,
      codAmount: deliveryType === 'COD' ? codAmount : null,
      prepaidAmount: deliveryType === 'Prepaid' ? prepaidAmount : null,
      courierCharges,
      soldBy,
      dispatchType,
      boxes,
      weight,
      dimensions,
      remarks,
      type,
      status: dispatchDate ? 'DISPATCHED' : 'PENDING',
      createdBy: req.user._id,
      tenantId: req.tenantId,
    });
    
    if (carrierType === 'SHIPROCKET') {
      try {
        if (awb || !req.body.originWarehouse?.trim()) throw new Error('Enter the registered Shiprocket pickup location and leave AWB empty.');
        shiprocketService.orderPayload(shipment);
      } catch (error) {
        await session.abortTransaction();
        return res.status(400).json({ message: error.message });
      }
    }
    await shipment.save({ session });
    
    // Create stock ledger entry for OUT
    if (type === 'OUT') {
      const ledgerEntry = new StockLedger({
        productId,
        type: 'OUT',
        quantity: quantity,
        serialNumbers,
        createdBy: req.user._id,
        role: req.user.role,
        tenantId: req.tenantId,
      });
      await ledgerEntry.save({ session });
      
      // Create serial audit entries
      if (serialNumbers.length > 0) {
        const auditEntries = serialNumbers.map(serial => ({
          serial,
          productId,
          action: 'OUT',
          performedBy: req.user._id,
          role: req.user.role,
          tenantId: req.tenantId,
        }));
        await SerialAudit.insertMany(auditEntries, { session });
      }
    }
    
    // Create stock ledger entry for IN (supply)
    if (type === 'IN') {
      const ledgerEntry = new StockLedger({
        productId,
        type: 'IN',
        quantity,
        serialNumbers,
        createdBy: req.user._id,
        role: req.user.role,
        tenantId: req.tenantId,
      });
      await ledgerEntry.save({ session });
      
      // Create serial audit entries
      if (serialNumbers.length > 0) {
        const auditEntries = serialNumbers.map(serial => ({
          serial,
          productId,
          action: 'IN',
          performedBy: req.user._id,
          role: req.user.role,
          tenantId: req.tenantId,
        }));
        await SerialAudit.insertMany(auditEntries, { session });
      }
    }
    
    await session.commitTransaction();

    await logBusinessEvent({
      req,
      action: 'SHIPMENT_CREATED',
      entityType: 'Shipment',
      entityId: shipment._id,
      metadata: {
        type: shipment.type,
        productId: shipment.productId,
        quantity: shipment.quantity,
        customerName: shipment.customerName
      }
    });
    
    res.status(201).json({
      message: type === 'OUT' ? 'Shipment created successfully' : 'Supply recorded successfully',
      shipment
    });
  } catch (error) {
    await session.abortTransaction();
    logger.error('Create shipment error:', { error: error.message, stack: error.stack, tenantId: req.tenantId });
    res.status(500).json({ message: 'Server error' });
  } finally {
    session.endSession();
  }
});

// PATCH /api/shipments/:id/status - Update shipment status
router.patch('/:id/status', requireAuth, requireRole(['ADMIN', 'MANAGER']), validateRequest(schemas.updateShipmentStatus), async (req, res) => {
  try {
    const { status, notes, receivedBy } = req.body;
    
    const validStatuses = ['PENDING', 'DISPATCHED', 'IN_TRANSIT', 'OUT_FOR_DELIVERY', 'DELIVERED', 'RETURNED', 'CANCELLED'];
    if (!validStatuses.includes(status)) {
      return res.status(400).json({ message: 'Invalid status' });
    }
    
    const filter = { _id: req.params.id, tenantId: req.tenantId };

    const shipment = await Shipment.findOne(filter);
    if (!shipment) {
      return res.status(404).json({ message: 'Shipment not found' });
    }
    
    // Non-admin roles can only update their own shipments
    if ((req.user.role === 'USER' || req.user.role === 'MANAGER') && !shipment.createdBy.equals(req.user._id)) {
      return res.status(403).json({ message: 'Access denied' });
    }
    
    // Update status
    shipment.status = status;
    shipment.statusHistory.push({
      status,
      timestamp: new Date(),
      updatedBy: req.user._id,
      notes
    });
    
    if (status === 'DELIVERED') {
      shipment.actualDeliveryDate = new Date();
      if (receivedBy) {
        shipment.receivedBy = receivedBy;
      }
    }
    
    await shipment.save();

    await logBusinessEvent({
      req,
      action: 'SHIPMENT_STATUS_CHANGED',
      entityType: 'Shipment',
      entityId: shipment._id,
      metadata: {
        newStatus: status,
        notes,
        receivedBy
      }
    });

    // Trigger WhatsApp notification on dispatch (non-blocking)
    if (status === 'DISPATCHED' && shipment.phone) {
      setImmediate(async () => {
        try {
          const Tenant = require('../models/Tenant');
          const tenant = await Tenant.findById(req.tenantId).select('settings').lean();
          if (tenant?.settings?.whatsappAlertsEnabled) {
            const whatsAppNotifier = require('../ai/whatsapp/whatsapp-notifier');
            await whatsAppNotifier.notifyShipmentDispatched({
              tenantId: req.tenantId,
              shipment,
              recipientPhone: shipment.phone,
              trackingUrl: shipment.trackingUrl
            });
          }
        } catch (dispatchAlertErr) {
          logger.error('Failed to trigger shipment dispatch WhatsApp notification:', dispatchAlertErr.message);
        }
      });
    }
    
    res.json({
      message: 'Status updated successfully',
      shipment
    });
  } catch (error) {
    logger.error('Update status error:', { error: error.message, stack: error.stack, tenantId: req.tenantId });
    res.status(500).json({ message: 'Server error' });
  }
});

// PUT /api/shipments/:id - Update shipment details
router.put('/:id', requireAuth, requireRole(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const filter = { _id: req.params.id, tenantId: req.tenantId };

    const shipment = await Shipment.findOne(filter);
    if (!shipment) {
      return res.status(404).json({ message: 'Shipment not found' });
    }
    
    // Users can only update their own shipments
    if (req.user.role === 'USER' && !shipment.createdBy.equals(req.user._id)) {
      return res.status(403).json({ message: 'Access denied' });
    }
    
    // Can't update delivered/cancelled shipments
    if (['DELIVERED', 'CANCELLED'].includes(shipment.status)) {
      return res.status(400).json({ message: 'Cannot update completed shipments' });
    }
    
    const allowedUpdates = [
      'courier', 'transporterId', 'trackingUrl', 'awb', 'dispatchDate', 'courierCharges', 'boxes',
      'weight', 'dimensions', 'remarks', 'expectedDeliveryDate'
    ];
    
    allowedUpdates.forEach(field => {
      if (req.body[field] !== undefined) {
        shipment[field] = req.body[field];
      }
    });

    if (shipment.transporterId && shipment.awb && !req.body.trackingUrl) {
      const tFilter = { _id: shipment.transporterId, tenantId: req.tenantId };
      const carrier = await Transporter.findOne(tFilter);
      if (carrier && carrier.trackingUrlPattern) {
        shipment.trackingUrl = carrier.trackingUrlPattern.replace(/\{awb\}|\{trackingNumber\}|\{tracking_number\}/gi, shipment.awb.trim());
      }
    }
    
    await shipment.save();

    await logBusinessEvent({
      req,
      action: 'SHIPMENT_STATUS_CHANGED',
      entityType: 'Shipment',
      entityId: shipment._id,
      metadata: {
        action: 'UPDATED',
        carrierType: shipment.carrierType,
        awb: shipment.awb
      }
    });
    
    res.json({
      message: 'Shipment updated successfully',
      shipment
    });
  } catch (error) {
    logger.error('Update shipment error:', { error: error.message, stack: error.stack, tenantId: req.tenantId });
    res.status(500).json({ message: 'Server error' });
  }
});

// DELETE /api/shipments/:id - Cancel/Delete shipment (Admin only)
router.delete('/:id', requireAuth, requireRole(['ADMIN']), async (req, res) => {
  try {
    const filter = { _id: req.params.id, tenantId: req.tenantId };

    const shipment = await Shipment.findOne(filter);
    if (!shipment) {
      return res.status(404).json({ message: 'Shipment not found' });
    }
    
    // Only pending shipments can be deleted
    if (shipment.status !== 'PENDING') {
      return res.status(400).json({ message: 'Only pending shipments can be deleted' });
    }
    
    await Shipment.findOneAndDelete(filter);

    await logBusinessEvent({
      req,
      action: 'SHIPMENT_STATUS_CHANGED',
      entityType: 'Shipment',
      entityId: shipment._id,
      metadata: {
        action: 'DELETED',
        status: shipment.status
      }
    });
    
    res.json({ message: 'Shipment deleted successfully' });
  } catch (error) {
    logger.error('Delete shipment error:', { error: error.message, stack: error.stack, tenantId: req.tenantId });
    res.status(500).json({ message: 'Server error' });
  }
});

module.exports = router;
