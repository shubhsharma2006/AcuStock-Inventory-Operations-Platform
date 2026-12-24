const mongoose = require('mongoose');

/**
 * AuditLog Model - Production Ready
 * Tracks all security-sensitive actions for compliance and auditing
 */
const auditLogSchema = new mongoose.Schema({
  // Action type
  action: {
    type: String,
    enum: [
      // Pharmacy operations
      'PHARMACY_BATCH_RECEIVED',
      'PHARMACY_COUNTER_BILL_ISSUED',
      'PHARMACY_BATCH_QUARANTINED',
      'PHARMACY_BATCH_RELEASED',
      'PHARMACY_BATCH_RECALLED',
      'PHARMACY_SUPPLIER_CSV_COMMITTED',
      'PHARMACY_OPENING_STOCK_IMPORTED',
      'PHARMACY_COUNTER_RETURN_ISSUED',
      'PHARMACY_SUPPLIER_RTV',
      'PHARMACY_BUYER_COMPLIANCE_UPDATED',
      'PHARMACY_TRADE_ORDER_CREATED',
      'PHARMACY_TRADE_ORDER_CONFIRMED',
      'PHARMACY_TRADE_ORDER_DISPATCHED',
      'PHARMACY_TRADE_ORDER_CANCELLED',

      // Password Events
      'PASSWORD_CHANGED',
      'PASSWORD_RESET_BY_ADMIN',
      'PASSWORD_RESET_BY_MANAGER',
      'PASSWORD_RESET_REQUESTED',
      'PASSWORD_RESET_COMPLETED',
      
      // Login Events
      'LOGIN_SUCCESS',
      'LOGIN_FAILED',
      'LOGIN_BLOCKED_INACTIVE',
      'LOGIN_BLOCKED_LOCKED',
      'LOGIN_BLOCKED_FORCE_RESET',
      'LOGOUT',
      'FORCE_LOGOUT',
      
      // Account Events
      'ACCOUNT_CREATED',
      'ACCOUNT_ACTIVATED',
      'ACCOUNT_DEACTIVATED',
      'ACCOUNT_DELETED',
      'ACCOUNT_LOCKED',
      'ACCOUNT_UNLOCKED',
      
      // Role Events
      'ROLE_CHANGED',
      
      // Impersonation & Offboarding Events
      'IMPERSONATION_STARTED',
      'IMPERSONATION_ENDED',
      'EMPLOYEE_OFFBOARDED',
      'USER_OFFBOARDED',
      'USER_ACTIVATED',
      'USER_DEACTIVATED',
      'CUSTOM_PERMISSIONS_UPDATE',

      // Session Events
      'SESSION_INVALIDATED',
      'ALL_SESSIONS_INVALIDATED',

      // 2FA Security Events
      '2FA_SETUP_STARTED',
      '2FA_ENABLE_FAILED',
      '2FA_ENABLED',
      '2FA_DISABLED',
      '2FA_LOGIN_FAILED',
      '2FA_LOGIN_SUCCESS',

      // Business & Inventory Events
      'ITEM_CREATED',
      'ITEM_UPDATED',
      'ITEM_DELETED',
      'ITEM_IMPORTED',
      'STOCK_IN',
      'STOCK_OUT',
      'INVENTORY_ADJUSTMENT_CREATED',
      'INVENTORY_ADJUSTMENT_SUBMITTED',
      'INVENTORY_ADJUSTMENT_APPROVED_AND_POSTED',
      'INVENTORY_ADJUSTMENT_REJECTED',
      'CRM_QUOTE_APPROVED',
      'CRM_CONSENT_UPDATED',
      'STOCK_ADJUSTED',
      'STOCK_TRANSFER',
      'PO_CREATED',
      'PO_RECEIVED',
      'PO_STATUS_CHANGED',
      'SO_CREATED',
      'SO_DISPATCHED',
      'SO_STATUS_CHANGED',
      'COMPANY_CREATED',
      'COMPANY_UPDATED',
      'COMPANY_DELETED',
      'SHIPMENT_CREATED',
      'SHIPMENT_STATUS_CHANGED',
      'SETTING_CHANGED',
      'PERMISSION_UPDATED',
      'CRM_CUSTOMER_EXPORT',
      'PERMISSION_UPDATE',
      'USER_INVITED',
      'PLAN_UPGRADED',
      'PLAN_DOWNGRADED',
      'PAYMENT_COMPLETED',
      'PAYMENT_REFUNDED',
      'WARRANTY_CLAIMED',
      // Batch & Lot Events
      'LOT_CREATED',
      'LOT_BLOCKED',
      'LOT_UNBLOCKED',
      // Package & Fulfillment Events
      'PACKAGE_CREATED',
      'PACKAGE_DISPATCHED',
      'PACKAGE_CANCELLED',
      'PO_CREATED_FROM_BACKORDER',
      // Shipping Label Events
      'LABEL_GENERATED',
      'LABEL_REGENERATED',
      // Product Gallery Events
      'IMAGE_UPLOADED',
      'IMAGE_DELETED',
      'IMAGE_REORDERED',
      'IMAGE_PRIMARY_SET',
      'IMAGES_BULK_IMPORTED',
      // AI Operations Events
      'AI_COPILOT_QUERY',
      'AI_TOOL_EXECUTED',
      'AI_DRAFT_PO_CREATED',
      'AI_RECOMMENDATION_DISPATCHED',
      'AI_OCR_PROCESSED',
      // API Key Events
      'API_KEY_CREATED',
      'API_KEY_REVOKED',
      'API_KEY_DELETED',
      // Webhook Events
      'WEBHOOK_SUBSCRIPTION_CREATED',
      'WEBHOOK_SUBSCRIPTION_DELETED',
      // Backup Events
      'BACKUP_CREATED',
      'BACKUP_DOWNLOADED',
      'BACKUP_RESTORED',
      'BACKUP_DELETED',
      'BACKUP_PRUNED',
      // Stock Reservation Events
      'STOCK_RESERVED',
      'STOCK_RESERVATION_RELEASED'
    ],
    required: true,
    index: true
  },
  
  // User who performed the action (null for system actions)
  performedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    index: true
  },
  performedByName: {
    type: String
  },
  performedByRole: {
    type: String,
    enum: ['SUPER_ADMIN', 'ADMIN', 'MANAGER', 'USER', 'SYSTEM']
  },
  
  // Target user (for actions performed on other users)
  targetUser: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    index: true
  },
  targetUserName: {
    type: String
  },
  targetUserRole: {
    type: String
  },
  targetRole: {
    type: String
  },

  // Impersonation Tracking
  isImpersonated: {
    type: Boolean,
    default: false,
    index: true
  },
  impersonatorId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null,
    index: true
  },

  // Polymorphic entity reference — links the log to its business source record
  entityType: {
    type: String,
    enum: [
      'Item',
      'StockLedger',
      'PurchaseOrder',
      'SalesOrder',
      'Company',
      'Shipment',
      'StockTransfer',
      'Warranty',
      'Tenant',
      'Permission',
      'User',
      'InventoryAdjustment',
      'CrmDeal',
      'InventoryLot',
      'Invoice',
      'VendorBill',
      'ImportHistory',
      'CreditNote',
      'RMA',
      'Package',
      'StockReservation',
      'ShippingLabel',
      'ApiKey',
      'WebhookSubscription',
      'Backup',
      null
    ],
    default: null,
    index: true
  },
  entityId: {
    type: mongoose.Schema.Types.ObjectId,
    default: null,
    index: true
  },

  // Change snapshot — stores before/after diff and summary
  changes: {
    before: { type: mongoose.Schema.Types.Mixed, default: null },
    after:  { type: mongoose.Schema.Types.Mixed, default: null },
    summary: { type: String, maxlength: 500 }
  },
  
  // Additional details
  details: {
    type: mongoose.Schema.Types.Mixed
  },
  
  // IP Address and User Agent for security tracking
  ipAddress: {
    type: String
  },
  userAgent: {
    type: String
  },
  
  // Severity level for filtering
  severity: {
    type: String,
    enum: ['INFO', 'WARNING', 'CRITICAL'],
    default: 'INFO'
  },
  
  // Timestamp
  createdAt: {
    type: Date,
    default: Date.now
  },
  tenantId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Tenant',
    required: false,
    default: null,
    index: true
  },

  // ── Cryptographic Merkle Hash Chain Fields ──────────────────────────
  sequenceNumber: {
    type: Number,
    required: true,
    index: true
  },
  previousHash: {
    type: String,
    required: true,
    default: '0000000000000000000000000000000000000000000000000000000000000000'
  },
  currentHash: {
    type: String,
    required: true,
    index: true
  }
}, {
  timestamps: false // We manage createdAt manually
});

// Compound indexes for efficient queries
auditLogSchema.index({ tenantId: 1, sequenceNumber: 1 });
auditLogSchema.index({ tenantId: 1, createdAt: -1 });
auditLogSchema.index({ tenantId: 1, action: 1, createdAt: -1 });
auditLogSchema.index({ tenantId: 1, entityType: 1, entityId: 1, createdAt: -1 });
auditLogSchema.index({ action: 1, createdAt: -1 });
auditLogSchema.index({ targetUser: 1, action: 1, createdAt: -1 });
auditLogSchema.index({ performedBy: 1, createdAt: -1 });

// Immutability Hook: Prevent update mutations on existing AuditLog entries
const blockMutation = function (next) {
  if (this.getOptions && this.getOptions().allowAuditLogMutation) {
    return next();
  }
  const err = new Error('AUDIT_LOG_IMMUTABLE: Audit logs are tamper-proof and cannot be modified.');
  err.code = 'AUDIT_LOG_IMMUTABLE';
  return next(err);
};

auditLogSchema.pre('updateOne', blockMutation);
auditLogSchema.pre('updateMany', blockMutation);
auditLogSchema.pre('findOneAndUpdate', blockMutation);
auditLogSchema.pre('replaceOne', blockMutation);

// TTL index - Auto delete logs after 1 year (configurable)
auditLogSchema.index({ createdAt: 1 }, { expireAfterSeconds: 365 * 24 * 60 * 60 });

/**
 * Static method to log an audit event with cryptographic chaining
 */
auditLogSchema.statics.logEvent = async function(data) {
  try {
    const tenantId = data.tenantId || null;
    const createdAt = data.createdAt ? new Date(data.createdAt) : new Date();

    // Find the latest log in the chain for this tenant to establish linkage
    const query = tenantId ? { tenantId } : { tenantId: null };
    const latest = await this.findOne(query)
      .sort({ sequenceNumber: -1, createdAt: -1 })
      .setOptions({ skipTenantIsolation: true })
      .lean();

    const sequenceNumber = latest && typeof latest.sequenceNumber === 'number'
      ? latest.sequenceNumber + 1
      : 1;

    const previousHash = latest && latest.currentHash
      ? latest.currentHash
      : '0000000000000000000000000000000000000000000000000000000000000000';

    const { computeAuditHash } = require('../services/auditIntegrity.service');

    const currentHash = computeAuditHash({
      tenantId,
      sequenceNumber,
      previousHash,
      createdAt,
      action: data.action,
      performedBy: data.performedBy,
      targetUser: data.targetUser,
      entityId: data.entityId,
      details: data.details,
      ipAddress: data.ipAddress
    });

    const payload = {
      ...data,
      tenantId,
      createdAt,
      sequenceNumber,
      previousHash,
      currentHash
    };

    const log = new this(payload);
    if (!payload.tenantId) {
      log.$locals = { skipTenantIsolation: true };
    }
    await log.save();
    
    // Also log to console for development
    if (process.env.NODE_ENV !== 'production') {
      console.log(`[AUDIT #seq:${sequenceNumber}] ${data.action}: ${data.targetUserName || 'N/A'} by ${data.performedByName || 'SYSTEM'}`);
    }
    
    return log;
  } catch (error) {
    console.error('Failed to create audit log:', error);
    // Don't throw - audit logging should never break the main flow
    return null;
  }
};

/**
 * Static method to log password change
 */
auditLogSchema.statics.logPasswordChange = async function(targetUser, performedBy, changedBy, req) {
  return this.logEvent({
    action: 'PASSWORD_CHANGED',
    performedBy: performedBy?._id,
    performedByName: performedBy?.name || 'SELF',
    performedByRole: performedBy?.role || targetUser.role,
    targetUser: targetUser._id,
    targetUserName: targetUser.name,
    targetUserRole: targetUser.role,
    details: {
      changedBy: changedBy, // 'SELF', 'ADMIN', 'MANAGER'
      timestamp: new Date()
    },
    ipAddress: req?.ip || req?.connection?.remoteAddress,
    userAgent: req?.get?.('User-Agent'),
    severity: 'INFO'
  });
};

/**
 * Static method to log password reset by admin/manager
 */
auditLogSchema.statics.logPasswordReset = async function(targetUser, performedBy, req) {
  const isSuperAdmin = performedBy.role === 'SUPER_ADMIN';
  const isAdmin      = performedBy.role === 'ADMIN' || isSuperAdmin;
  const action = isAdmin ? 'PASSWORD_RESET_BY_ADMIN' : 'PASSWORD_RESET_BY_MANAGER';
  return this.logEvent({
    action,
    performedBy: performedBy._id,
    performedByName: performedBy.name,
    performedByRole: performedBy.role,
    targetUser: targetUser._id,
    targetUserName: targetUser.name,
    targetUserRole: targetUser.role,
    details: {
      forceResetRequired: true,
      timestamp: new Date()
    },
    ipAddress: req?.ip || req?.connection?.remoteAddress,
    userAgent: req?.get?.('User-Agent'),
    severity: 'WARNING'
  });
};

/**
 * Static method to log failed login attempt
 */
auditLogSchema.statics.logFailedLogin = async function(identifier, role, reason, req, tenantId = null) {
  return this.logEvent({
    action: 'LOGIN_FAILED',
    performedByRole: 'SYSTEM',
    details: {
      identifier: identifier,
      role: role,
      reason: reason,
      timestamp: new Date()
    },
    ipAddress: req?.ip || req?.connection?.remoteAddress,
    userAgent: req?.get?.('User-Agent'),
    tenantId: tenantId || null,
    severity: 'WARNING'
  });
};

/**
 * Static method to log successful login
 */
auditLogSchema.statics.logSuccessfulLogin = async function(user, req) {
  return this.logEvent({
    action: 'LOGIN_SUCCESS',
    performedBy: user._id,
    performedByName: user.name,
    performedByRole: user.role,
    targetUser: user._id,
    targetUserName: user.name,
    targetUserRole: user.role,
    ipAddress: req?.ip || req?.connection?.remoteAddress,
    userAgent: req?.get?.('User-Agent'),
    tenantId: user.tenantId || null,
    severity: 'INFO'
  });
};

const tenantIsolationPlugin = require('../middleware/tenantIsolationPlugin');
auditLogSchema.plugin(tenantIsolationPlugin);

module.exports = mongoose.model('AuditLog', auditLogSchema);
