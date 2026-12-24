/**
 * Schema-Driven Vertical Extension Registry
 * ─────────────────────────────────────────
 * Validates industry-specific attributes stored inside `Item.verticalData`
 * without polluting core models with hardcoded vertical subdocuments.
 */

'use strict';

const { isPharmacyProfile } = require('./businessProfiles');

const PHARMACY_DOSAGE_FORMS = [
  'TABLET',
  'CAPSULE',
  'SYRUP',
  'INJECTION',
  'POWDER',
  'OINTMENT',
  'DROPS',
  'COSMETIC',
  'OTHER',
];

const PHARMACY_SCHEDULE_CLASSES = ['OTC', 'H', 'H1', 'X'];
const PHARMACY_STORAGE_CONDITIONS = ['ROOM_TEMP', 'COLD_CHAIN', 'FROZEN'];

/**
 * Validates and normalizes `verticalData` for a given business profile.
 * Returns { valid: boolean, value: Object, errors: string[] }
 */
function validateVerticalItemData(businessProfile, rawData = {}) {
  if (!isPharmacyProfile(businessProfile)) {
    return { valid: true, value: rawData && typeof rawData === 'object' ? rawData : {}, errors: [] };
  }

  const data = rawData && typeof rawData === 'object' ? rawData : {};
  const errors = [];

  const dosageForm = (data.dosageForm || 'TABLET').toString().toUpperCase();
  if (!PHARMACY_DOSAGE_FORMS.includes(dosageForm)) {
    errors.push(`Invalid dosageForm "${dosageForm}". Allowed: ${PHARMACY_DOSAGE_FORMS.join(', ')}`);
  }

  const scheduleClass = (data.scheduleClass || 'OTC').toString().toUpperCase();
  if (!PHARMACY_SCHEDULE_CLASSES.includes(scheduleClass)) {
    errors.push(`Invalid scheduleClass "${scheduleClass}". Allowed: ${PHARMACY_SCHEDULE_CLASSES.join(', ')}`);
  }

  const storageCondition = (data.storageCondition || 'ROOM_TEMP').toString().toUpperCase();
  if (!PHARMACY_STORAGE_CONDITIONS.includes(storageCondition)) {
    errors.push(`Invalid storageCondition "${storageCondition}". Allowed: ${PHARMACY_STORAGE_CONDITIONS.join(', ')}`);
  }

  const unitsPerPack = data.unitsPerPack != null ? Number(data.unitsPerPack) : 1;
  if (!Number.isInteger(unitsPerPack) || unitsPerPack < 1) {
    errors.push('unitsPerPack must be a whole integer >= 1');
  }

  const packsPerBox = data.packsPerBox != null ? Number(data.packsPerBox) : 1;
  if (!Number.isInteger(packsPerBox) || packsPerBox < 1) {
    errors.push('packsPerBox must be a whole integer >= 1');
  }

  const defaultDiscountPercent = data.defaultDiscountPercent != null ? Number(data.defaultDiscountPercent) : 0;
  if (Number.isNaN(defaultDiscountPercent) || defaultDiscountPercent < 0 || defaultDiscountPercent > 100) {
    errors.push('defaultDiscountPercent must be between 0 and 100');
  }

  const normalized = {
    saltComposition: typeof data.saltComposition === 'string' ? data.saltComposition.trim() : '',
    dosageForm,
    strength: typeof data.strength === 'string' ? data.strength.trim() : '',
    manufacturer: typeof data.manufacturer === 'string' ? data.manufacturer.trim() : '',
    scheduleClass,
    storageCondition,
    unitsPerPack,
    packsPerBox,
    allowSplitDispensing: Boolean(data.allowSplitDispensing),
    defaultDiscountPercent,
    prescriptionRequired: scheduleClass !== 'OTC' ? true : Boolean(data.prescriptionRequired),
  };

  return {
    valid: errors.length === 0,
    value: normalized,
    errors,
  };
}

module.exports = {
  PHARMACY_DOSAGE_FORMS,
  PHARMACY_SCHEDULE_CLASSES,
  PHARMACY_STORAGE_CONDITIONS,
  validateVerticalItemData,
};
