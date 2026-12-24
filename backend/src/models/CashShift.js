'use strict';

const mongoose = require('mongoose');
const tenantIsolationPlugin = require('../middleware/tenantIsolationPlugin');

const cashMovementSchema = new mongoose.Schema({
  type: {
    type: String,
    enum: ['DEPOSIT', 'WITHDRAWAL', 'CASH_REFUND'],
    required: true,
  },
  amountPaise: {
    type: Number,
    required: true,
    min: 1,
  },
  reason: {
    type: String,
    trim: true,
    default: '',
  },
  referenceId: {
    type: mongoose.Schema.Types.ObjectId,
    default: null,
  },
  recordedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
  },
  recordedAt: {
    type: Date,
    default: Date.now,
  },
}, { _id: true });

const cashShiftSchema = new mongoose.Schema({
  shiftNumber: {
    type: String,
    required: true,
    trim: true,
    uppercase: true,
  },
  counterCode: {
    type: String,
    required: true,
    trim: true,
    uppercase: true,
    default: 'COUNTER-1',
  },
  warehouseId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Warehouse',
    default: null,
  },
  status: {
    type: String,
    enum: ['OPEN', 'CLOSED'],
    default: 'OPEN',
    index: true,
  },
  openedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
  },
  openedAt: {
    type: Date,
    default: Date.now,
    required: true,
  },
  counterBillCount: { type: Number, default: 0 },
  openingFloatPaise: {
    type: Number,
    default: 0,
    min: 0,
  },
  closedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null,
  },
  closedAt: {
    type: Date,
    default: null,
  },
  expectedCashPaise: {
    type: Number,
    default: 0,
  },
  countedCashPaise: {
    type: Number,
    default: null,
  },
  variancePaise: {
    type: Number,
    default: 0,
  },
  varianceApprovalStatus: {
    type: String,
    enum: ['NONE', 'PENDING_REVIEW', 'APPROVED'],
    default: 'NONE',
  },
  varianceApprovedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null,
  },
  varianceApprovedAt: {
    type: Date,
    default: null,
  },
  varianceNotes: {
    type: String,
    trim: true,
    default: '',
  },
  cashMovements: {
    type: [cashMovementSchema],
    default: [],
  },
  tenantId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Tenant',
    required: true,
    index: true,
  },
}, {
  timestamps: true,
});

// Enforces maximum ONE active (OPEN) shift per counter per tenant
cashShiftSchema.index(
  { tenantId: 1, counterCode: 1 },
  { unique: true, partialFilterExpression: { status: 'OPEN' } }
);
cashShiftSchema.index({ tenantId: 1, shiftNumber: 1 }, { unique: true });
cashShiftSchema.index({ tenantId: 1, openedAt: -1 });

cashShiftSchema.plugin(tenantIsolationPlugin);

module.exports = mongoose.model('CashShift', cashShiftSchema);
