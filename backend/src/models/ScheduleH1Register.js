const mongoose = require('mongoose');
const tenantIsolationPlugin = require('../middleware/tenantIsolationPlugin');

/**
 * Schedule H1 Drug Register
 * ─────────────────────────
 * Statutory register required under Drugs Rules for Schedule H1 medicines.
 */
const scheduleH1RegisterSchema = new mongoose.Schema({
  invoiceId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Invoice',
    required: true,
    index: true,
  },
  invoiceNumber: {
    type: String,
    required: true,
    trim: true,
  },
  patientName: {
    type: String,
    required: true,
    trim: true,
  },
  patientPhone: {
    type: String,
    trim: true,
    default: '',
  },
  doctorName: {
    type: String,
    required: true,
    trim: true,
  },
  prescriptionRef: {
    type: String,
    trim: true,
    default: '',
  },
  productId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Item',
    required: true,
  },
  medicineName: {
    type: String,
    required: true,
    trim: true,
  },
  lotId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'InventoryLot',
    required: true,
  },
  batchNumber: {
    type: String,
    required: true,
    trim: true,
  },
  quantityDispensed: {
    type: Number,
    required: true,
    min: 1,
  },
  dispensedAt: {
    type: Date,
    default: Date.now,
    index: true,
  },
  dispensedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
  },
  tenantId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Tenant',
    required: true,
    index: true,
  },
}, { timestamps: true });

scheduleH1RegisterSchema.index({ tenantId: 1, dispensedAt: -1 });
scheduleH1RegisterSchema.plugin(tenantIsolationPlugin);

module.exports = mongoose.model('ScheduleH1Register', scheduleH1RegisterSchema);
