'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const Item = require('../src/models/Item');
const { previewSoftwareMigration } = require('../src/services/migrationService');

test('AcuStock Intelligence L3 — Marg ERP & Vyapar CSV Software Migration Presets', async (t) => {
  await t.test('1. MARG_ERP preset parses opening boxes/strips, MM/YY expiry, and flags expired batches', async () => {
    const tenantId = new mongoose.Types.ObjectId();
    const matchedId = new mongoose.Types.ObjectId();

    const origItemFind = Item.find;
    Item.find = () => ({
      lean: async () => [{ _id: matchedId, name: 'Dolo 650', sku: 'DOLO650' }],
    });

    const csv = [
      'Item Name,Item Code,Batch No,Exp Date,MRP,P.Rate,Boxes,Qty,Loose,Pack,HSN',
      'Dolo 650,DOLO650,B-FUTURE,12/28,35,24,2,5,3,15,3004',
      'Old Syrup,SYR01,B-PAST,01/20,110,75,0,4,0,1,3004',
    ].join('\n');

    try {
      const preview = await previewSoftwareMigration({
        tenantId,
        preset: 'MARG_ERP',
        csvText: csv,
        now: new Date('2026-12-13T00:00:00Z'),
      });

      assert.equal(preview.totalRows, 2);
      assert.equal(preview.expiredRowsCount, 1);
      assert.equal(preview.unmatchedItemsCount, 1);
      assert.equal(String(preview.rows[0].productId), String(matchedId));
      assert.equal(preview.rows[0].sealedBoxes, 2);
      assert.equal(preview.rows[0].sealedPacks, 5);
      assert.equal(preview.rows[0].looseUnits, 3);
      assert.equal(preview.rows[0].isExpired, false);
      assert.equal(preview.rows[1].isExpired, true);
    } finally {
      Item.find = origItemFind;
    }
  });
});
