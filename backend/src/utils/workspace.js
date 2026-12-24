'use strict';
const Membership = require('../models/UserTenantMembership');

// Never persist a secondary workspace role or its branches on the primary account.
async function workspaceUser(account, tenantId) {
  if (!tenantId || String(tenantId) === String(account.tenantId)) return account;
  if (!account.tenantId) return null;
  const membership = await Membership.findOne({ userId: account._id, tenantId, isActive: true }).lean();
  if (!membership || !['ADMIN', 'MANAGER', 'USER'].includes(membership.role)) return null;
  return {
    _id: account._id, id: String(account._id), tenantId: membership.tenantId, role: membership.role,
    isActive: account.isActive, employmentStatus: account.employmentStatus, tokenVersion: account.tokenVersion,
    assignedWarehouses: membership.assignedWarehouses || [], isSuperAdmin: false,
  };
}
module.exports = { workspaceUser };
