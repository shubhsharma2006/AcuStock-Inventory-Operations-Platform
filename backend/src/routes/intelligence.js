'use strict';

const express = require('express');
const { requireAuth, requireRole, requireTenantId, validateObjectId } = require('../middleware/auth');
const { idempotency, commitMutation } = require('../middleware/idempotency');
const {
  runLossPreventionScan,
  approveAndExecuteAction,
  dismissAction,
  getDailyHealthReport,
} = require('../services/lossPreventionService');
const {
  getSmartPurchasingPlan,
  createDraftPurchaseOrdersFromPlan,
} = require('../ai/forecasting/demandForecastService');
const {
  previewSoftwareMigration,
  commitSoftwareMigration,
} = require('../services/migrationService');

const { requireModuleAccess } = require('../middleware/requireModuleAccess');
const { requireActions, requireBranch, branches } = require('../middleware/businessActions');
const Warehouse = require('../models/Warehouse');
const router = express.Router();
router.use(requireTenantId);
router.use(requireAuth);

function assignedWarehouseScope(req) {
  if (['ADMIN', 'SUPER_ADMIN'].includes(req.userRole)) return null;
  const list = branches(req.user);
  return list.length ? list : null;
}

// GET /api/intelligence/health-report - Morning Business Health Report & Realized Savings
router.get('/health-report', requireRole(['ADMIN', 'SUPER_ADMIN', 'MANAGER']), requireModuleAccess('reports', 'READ_ONLY', 'intelligence.health.read'), async (req, res) => {
  try {
    const report = await getDailyHealthReport({ tenantId: req.tenantId, warehouseIds: assignedWarehouseScope(req) });
    return res.json({ success: true, ...report });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/intelligence/scan - Run on-demand Business Loss Prevention scan
router.post('/scan', requireRole(['ADMIN', 'SUPER_ADMIN', 'MANAGER']), requireModuleAccess('reports', 'FULL_ACCESS', 'intelligence.action.approve'), async (req, res) => {
  try {
    const result = await runLossPreventionScan({ tenantId: req.tenantId, warehouseIds: assignedWarehouseScope(req) });
    return res.json({ success: true, ...result });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/intelligence/actions/:id/approve - 1-Click Approve & Execute staged corrective action
router.post('/actions/:id/approve', requireRole(['ADMIN', 'SUPER_ADMIN', 'MANAGER']), requireModuleAccess('reports', 'FULL_ACCESS', 'intelligence.action.approve'), validateObjectId('id'), idempotency({ required: true }), async (req, res) => {
  try {
    const action = await commitMutation(req, approveAndExecuteAction, {
      tenantId: req.tenantId,
      actionId: req.params.id,
      userId: req.user._id,
      userRole: req.userRole,
      allowedWarehouseIds: assignedWarehouseScope(req),
    }, 200, 'action');
    return res.json({ success: true, action });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ success: false, error: err.message });
  }
});

// POST /api/intelligence/actions/:id/dismiss - Dismiss a staged recommendation
router.post('/actions/:id/dismiss', requireRole(['ADMIN', 'SUPER_ADMIN', 'MANAGER']), requireModuleAccess('reports', 'FULL_ACCESS', 'intelligence.action.approve'), validateObjectId('id'), async (req, res) => {
  try {
    const action = await dismissAction({
      tenantId: req.tenantId,
      actionId: req.params.id,
      userId: req.user._id,
      allowedWarehouseIds: assignedWarehouseScope(req),
      reason: req.body?.reason || 'Dismissed by manager',
    });
    return res.json({ success: true, action });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ success: false, error: err.message });
  }
});

// GET /api/intelligence/purchasing-plan - Velocity demand forecast + supplier price comparison + budget cap
router.get('/purchasing-plan', requireRole(['ADMIN', 'SUPER_ADMIN', 'MANAGER']), requireModuleAccess('purchase-orders', 'READ_ONLY', 'intelligence.health.read'), async (req, res) => {
  try {
    const budgetRupees = Number(req.query.budgetRupees) || 0;
    const targetCoverDays = Number(req.query.targetCoverDays) || 30;
    const plan = await getSmartPurchasingPlan({
      tenantId: req.tenantId,
      warehouseIds: assignedWarehouseScope(req),
      budgetPaise: Math.round(budgetRupees * 100),
      targetCoverDays,
    });
    return res.json({ success: true, ...plan });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/intelligence/purchasing-plan/create-pos - Stage draft POs grouped by best supplier
router.post('/purchasing-plan/create-pos', requireRole(['ADMIN', 'SUPER_ADMIN', 'MANAGER']), requireModuleAccess('purchase-orders', 'FULL_ACCESS', 'intelligence.purchasing.create'), requireBranch('warehouseId'), idempotency({ required: true }), async (req, res) => {
  try {
    const purchaseOrders = await commitMutation(req, createDraftPurchaseOrdersFromPlan, {
      tenantId: req.tenantId,
      userId: req.user._id,
      lines: req.body?.lines || [],
    }, 201, 'purchaseOrders');
    return res.status(201).json({ success: true, purchaseOrders });
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message });
  }
});

// POST /api/intelligence/migration/preview - Preview Marg ERP / Vyapar / Excel CSV migration
router.post('/migration/preview', requireRole(['ADMIN', 'SUPER_ADMIN']), requireModuleAccess('stock-in', 'FULL_ACCESS', 'intelligence.migration.commit'), async (req, res) => {
  try {
    const { preset = 'MARG_ERP', csvText = '' } = req.body || {};
    const preview = await previewSoftwareMigration({
      tenantId: req.tenantId,
      preset,
      csvText,
    });
    return res.json({ success: true, ...preview });
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message });
  }
});

// POST /api/intelligence/migration/commit - Atomic Day-1 migration commit
router.post('/migration/commit', requireModuleAccess('stock-in','FULL_ACCESS'),
  requireActions('inventory.stock.receive','pharmacy.batch.receive','intelligence.migration.commit'), requireBranch('warehouseId'), requireRole(['ADMIN', 'SUPER_ADMIN']), idempotency({ required: true }), async (req, res) => {
  try {
    const { preset = 'MARG_ERP', warehouseId = null, rows = [] } = req.body || {};
    if (typeof warehouseId !== 'string' || !/^[a-f0-9]{24}$/i.test(warehouseId) ||
        !await Warehouse.exists({_id:warehouseId,tenantId:req.tenantId,isActive:true}) ||
        !Array.isArray(rows) || rows.some(row => !row || (row.warehouseId != null && row.warehouseId !== warehouseId))) {
      return res.status(400).json({error:'Select one active warehouse for this migration.'});
    }
    const result = await commitMutation(req, commitSoftwareMigration, {
      tenantId: req.tenantId,
      userId: req.user._id,
      userRole: req.userRole,
      preset,
      warehouseId,
      rows,
    }, 201);
    return res.status(201).json({ success: true, ...result });
  } catch (err) {
    return res.status(err.statusCode || 400).json({ success: false, error: err.message });
  }
});

module.exports = router;
