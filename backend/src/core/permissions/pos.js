'use strict';

// A role restriction can narrow an entitlement, never enable a disabled module.
const actions = {
  'pos.shift.open': ['counter-billing', 'Open own counter'],
  'pos.shift.close': ['counter-billing', 'Close own counter'],
  'pos.cash.move': ['counter-billing', 'Deposit or withdraw cash'],
  'pos.sale.create': ['counter-billing', 'Complete a sale'],
  'pos.return.create': ['rma', 'Issue a return credit note'],
  'pos.refund.approve': ['rma', 'Pay a refund or apply store credit', true],
  'pos.variance.approve': ['reports', 'Approve another cashier’s variance', true],
};
const catalog = Object.entries(actions).map(([key, [moduleId, label, supervisor]]) => ({
  key, moduleId, label, supervisor: !!supervisor,
}));

function posAccess(role, modules, denied = []) {
  return Object.fromEntries(catalog.map(({ key, moduleId, supervisor }) => [
    key, modules[moduleId] === 'FULL_ACCESS' && !denied.includes(key) &&
      (['ADMIN', 'MANAGER', 'SUPER_ADMIN'].includes(role) || (role === 'USER' && !supervisor)),
  ]));
}

module.exports = { catalog, posAccess };
