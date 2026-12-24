const mongoose = require('mongoose');

/**
 * Platform-Wide Idempotency Record
 * ──────────────────────────────────
 * Guarantees exactly-once side effects for checkout, batch receiving,
 * and return mutations across network retries or double-clicks.
 */
const idempotencyRecordSchema = new mongoose.Schema({
  tenantId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Tenant',
    required: true,
    index: true,
  },
  actorId: mongoose.Schema.Types.ObjectId,
  endpoint: {
    type: String,
    required: true,
    trim: true,
  },
  key: {
    type: String,
    required: true,
    trim: true,
  },
  requestHash: {
    type: String,
    required: true,
  },
  status: {
    type: String,
    enum: ['PROCESSING', 'COMPLETED'],
    default: 'PROCESSING',
  },
  responseStatus: {
    type: Number,
    default: 200,
  },
  responseBody: {
    type: mongoose.Schema.Types.Mixed,
    default: null,
  },
  expiresAt: {
    type: Date,
    default: () => new Date(Date.now() + 24 * 60 * 60 * 1000),
    index: { expireAfterSeconds: 0 },
  },
}, { timestamps: true });

idempotencyRecordSchema.index({ tenantId: 1, endpoint: 1, key: 1 }, { unique: true });

module.exports = mongoose.model('IdempotencyRecord', idempotencyRecordSchema);
