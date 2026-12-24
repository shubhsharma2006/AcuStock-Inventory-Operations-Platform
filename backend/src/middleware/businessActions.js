'use strict';

function requireActions(...keys) {
  return (req,res,next) => {
    if (keys.every(key => req.actions?.[key] === true)) return next();
    return res.status(403).json({code:'RBAC_ACCESS_DENIED',error:'This action is not permitted.'});
  };
}
function creditChange(req,res,next) {
  if (['creditLimit','isCreditBlocked','creditDays'].some(key => req.body?.[key] !== undefined)) {
    return requireActions('crm.credit.override')(req,res,next);
  }
  next();
}
function branches(req) {
  return req.user?.assignedWarehouses?.length ? req.user.assignedWarehouses :
    req.user?.assignedWarehouseId ? [req.user.assignedWarehouseId] : [];
}
function scope(req, field = 'warehouseId') {
  const ids = branches(req);
  return ids.length ? { [field]: { $in: ids } } : {};
}
function requireBranch(field) {
  return (req,res,next) => {
    const ids = branches(req);
    const value = req.body?.[field];
    if (ids.length && (typeof value !== 'string' || !ids.some(id => String(id) === value))) {
      return res.status(403).json({error:'Select an assigned warehouse.'});
    }
    next();
  };
}
function warehouseFilter(req, selected) {
  if (!selected) return scope(req).warehouseId;
  const ids = branches(req);
  if (typeof selected !== 'string' || !/^[a-f0-9]{24}$/i.test(selected) ||
      (ids.length && !ids.some(id => String(id) === selected))) return { $in: [] };
  return selected;
}
module.exports = {warehouseFilter,requireActions,creditChange,branches,scope,requireBranch};
