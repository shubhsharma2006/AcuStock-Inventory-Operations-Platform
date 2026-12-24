const crypto = require('crypto');
const IdempotencyRecord = require('../models/IdempotencyRecord');
const logger = require('../utils/logger');

function computeRequestHash(body) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(body || {}))
    .digest('hex');
}

/**
 * Express middleware enforcing platform-wide idempotency via `Idempotency-Key` header.
 * - If key is absent, proceeds normally (opt-in or required via `{ required: true }`).
 * - If key exists with a different payload hash, returns 409 Conflict.
 * - If key exists and COMPLETED, replays cached responseStatus & responseBody.
 */
function idempotency({ required = false, transactionalCheckout = false } = {}) {
  return async (req, res, next) => {
    const rawKey = req.headers['idempotency-key'] || req.body?.idempotencyKey;
    if (!rawKey || typeof rawKey !== 'string' || !rawKey.trim()) {
      if (required) {
        return res.status(400).json({
          success: false,
          error: 'Idempotency-Key header is required for this operation.',
          code: 'IDEMPOTENCY_KEY_REQUIRED',
        });
      }
      return next();
    }

    const key = rawKey.trim().slice(0, 128);
    const endpoint = `${req.method}:${req.baseUrl}${req.path}`;
    const requestHash = computeRequestHash(req.body);
    const tenantId = req.tenantId;

    if (!tenantId) {
      return next();
    }

    try {
      const existing = await IdempotencyRecord.findOne({ tenantId, endpoint, key }).lean();
      if (existing) {
        if (existing.actorId && String(existing.actorId) !== String(req.user?._id)) {
          return res.status(409).json({ error: 'Request key belongs to another user.' });
        }
        const cashier = existing.responseBody?.invoice?.createdBy;
        if (transactionalCheckout && cashier && String(cashier) !== String(req.user?._id)) {
          return res.status(409).json({ success: false, error: 'Checkout key belongs to another cashier.' });
        }
        if (existing.requestHash !== requestHash) {
          return res.status(409).json({
            success: false,
            error: 'Idempotency-Key already used with a different request payload.',
            code: 'IDEMPOTENCY_CONFLICT',
          });
        }
        if (existing.status === 'COMPLETED') {
          return res.status(existing.responseStatus || 200).json({
            ...existing.responseBody,
            idempotentReplay: true,
          });
        }
        return res.status(409).json({
          success: false,
          error: 'A request with this Idempotency-Key is currently in progress.',
          code: 'IDEMPOTENCY_IN_PROGRESS',
        });
      }

      if (transactionalCheckout) {
        req.checkoutRequest = { endpoint, key, requestHash };
        return next();
      }
      req.mutationClaim = { tenantId, endpoint, key, requestHash, actorId: req.user?._id };
      return next();
    } catch (err) {
      logger.error('Idempotency lookup failed', { code: err.code });
      return res.status(503).json({ success: false, error: 'Unable to check previous request. Retry with the same key.' });
    }
  };
}

// Claim and result share the mutation transaction. A lost HTTP connection
// has no bearing on commit, and aborted writes leave the key available.
async function commitMutation(req, operation, args, status, field) {
  if (!req.mutationClaim) return operation(args);
  return IdempotencyRecord.db.transaction(async session => {
    let claim;
    try {
      [claim] = await IdempotencyRecord.create([req.mutationClaim], { session });
    } catch (error) {
      if (error.code !== 11000) throw error;
      throw Object.assign(new Error('Request already claimed. Retry with the same key.'), {
        statusCode: 409, code: 'IDEMPOTENCY_IN_PROGRESS',
      });
    }
    const result = await operation({ ...args, session });
    claim.status = 'COMPLETED';
    claim.responseStatus = status;
    claim.responseBody = field ? { success: true, [field]: result } : { success: true, ...result };
    await claim.save({ session });
    return result;
  });
}

module.exports = { idempotency, computeRequestHash, commitMutation };
