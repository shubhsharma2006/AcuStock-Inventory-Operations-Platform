'use strict';

const mongoose = require('mongoose');
const tenantIsolationPlugin = require('../middleware/tenantIsolationPlugin');

const lossPreventionActionSchema = new mongoose.Schema({
  actionType: {
    type: String,
    enum: [
      'EXPIRY_RTV',
      'BRANCH_REDISTRIBUTION',
      'SUPPLIER_OVERCHARGE',
      'FRAUD_REFUND_ANOMALY',
      'UNAUTHORIZED_DISCOUNT',
      'CASH_SHIFT_VARIANCE',
      'DEAD_STOCK_LIQUIDATION',
    ],
    required: true,
    index: true,
  },
  status: {
    type: String,
    enum: ['OPEN', 'APPROVED_EXECUTED', 'DISMISSED', 'EXPIRED'],
    default: 'OPEN',
    index: true,
  },
  severity: {
    type: String,
    enum: ['CRITICAL', 'HIGH', 'MEDIUM'],
    default: 'HIGH',
  },
  title: { type: String, required: true, trim: true, maxlength: 200 },
  summary: { type: String, required: true, trim: true, maxlength: 600 },
  atRiskPaise: { type: Number, default: 0, min: 0 },
  recoverablePaise: { type: Number, default: 0, min: 0 },
  realizedSavingsPaise: { type: Number, default: 0, min: 0 },
  savingsVerificationStatus: {
    type: String,
    enum: ['UNVERIFIED', 'STAGED', 'VERIFIED_REALIZED'],
    default: 'UNVERIFIED',
    index: true,
  },
  stagedSavingsPaise: { type: Number, default: 0, min: 0 },
  verifiedSavingsPaise: { type: Number, default: 0, min: 0 },
  verifiedAt: { type: Date, default: null },
  dedupeKey: { type: String, required: true, trim: true },
  payload: { type: mongoose.Schema.Types.Mixed, default: {} },
  executedEntityType: { type: String, trim: true, default: '' },
  executedEntityId: { type: mongoose.Schema.Types.ObjectId, default: null },
  approvedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  approvedAt: { type: Date, default: null },
  dismissedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  dismissedReason: { type: String, trim: true, default: '' },
  tenantId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Tenant',
    required: true,
    index: true,
  },
}, { timestamps: true });

lossPreventionActionSchema.index(
  { tenantId: 1, dedupeKey: 1 },
  { unique: true, partialFilterExpression: { status: 'OPEN' } }
);
lossPreventionActionSchema.index({ tenantId: 1, status: 1, recoverablePaise: -1 });

lossPreventionActionSchema.plugin(tenantIsolationPlugin);

module.exports = mongoose.model('LossPreventionAction', lossPreventionActionSchema);
