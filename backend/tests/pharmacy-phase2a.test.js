'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const InventoryLot = require('../src/models/InventoryLot');
const StockReservation = require('../src/models/StockReservation');
const StockTransfer = require('../src/models/StockTransfer');
const {
  packStateToBaseUnits,
  buildInitialPackState,
  deductPhysicalPacks,
  addPhysicalPacks,
  unpackPhysicalState,
  transferBetweenBuckets,
  syncLotBuckets,
  assertLotInvariants,
} = require('../src/services/lotBucketService');
const { migrateInventoryLotsToPhase2 } = require('../src/migrations/phase2InventoryMigration');

test('AcuStock Pharmacy Phase 2A — Multi-Bucket Inventory & Physical Pack State', async (t) => {
  const config = { unitsPerPack: 10, packsPerBox: 10 };

  await t.test('1. Physical pack-state: returning 4 loose tablets to (1 sealed strip + 6 loose) yields (1 sealed + 10 loose), NEVER 2 sealed strips', () => {
    const start = buildInitialPackState({ boxes: 0, packs: 1, looseUnits: 6 });
    const afterReturn = addPhysicalPacks(start, { looseUnits: 4 });

    assert.deepEqual(afterReturn, { sealedBoxes: 0, sealedPacks: 1, looseUnits: 10 });
    assert.equal(packStateToBaseUnits(afterReturn, config), 20);
  });

  await t.test('2. Strict PACK & BOX rules: loose units cannot fulfill sealed PACK sale; sealed BOX sale requires sealedBoxes', () => {
    const onlyLoose = buildInitialPackState({ boxes: 0, packs: 0, looseUnits: 15 });
    assert.throws(
      () => deductPhysicalPacks(onlyLoose, config, { dispenseMode: 'PACK', qty: 1 }),
      /Insufficient sealed packs/
    );

    const hasPacksNoBoxes = buildInitialPackState({ boxes: 0, packs: 10, looseUnits: 0 });
    assert.throws(
      () => deductPhysicalPacks(hasPacksNoBoxes, config, { dispenseMode: 'BOX', qty: 1 }),
      /Insufficient sealed boxes/
    );

    const hasBoxes = buildInitialPackState({ boxes: 2, packs: 0, looseUnits: 0 });
    const afterBoxSale = deductPhysicalPacks(hasBoxes, config, { dispenseMode: 'BOX', qty: 1 });
    assert.deepEqual(afterBoxSale.nextState, { sealedBoxes: 1, sealedPacks: 0, looseUnits: 0 });
    assert.equal(afterBoxSale.baseUnits, 100);
  });

  await t.test('3. LOOSE sale consumes looseUnits first and opens sealed strip only when short', () => {
    const start = buildInitialPackState({ boxes: 0, packs: 2, looseUnits: 3 });
    const res1 = deductPhysicalPacks(start, config, { dispenseMode: 'LOOSE', qty: 5 });
    assert.deepEqual(res1.nextState, { sealedBoxes: 0, sealedPacks: 1, looseUnits: 8 });
    assert.equal(res1.baseUnits, 5);
  });

  await t.test('4. Explicit unpack transitions: 1 box -> 10 packs; 1 pack -> 10 loose units', () => {
    const start = buildInitialPackState({ boxes: 2, packs: 0, looseUnits: 0 });
    const unpacked = unpackPhysicalState(start, config, { openBoxes: 1, openPacks: 1 });
    assert.deepEqual(unpacked, { sealedBoxes: 1, sealedPacks: 9, looseUnits: 10 });
    assert.equal(packStateToBaseUnits(unpacked, config), 200);
  });

  await t.test('5. Reserved sealed packs release without repacking: 2 sealed packs move sellable -> reserved -> sellable', () => {
    const sellable = buildInitialPackState({ boxes: 0, packs: 10, looseUnits: 0 });
    const reserved = buildInitialPackState({});

    const rsv = transferBetweenBuckets(sellable, reserved, config, {
      packBreakdown: { sealedBoxes: 0, sealedPacks: 2, looseUnits: 0 },
    });
    assert.deepEqual(rsv.sourceState, { sealedBoxes: 0, sealedPacks: 8, looseUnits: 0 });
    assert.deepEqual(rsv.destState, { sealedBoxes: 0, sealedPacks: 2, looseUnits: 0 });
    assert.equal(rsv.baseUnits, 20);

    // Simulate loose sale on sellable while 2 packs remain reserved -> sellable now has 7 packs + 5 loose
    const afterSale = deductPhysicalPacks(rsv.sourceState, config, { dispenseMode: 'LOOSE', qty: 5 });
    assert.deepEqual(afterSale.nextState, { sealedBoxes: 0, sealedPacks: 7, looseUnits: 5 });

    // Release the 2 reserved sealed packs -> must restore 2 sealed packs cleanly (9 packs + 5 loose)
    const rel = transferBetweenBuckets(rsv.destState, afterSale.nextState, config, {
      packBreakdown: rsv.movedBreakdown,
    });
    assert.deepEqual(rel.sourceState, { sealedBoxes: 0, sealedPacks: 0, looseUnits: 0 });
    assert.deepEqual(rel.destState, { sealedBoxes: 0, sealedPacks: 9, looseUnits: 5 });
    assert.equal(packStateToBaseUnits(rel.destState, config), 95);
  });

  await t.test('6. Partial batch quarantine leaves healthy units sellable and preserves lot bucket invariants', () => {
    const lot = new InventoryLot({
      lotNumber: 'B-2A-100',
      productId: new mongoose.Types.ObjectId(),
      initialQty: 100,
      remainingQty: 100,
      packsPerBox: 10,
      unitsPerPack: 10,
      sellablePackState: { sealedBoxes: 0, sealedPacks: 10, looseUnits: 0 },
      expiryDate: new Date(Date.now() + 86400000 * 180),
      tenantId: new mongoose.Types.ObjectId(),
    });
    syncLotBuckets(lot);
    assertLotInvariants(lot);

    const qRes = transferBetweenBuckets(lot.sellablePackState, lot.quarantinedPackState, config, { qty: 15 });
    lot.sellablePackState = qRes.sourceState;
    lot.quarantinedPackState = qRes.destState;
    syncLotBuckets(lot);
    assertLotInvariants(lot);

    assert.equal(lot.remainingQty, 85);
    assert.equal(lot.quarantinedQty, 15);
    assert.equal(lot.physicalOnHandQty, 100);
    assert.equal(lot.status, 'ACTIVE', 'Partial quarantine must NOT block the remaining 85 sellable units');
    assert.deepEqual(lot.sellablePackState.toObject(), { sealedBoxes: 0, sealedPacks: 8, looseUnits: 5 });
  });

  await t.test('7. StockReservation & StockTransfer schemas validate Phase 2 packBreakdown & lot metadata', () => {
    const tenantId = new mongoose.Types.ObjectId();
    const resv = new StockReservation({
      productId: new mongoose.Types.ObjectId(),
      lotId: new mongoose.Types.ObjectId(),
      reservedQty: 20,
      packBreakdown: { sealedBoxes: 0, sealedPacks: 2, looseUnits: 0 },
      tenantId,
    });
    assert.equal(resv.validateSync(), undefined);

    const trf = new StockTransfer({
      transferNumber: 'TRF-2A-001',
      fromWarehouse: new mongoose.Types.ObjectId(),
      toWarehouse: new mongoose.Types.ObjectId(),
      requestedBy: new mongoose.Types.ObjectId(),
      items: [{
        product: new mongoose.Types.ObjectId(),
        quantity: 20,
        lotId: new mongoose.Types.ObjectId(),
        lotNumber: 'B-2A-100',
        packBreakdown: { sealedBoxes: 0, sealedPacks: 2, looseUnits: 0 },
      }],
      tenantId,
    });
    assert.equal(trf.validateSync(), undefined);
  });

  await t.test('8. Phase 1 -> Phase 2 migration backfills pack buckets and sweeps expired ACTIVE lots (dryRun)', async () => {
    const tenantId = new mongoose.Types.ObjectId();
    const productId = new mongoose.Types.ObjectId();

    const activeLegacyLot = new InventoryLot({
      lotNumber: 'LEG-ACTIVE-01',
      productId,
      initialQty: 95,
      remainingQty: 95,
      unitsPerPack: 10,
      sealedPacks: 9,
      looseUnitsAvailable: 5,
      expiryDate: new Date(Date.now() + 86400000 * 60),
      status: 'ACTIVE',
      tenantId,
    });

    const expiredLegacyLot = new InventoryLot({
      lotNumber: 'LEG-EXP-01',
      productId,
      initialQty: 30,
      remainingQty: 30,
      unitsPerPack: 10,
      sealedPacks: 3,
      looseUnitsAvailable: 0,
      expiryDate: new Date(Date.now() - 86400000 * 2),
      status: 'ACTIVE',
      tenantId,
    });

    const Item = require('../src/models/Item');
    const origLotFind = InventoryLot.find;
    const origItemFind = Item.find;

    InventoryLot.find = async () => [activeLegacyLot, expiredLegacyLot];
    Item.find = () => ({
      select: () => ({
        lean: async () => [{ _id: productId, verticalData: { packsPerBox: 10, unitsPerPack: 10 } }],
      }),
    });

    try {
      const summary = await migrateInventoryLotsToPhase2({ tenantId, dryRun: true });
      assert.equal(summary.scannedCount, 2);
      assert.equal(summary.migratedCount, 2);
      assert.equal(summary.expiredSweptCount, 1);

      assert.equal(activeLegacyLot.remainingQty, 95);
      assert.equal(activeLegacyLot.physicalOnHandQty, 95);
      assert.equal(activeLegacyLot.packsPerBox, 10);
      assert.deepEqual(activeLegacyLot.sellablePackState.toObject(), { sealedBoxes: 0, sealedPacks: 9, looseUnits: 5 });

      assert.equal(expiredLegacyLot.status, 'EXPIRED');
      assert.equal(expiredLegacyLot.remainingQty, 0);
      assert.equal(expiredLegacyLot.expiredQty, 30);
      assert.equal(expiredLegacyLot.physicalOnHandQty, 30);
    } finally {
      InventoryLot.find = origLotFind;
      Item.find = origItemFind;
    }
  });
});
