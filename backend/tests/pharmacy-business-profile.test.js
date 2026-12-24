'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const {
  buildTenantEntitlements,
  getBusinessProfilePreset,
} = require('../src/config/businessProfiles');
const { validateVerticalItemData } = require('../src/config/verticalSchemas');
const {
  resolveEffectiveModuleAccess,
  resolveAllModulesForUser,
} = require('../src/middleware/requireModuleAccess');

test('Enterprise Business Profile & Owner Module Isolation', async (t) => {
  const tenantId = new mongoose.Types.ObjectId();
  const ownerId = new mongoose.Types.ObjectId();

  await t.test('1. PHARMACY_RETAIL owner (ADMIN) only sees Pharmacy modules, hiding Manufacturing & Serials', async () => {
    const preset = getBusinessProfilePreset('PHARMACY_RETAIL');
    const ent = buildTenantEntitlements('PHARMACY_RETAIL');
    const ctx = { ...preset, ...ent, businessProfile: 'PHARMACY_RETAIL', profileLabel: preset.label };

    const counterRes = await resolveEffectiveModuleAccess(tenantId, ownerId, 'ADMIN', 'counter-billing', ctx);
    assert.equal(counterRes.access, 'FULL_ACCESS');

    const h1Res = await resolveEffectiveModuleAccess(tenantId, ownerId, 'ADMIN', 'schedule-h1-register', ctx);
    assert.equal(h1Res.access, 'FULL_ACCESS');

    const mfgRes = await resolveEffectiveModuleAccess(tenantId, ownerId, 'ADMIN', 'manufacturing', ctx);
    assert.equal(mfgRes.access, 'HIDDEN');

    const serialsRes = await resolveEffectiveModuleAccess(tenantId, ownerId, 'ADMIN', 'serials', ctx);
    assert.equal(serialsRes.access, 'HIDDEN');

    const all = await resolveAllModulesForUser(tenantId, ownerId, 'ADMIN', ctx);
    assert.equal(all.businessProfile, 'PHARMACY_RETAIL');
    assert.equal(all.moduleLabels.products, 'Medicine Catalogue');
    assert.equal(all.modules.manufacturing, 'HIDDEN');
    assert.equal(all.modules['counter-billing'], 'FULL_ACCESS');
  });

  await t.test('2. GENERAL_INVENTORY owner keeps existing modules and hides pharmacy-only modules', async () => {
    const preset = getBusinessProfilePreset('GENERAL_INVENTORY');
    const ent = buildTenantEntitlements('GENERAL_INVENTORY');
    const ctx = { ...preset, ...ent, businessProfile: 'GENERAL_INVENTORY', profileLabel: preset.label };

    const mfgRes = await resolveEffectiveModuleAccess(tenantId, ownerId, 'ADMIN', 'manufacturing', ctx);
    assert.equal(mfgRes.access, 'FULL_ACCESS');

    const counterRes = await resolveEffectiveModuleAccess(tenantId, ownerId, 'ADMIN', 'counter-billing', ctx);
    assert.equal(counterRes.access, 'HIDDEN');

    const h1Res = await resolveEffectiveModuleAccess(tenantId, ownerId, 'ADMIN', 'schedule-h1-register', ctx);
    assert.equal(h1Res.access, 'HIDDEN');
  });

  await t.test('3. PHARMACY_HYBRID enables both Counter Billing and Trade Orders', async () => {
    const preset = getBusinessProfilePreset('PHARMACY_HYBRID');
    const ent = buildTenantEntitlements('PHARMACY_HYBRID');
    const ctx = { ...preset, ...ent, businessProfile: 'PHARMACY_HYBRID', profileLabel: preset.label };

    const counterRes = await resolveEffectiveModuleAccess(tenantId, ownerId, 'ADMIN', 'counter-billing', ctx);
    const tradeRes = await resolveEffectiveModuleAccess(tenantId, ownerId, 'ADMIN', 'trade-orders', ctx);
    assert.equal(counterRes.access, 'FULL_ACCESS');
    assert.equal(tradeRes.access, 'FULL_ACCESS');
  });

  await t.test('4. Vertical Schema Registry validates Pharmacy item metadata', async () => {
    const valid = validateVerticalItemData('PHARMACY_RETAIL', {
      saltComposition: 'Paracetamol',
      dosageForm: 'TABLET',
      strength: '500 mg',
      scheduleClass: 'H1',
      unitsPerPack: 10,
      packsPerBox: 10,
      allowSplitDispensing: true,
      defaultDiscountPercent: 15,
    });
    assert.equal(valid.valid, true);
    assert.equal(valid.value.prescriptionRequired, true);
    assert.equal(valid.value.unitsPerPack, 10);

    const invalid = validateVerticalItemData('PHARMACY_RETAIL', {
      dosageForm: 'INVALID_FORM',
      unitsPerPack: 0,
    });
    assert.equal(invalid.valid, false);
    assert.equal(invalid.errors.length, 2);
  });
});
