'use strict';

const Item = require('../models/Item');
const {
  parseCsvRows,
  parseExpiryDateFlexible,
  importOpeningStock,
} = require('./pharmacyImportService');

const MIGRATION_PRESETS = {
  MARG_ERP: {
    name: ['item name', 'product name', 'medicine', 'item', 'name'],
    sku: ['item code', 'code', 'sku', 'barcode'],
    batchNumber: ['batch', 'batch no', 'batchno', 'lot'],
    expiryDate: ['exp', 'exp.', 'expiry', 'exp date', 'expiry date'],
    mrp: ['mrp', 'm.r.p'],
    costRate: ['p.rate', 'pur rate', 'purchase rate', 'rate', 'cost'],
    sealedBoxes: ['boxes', 'case', 'box'],
    sealedPacks: ['qty', 'stock', 'strips', 'packs', 'closing qty'],
    looseUnits: ['loose', 'tabs', 'loose units'],
    unitsPerPack: ['pack', 'packing', 'units/pack', 'conversion'],
    hsn: ['hsn', 'hsn code'],
    salt: ['salt', 'composition', 'generic'],
  },
  VYAPAR: {
    name: ['item name', 'name', 'product'],
    sku: ['item code', 'sku', 'hsn'],
    batchNumber: ['batch no.', 'batch no', 'batch'],
    expiryDate: ['exp. date', 'expiry date', 'exp date'],
    mrp: ['mrp', 'sale price'],
    costRate: ['purchase price', 'cost price', 'purchase rate'],
    sealedBoxes: ['boxes'],
    sealedPacks: ['opening stock', 'current stock', 'quantity', 'qty'],
    looseUnits: ['loose'],
    unitsPerPack: ['conversion rate', 'units per pack'],
    hsn: ['hsn/sac', 'hsn'],
    salt: ['description', 'salt'],
  },
  GENERIC_CSV: {
    name: ['name', 'item name', 'medicine name', 'product'],
    sku: ['sku', 'code', 'item code'],
    batchNumber: ['batch', 'batchnumber', 'lot', 'lotnumber'],
    expiryDate: ['expiry', 'expirydate', 'exp'],
    mrp: ['mrp', 'mrppaise'],
    costRate: ['cost', 'rate', 'purchaserate', 'costrate'],
    sealedBoxes: ['boxes', 'sealedboxes'],
    sealedPacks: ['packs', 'strips', 'qty', 'sealedpacks'],
    looseUnits: ['loose', 'looseunits'],
    unitsPerPack: ['unitsperpack', 'packsize'],
    hsn: ['hsn'],
    salt: ['salt', 'saltcomposition'],
  },
};

function pickCol(row, candidates = []) {
  const keys = Object.keys(row || {});
  for (const c of candidates) {
    const match = keys.find((k) => k.trim().toLowerCase() === c.toLowerCase());
    if (match && row[match] !== undefined && String(row[match]).trim() !== '') {
      return String(row[match]).trim();
    }
  }
  return '';
}

async function previewSoftwareMigration({ tenantId, preset = 'MARG_ERP', csvText = '', now = new Date() }) {
  const map = MIGRATION_PRESETS[String(preset).toUpperCase()] || MIGRATION_PRESETS.GENERIC_CSV;
  const parsedCsv = parseCsvRows(csvText);
  const rawRows = Array.isArray(parsedCsv) ? parsedCsv : (parsedCsv?.rows || []);
  const existingItems = await Item.find({ tenantId, isActive: { $ne: false } }).lean();
  const bySku = new Map(existingItems.filter((i) => i.sku).map((i) => [i.sku.toUpperCase(), i]));
  const byName = new Map(existingItems.map((i) => [i.name.trim().toLowerCase(), i]));

  const rows = [];
  let totalOpeningCostPaise = 0;
  let expiredRowsCount = 0;
  let unmatchedItemsCount = 0;

  for (let i = 0; i < rawRows.length; i++) {
    const raw = rawRows[i]?.raw || rawRows[i];
    const name = pickCol(raw, map.name);
    const sku = pickCol(raw, map.sku);
    const batchNumber = (pickCol(raw, map.batchNumber) || `MIG-${i + 1}`).toUpperCase();
    const expStr = pickCol(raw, map.expiryDate);
    const parsedExp = parseExpiryDateFlexible(expStr);
    const isExpired = !parsedExp || parsedExp <= now;
    if (isExpired) expiredRowsCount += 1;

    const mrpVal = Number(pickCol(raw, map.mrp)) || 0;
    const costVal = Number(pickCol(raw, map.costRate)) || 0;
    const sealedBoxes = Math.max(0, Math.trunc(Number(pickCol(raw, map.sealedBoxes)) || 0));
    const sealedPacks = Math.max(0, Math.trunc(Number(pickCol(raw, map.sealedPacks)) || 0));
    const looseUnits = Math.max(0, Math.trunc(Number(pickCol(raw, map.looseUnits)) || 0));
    const unitsPerPack = Math.max(1, Math.trunc(Number(pickCol(raw, map.unitsPerPack)) || 10));
    const hsn = pickCol(raw, map.hsn) || '3004';
    const salt = pickCol(raw, map.salt) || '';

    const matchedItem = (sku && bySku.get(sku.toUpperCase())) || (name && byName.get(name.toLowerCase())) || null;
    if (!matchedItem) unmatchedItemsCount += 1;

    const costPaise = Math.round(costVal * 100);
    const mrpPaise = Math.round(mrpVal * 100);
    totalOpeningCostPaise += costPaise * (sealedPacks + sealedBoxes * 10);

    rows.push({
      rowNumber: i + 1,
      preset: String(preset).toUpperCase(),
      name: name || `Migrated Item ${i + 1}`,
      sku,
      hsn,
      salt,
      productId: matchedItem?._id || null,
      batchNumber,
      expiryDate: parsedExp ? parsedExp.toISOString() : null,
      isExpired,
      sealedBoxes,
      sealedPacks,
      looseUnits,
      unitsPerPack,
      packsPerBox: 10,
      mrpPaise,
      costPaise,
    });
  }

  return {
    preset: String(preset).toUpperCase(),
    totalRows: rows.length,
    expiredRowsCount,
    unmatchedItemsCount,
    totalOpeningCostPaise,
    rows,
  };
}

async function commitSoftwareMigration({
  session: externalSession,
  tenantId,
  userId,
  userRole,
  preset = 'MARG_ERP',
  warehouseId = null,
  rows = [],
}) {
  const migrate = async session => {
    const preparedRows = [];
    for (const row of rows) {
      let productId = row.productId;
      if (!productId) {
        const [created] = await Item.create([{
          name: row.name,
          sku: row.sku || `MIG-${Date.now().toString().slice(-5)}-${row.rowNumber || 1}`,
          hsn: row.hsn || '3004',
          uom: 'STRIP',
          purchasePrice: (row.costPaise || 0) / 100,
          salesPrice: (row.mrpPaise || 0) / 100,
          mrp: (row.mrpPaise || 0) / 100,
          mrpPaise: row.mrpPaise || 0,
          purchaseCostPaise: row.costPaise || 0,
          trackingMode: 'BATCH',
          verticalData: {
            saltComposition: row.salt || '',
            unitsPerPack: row.unitsPerPack || 10,
            packsPerBox: row.packsPerBox || 10,
          },
          createdBy: userId,
          tenantId,
        }], { session });
        productId = created._id;
      }

      preparedRows.push({
        productId,
        warehouseId,
        lotNumber: row.batchNumber,
        expiryDate: row.expiryDate,
        sealedBoxes: row.sealedBoxes || 0,
        sealedPacks: row.sealedPacks || 0,
        looseUnitsAvailable: row.looseUnits || 0,
        unitsPerPack: row.unitsPerPack || 10,
        packsPerBox: row.packsPerBox || 10,
        mrpPaise: row.mrpPaise || 0,
        costPaise: row.costPaise || 0,
      });
    }

    return importOpeningStock({
      tenantId,
      userId,
      userRole,
      session,
      fileName: `migration-${String(preset).toLowerCase()}.csv`,
      rows: preparedRows,
    });
  };
  return externalSession ? migrate(externalSession) : Item.db.transaction(migrate);
}

module.exports = {
  MIGRATION_PRESETS,
  previewSoftwareMigration,
  commitSoftwareMigration,
};
