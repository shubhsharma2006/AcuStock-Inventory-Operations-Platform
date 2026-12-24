/**
 * Business Profile Templates & Entitlement Registry
 * ─────────────────────────────────────────────────
 * Defines industry-specific vertical presets. When a tenant registers or
 * switches business profile, these templates seed `Tenant.entitlements`
 * (enabledModules, capabilities, moduleLabels) in MongoDB.
 */

'use strict';

const BUSINESS_PROFILES = {
  GENERAL_INVENTORY: {
    id: 'GENERAL_INVENTORY',
    label: 'General Inventory',
    description: 'Full multi-warehouse inventory, manufacturing, serial/warranty tracking, and logistics.',
    defaultValuationMethod: 'FIFO',
    defaultTrackingMode: 'NONE',
    // null means all non-vertical-specific core modules are enabled
    enabledModules: [
      'dashboard', 'analytics', 'reports', 'scan',
      'products', 'warehouses', 'warehouse-twin', 'lots', 'stock-transfers',
      'units', 'stock-in', 'stock-out', 'picking-waves',
      'reorder-hub', 'adjustments', 'cycle-counts', 'reconciliation',
      'reservations', 'stock-ledger', 'remaining-stock', 'serials', 'warranty',
      'crm', 'sales-orders', 'invoices', 'shipments', 'fleet-tracking', 'rma',
      'manufacturing', 'kits', 'suppliers', 'valuation', 'purchase-orders',
      'vendor-bills', 'general-ledger',
      'users', 'companies', 'invites', 'import-history', 'notifications',
      'developer', 'backups', 'super-control', 'audit-logs', 'permissions',
      'privacy', 'billing', 'settings',
    ],
    capabilities: {
      batchFefo: true,
      splitPackDispensing: false,
      counterBilling: false,
      tradeOrders: true,
      scheduleH1Register: false,
      serialTracking: true,
      manufacturingMrp: true,
    },
    moduleLabels: {},
    allowedUoms: ['PCS', 'BOX', 'KG', 'MTR', 'LTR', 'SET', 'UNIT'],
  },

  PHARMACY_RETAIL: {
    id: 'PHARMACY_RETAIL',
    label: 'Pharmacy Retail',
    description: 'Medical shop workspace with Counter Billing, Medicine Catalogue, Batch Stock, Expiry, Returns, and Schedule H1 Register.',
    defaultValuationMethod: 'FIFO',
    defaultTrackingMode: 'BATCH',
    enabledModules: [
      'dashboard', 'analytics', 'reports', 'scan',
      'counter-billing', 'schedule-h1-register',
      'products', 'warehouses', 'lots', 'stock-transfers',
      'units', 'stock-in', 'stock-out',
      'reorder-hub', 'adjustments', 'cycle-counts', 'reconciliation',
      'stock-ledger', 'remaining-stock',
      'crm', 'companies', 'invoices', 'rma',
      'suppliers', 'purchase-orders', 'vendor-bills', 'general-ledger',
      'users', 'invites', 'import-history', 'notifications',
      'audit-logs', 'permissions', 'privacy', 'billing', 'settings',
    ],
    capabilities: {
      batchFefo: true,
      splitPackDispensing: true,
      counterBilling: true,
      tradeOrders: false,
      scheduleH1Register: true,
      serialTracking: false,
      manufacturingMrp: false,
    },
    moduleLabels: {
      products: 'Medicine Catalogue',
      lots: 'Batch Stock & Expiry',
      'stock-in': 'Batch Receiving',
      'counter-billing': 'Counter Billing',
      'schedule-h1-register': 'Schedule H1 Register',
      rma: 'Returns & Expiry',
    },
    allowedUoms: ['STRIP', 'TABLET', 'CAPSULE', 'BOTTLE', 'VIAL', 'TUBE', 'SACHET', 'BOX', 'PCS'],
  },

  PHARMA_WHOLESALE: {
    id: 'PHARMA_WHOLESALE',
    label: 'Pharma Wholesale',
    description: 'Trade Orders, Buyer Accounts, Trade Pricing, Batch Picking, Dispatch, and Credit Sales.',
    defaultValuationMethod: 'FIFO',
    defaultTrackingMode: 'BATCH',
    enabledModules: [
      'dashboard', 'analytics', 'reports', 'scan',
      'trade-orders', 'schedule-h1-register',
      'products', 'warehouses', 'lots', 'stock-transfers',
      'units', 'stock-in', 'stock-out', 'picking-waves',
      'reorder-hub', 'adjustments', 'cycle-counts', 'reconciliation',
      'reservations', 'stock-ledger', 'remaining-stock',
      'crm', 'sales-orders', 'invoices', 'shipments', 'rma',
      'suppliers', 'valuation', 'purchase-orders', 'vendor-bills', 'general-ledger',
      'users', 'companies', 'invites', 'import-history', 'notifications',
      'developer', 'audit-logs', 'permissions', 'privacy', 'billing', 'settings',
    ],
    capabilities: {
      batchFefo: true,
      splitPackDispensing: false,
      counterBilling: false,
      tradeOrders: true,
      scheduleH1Register: true,
      serialTracking: false,
      manufacturingMrp: false,
    },
    moduleLabels: {
      products: 'Medicine Catalogue',
      lots: 'Batch Stock & Expiry',
      'stock-in': 'Batch Receiving',
      companies: 'Buyer Accounts',
      'trade-orders': 'Trade Orders',
      shipments: 'Dispatch',
      invoices: 'Credit Sales & Invoices',
    },
    allowedUoms: ['BOX', 'STRIP', 'BOTTLE', 'VIAL', 'TUBE', 'SACHET', 'PCS'],
  },

  PHARMACY_HYBRID: {
    id: 'PHARMACY_HYBRID',
    label: 'Pharmacy Retail + Wholesale',
    description: 'Both Counter Billing and Trade Orders sharing real-time batch stock across locations.',
    defaultValuationMethod: 'FIFO',
    defaultTrackingMode: 'BATCH',
    enabledModules: [
      'dashboard', 'analytics', 'reports', 'scan',
      'counter-billing', 'trade-orders', 'schedule-h1-register',
      'products', 'warehouses', 'lots', 'stock-transfers',
      'units', 'stock-in', 'stock-out', 'picking-waves',
      'reorder-hub', 'adjustments', 'cycle-counts', 'reconciliation',
      'reservations', 'stock-ledger', 'remaining-stock',
      'crm', 'sales-orders', 'invoices', 'shipments', 'rma',
      'suppliers', 'valuation', 'purchase-orders', 'vendor-bills', 'general-ledger',
      'users', 'companies', 'invites', 'import-history', 'notifications',
      'developer', 'audit-logs', 'permissions', 'privacy', 'billing', 'settings',
    ],
    capabilities: {
      batchFefo: true,
      splitPackDispensing: true,
      counterBilling: true,
      tradeOrders: true,
      scheduleH1Register: true,
      serialTracking: false,
      manufacturingMrp: false,
    },
    moduleLabels: {
      products: 'Medicine Catalogue',
      lots: 'Batch Stock & Expiry',
      'stock-in': 'Batch Receiving',
      'counter-billing': 'Counter Billing',
      'trade-orders': 'Trade Orders',
      'schedule-h1-register': 'Schedule H1 Register',
      companies: 'Buyer Accounts',
    },
    allowedUoms: ['BOX', 'STRIP', 'TABLET', 'CAPSULE', 'BOTTLE', 'VIAL', 'TUBE', 'SACHET', 'PCS'],
  },
};

const VALID_BUSINESS_PROFILES = Object.keys(BUSINESS_PROFILES);

function getBusinessProfilePreset(profileId = 'GENERAL_INVENTORY') {
  return BUSINESS_PROFILES[profileId] || BUSINESS_PROFILES.GENERAL_INVENTORY;
}

function buildTenantEntitlements(profileId = 'GENERAL_INVENTORY') {
  const preset = getBusinessProfilePreset(profileId);
  return {
    enabledModules: [...preset.enabledModules],
    capabilities: { ...preset.capabilities },
    moduleLabels: { ...preset.moduleLabels },
  };
}

function isPharmacyProfile(profileId) {
  return ['PHARMACY_RETAIL', 'PHARMA_WHOLESALE', 'PHARMACY_HYBRID'].includes(profileId);
}

module.exports = {
  BUSINESS_PROFILES,
  VALID_BUSINESS_PROFILES,
  getBusinessProfilePreset,
  buildTenantEntitlements,
  isPharmacyProfile,
};
