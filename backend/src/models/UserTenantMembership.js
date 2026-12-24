const mongoose = require('mongoose');

/**
 * UserTenantMembership — Multi-Business Workspace Access
 * ──────────────────────────────────────────────────────
 * Allows an owner or multi-branch manager to belong to multiple independent
 * Tenant workspaces (e.g., 1 Retail Pharmacy + 1 Pharma Wholesale) from one account.
 */
const userTenantMembershipSchema = new mongoose.Schema({
  userId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    index: true,
  },
  tenantId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Tenant',
    required: true,
    index: true,
  },
  role: {
    type: String,
    enum: ['ADMIN', 'MANAGER', 'USER'],
    default: 'ADMIN',
  },
  assignedWarehouses: [{type: mongoose.Schema.Types.ObjectId, ref: 'Warehouse'}],
  isDefault: {
    type: Boolean,
    default: false,
  },
  isActive: {
    type: Boolean,
    default: true,
  },
}, { timestamps: true });

userTenantMembershipSchema.index({ userId: 1, tenantId: 1 }, { unique: true });

module.exports = mongoose.model('UserTenantMembership', userTenantMembershipSchema);
