const { CustomRole, resolveActions } = require('../core/permissions/business');
const mongoose = require('mongoose');
const Permission = require('../models/permission');
const UserPermission = require('../models/UserPermission');
const Tenant = require('../models/Tenant');
const { MODULE_REGISTRY, SYSTEM_SECTIONS } = require('../config/modules');
const { getBusinessProfilePreset } = require('../config/businessProfiles');


/**
 * Loads the tenant's businessProfile and persisted entitlement ceiling.
 * Legacy tenants inherit profile defaults. Production requires an available tenant record.
 */
async function getTenantEntitlementContext(tenantId) {
  if (process.env.NODE_ENV === 'production' && (!tenantId || mongoose.connection.readyState !== 1)) {
    throw new Error('Tenant permissions unavailable');
  }
  let businessProfile = 'GENERAL_INVENTORY';
  let enabledModules = null;
  let capabilities = null;
  let moduleLabels = null;

  if (tenantId && mongoose.connection && mongoose.connection.readyState === 1) {
    const tenant = await Tenant.findById(tenantId)
      .select('businessProfile entitlements')
      .maxTimeMS(2000)
      .lean();
    if (!tenant) throw new Error('Tenant permissions unavailable');
    businessProfile = tenant.businessProfile || 'GENERAL_INVENTORY';
    if (tenant.entitlements?.enabledModules?.length) enabledModules = tenant.entitlements.enabledModules;
    capabilities = tenant.entitlements?.capabilities;
    moduleLabels = tenant.entitlements?.moduleLabels;
  }

  const preset = getBusinessProfilePreset(businessProfile);
  return {
    businessProfile,
    profileLabel: preset.label,
    enabledModules: enabledModules || preset.enabledModules,
    capabilities: capabilities || preset.capabilities,
    moduleLabels: moduleLabels || preset.moduleLabels,
    allowedUoms: preset.allowedUoms,
  };
}

// Find section for a given module ID
function getSectionForModule(moduleId) {
  const mod = MODULE_REGISTRY[moduleId];
  if (mod && mod.sectionId) return mod.sectionId;
  for (const sec of SYSTEM_SECTIONS) {
    if (sec.moduleIds.includes(moduleId)) return sec.id;
  }
  return null;
}

// Navigation and route guards must use exactly the same decision.
async function resolveEffectiveModuleAccess(tenantId, userId, userRole, moduleId, entitlementOverride = null) {
  if (userRole === 'SUPER_ADMIN') {
    return { access: 'FULL_ACCESS', maskFinancials: false, disableExport: false, appliedPersonaId: null };
  }
  const { modules, actions, maskFinancials, disableExport, appliedPersonaId, businessProfile } =
    await resolveAllModulesForUser(tenantId, userId, userRole, entitlementOverride);
  const access = Object.hasOwn(modules, moduleId) ? modules[moduleId] : 'HIDDEN';
  return { access, actions, maskFinancials, disableExport, appliedPersonaId, businessProfile };
}

/**
 * Resolves the full map of module permissions for a user (used by /api/permissions/my-modules)
 */
async function resolveAllModulesForUser(tenantId, userId, userRole, entitlementOverride = null) {
  const entitlementCtx = entitlementOverride || (userRole === 'SUPER_ADMIN' && !tenantId
    ? getBusinessProfilePreset('GENERAL_INVENTORY') : await getTenantEntitlementContext(tenantId));

  if (userRole === 'SUPER_ADMIN') {
    const modules = {};
    for (const key of Object.keys(MODULE_REGISTRY)) {
      modules[key] = 'FULL_ACCESS';
    }
    return {
      modules,
      actions: resolveActions(userRole, modules),
      disabledSections: [],
      maskFinancials: false,
      disableExport: false,
      appliedPersonaId: null,
      businessProfile: entitlementCtx.businessProfile,
      profileLabel: entitlementCtx.profileLabel,
      capabilities: entitlementCtx.capabilities,
      moduleLabels: entitlementCtx.moduleLabels,
      allowedUoms: entitlementCtx.allowedUoms,
    };
  }

  let rolePerm = null;
  let userPerm = null;
  let custom = null;

  if (mongoose.connection && mongoose.connection.readyState === 1) {
    [rolePerm, userPerm, custom] = await Promise.all([
      Permission.findOne({ tenantId, role: userRole }).maxTimeMS(2000),
      userId ? UserPermission.findOne({ tenantId, userId }).maxTimeMS(2000) : null,
      userId ? CustomRole.findOne({tenantId,members:userId}).select("actions name").lean().maxTimeMS(2000) : null,
    ]);
  }

  const effectiveMaskFinancials = Boolean(userPerm?.maskFinancials || rolePerm?.maskFinancials);
  const effectiveDisableExport = Boolean(userPerm?.disableExport || rolePerm?.disableExport);
  const appliedPersonaId = userPerm?.appliedPersonaId || null;

  const modules = {};
  const disabledSections = new Set(rolePerm?.disabledSections || []);

  // Incorporate user section overrides
  if (userPerm?.sectionOverrides) {
    for (const [secId, enabled] of userPerm.sectionOverrides.entries ? userPerm.sectionOverrides.entries() : Object.entries(userPerm.sectionOverrides)) {
      if (enabled === false) disabledSections.add(secId);

    }
  }

  const now = new Date();

  for (const [modId, modDef] of Object.entries(MODULE_REGISTRY)) {
    // Tenant Entitlement Ceiling (blocks modules outside business profile even for ADMIN owners)
    if (Array.isArray(entitlementCtx.enabledModules) && !entitlementCtx.enabledModules.includes(modId)) {
      modules[modId] = 'HIDDEN';
      continue;
    }

    const secId = modDef.sectionId;

    const role = rolePerm?.moduleAccess?.get?.(modId) ?? rolePerm?.moduleAccess?.[modId];
    const override = userPerm?.moduleOverrides?.get?.(modId) ?? userPerm?.moduleOverrides?.[modId];
    const user = !override?.expiresAt || new Date(override.expiresAt) >= now ? override?.access : undefined;
    const decisions = [role, user].filter(value => value != null);
    if (disabledSections.has(secId) || decisions.some(value => !['READ_ONLY', 'FULL_ACCESS'].includes(value))) {
      modules[modId] = 'HIDDEN';
    } else if (decisions.includes('READ_ONLY')) {
      modules[modId] = 'READ_ONLY';
    } else {
      modules[modId] = user || role || modDef.defaultAccess?.[userRole] || 'HIDDEN';
    }
  }

  return {
    modules,
    actions: resolveActions(userRole, modules, rolePerm?.deniedPosActions, custom, effectiveDisableExport),
    customRole: custom?.name || null,
    disabledSections: Array.from(disabledSections),
    maskFinancials: effectiveMaskFinancials,
    disableExport: effectiveDisableExport,
    appliedPersonaId,
    businessProfile: entitlementCtx.businessProfile,
    profileLabel: entitlementCtx.profileLabel,
    capabilities: entitlementCtx.capabilities,
    moduleLabels: entitlementCtx.moduleLabels,
    allowedUoms: entitlementCtx.allowedUoms,
  };
}

/**
 * Express Middleware to guard routes against disabled or read-only module access.
 */
function requireModuleAccess(moduleId, requiredAccess = 'READ_ONLY', action = null) {
  return async (req, res, next) => {
    try {
      if (req.userRole === 'SUPER_ADMIN') {
        req.actions = resolveActions('SUPER_ADMIN', Object.fromEntries(Object.keys(MODULE_REGISTRY).map(key => [key,'FULL_ACCESS'])));
        return next();
      }

      const { access, actions, maskFinancials, disableExport } = await resolveEffectiveModuleAccess(
        req.tenantId,
        req.userId,
        req.userRole,
        moduleId
      );

      if (access === 'HIDDEN') {
        return res.status(403).json({
          success: false,
          error: `Access Denied: Module '${moduleId}' has been disabled by your organization policy.`,
          code: 'MODULE_DISABLED',
          moduleId,
        });
      }

      if (requiredAccess === 'FULL_ACCESS' && access === 'READ_ONLY') {
        const isMutating = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method);
        if (isMutating) {
          return res.status(403).json({
            success: false,
            error: `Read-Only Access: You do not have permission to modify data in module '${moduleId}'.`,
            code: 'MODULE_READ_ONLY',
            moduleId,
          });
        }
      }

      if (action && (!actions?.[action] ||
          (action === 'pos.return.create' && req.body?.completeRefundNow && !actions['pos.refund.approve']))) {
        return res.status(403).json({ success: false, error: 'This action is not permitted.', code: 'RBAC_ACCESS_DENIED' });
      }
      req.actions = actions;
      req.moduleAccess = access;
      req.maskFinancials = maskFinancials;
      req.disableExport = disableExport;

      next();
    } catch (err) {
      next(err);
    }
  };
}

module.exports = {
  resolveEffectiveModuleAccess,
  resolveAllModulesForUser,
  requireModuleAccess,
  getSectionForModule,
  getTenantEntitlementContext,
};
