'use strict';

const InventoryLot = require('../models/InventoryLot');
const Item = require('../models/Item');
const {
  normalizePackConfig,
  packStateToBaseUnits,
  syncLotBuckets,
  assertLotInvariants,
} = require('../services/lotBucketService');

/**
 * Idempotently migrates Phase 1 and legacy InventoryLot documents to Phase 2
 * multi-bucket + physical pack-state schema.
 *
 * - Keeps remainingQty as sellable stock
 * - Initializes packsPerBox, reservedQty, quarantinedQty, expiredQty, physicalOnHandQty
 * - Initializes sellablePackState from existing sealedPacks/looseUnitsAvailable without repacking
 * - Sweeps past-expiry ACTIVE lots into expiredQty & EXPIRED status
 */
async function migrateInventoryLotsToPhase2({ tenantId = null, dryRun = false } = {}) {
  const filter = { phase2MigratedAt: null };
  if (tenantId) filter.tenantId = tenantId;

  const lots = await InventoryLot.find(filter);
  const itemIds = [...new Set(lots.map((l) => String(l.productId)).filter(Boolean))];
  const items = itemIds.length > 0
    ? await Item.find({ _id: { $in: itemIds } }).select('verticalData').lean()
    : [];
  const itemMap = new Map(items.map((it) => [String(it._id), it]));

  const now = new Date();
  let migratedCount = 0;
  let expiredSweptCount = 0;

  for (const lot of lots) {
    const item = itemMap.get(String(lot.productId));
    const itemPacksPerBox = Number(item?.verticalData?.packsPerBox || 1);
    const itemUnitsPerPack = Number(item?.verticalData?.unitsPerPack || 1);
    const packsPerBox = Math.max(
      1,
      Math.trunc(
        lot.packsPerBox && lot.packsPerBox > 1 ? lot.packsPerBox : itemPacksPerBox
      )
    );
    const unitsPerPack = Math.max(
      1,
      Math.trunc(
        lot.unitsPerPack && lot.unitsPerPack > 1 ? lot.unitsPerPack : itemUnitsPerPack
      )
    );

    lot.packsPerBox = packsPerBox;
    lot.unitsPerPack = unitsPerPack;

    const config = normalizePackConfig(lot);
    const currentRemaining = Math.max(0, Math.trunc(Number(lot.remainingQty) || 0));

    // Reconstruct initial pack state cleanly without losing existing loose/sealed distinction
    let initialState = {
      sealedBoxes: Math.max(0, Math.trunc(Number(lot.sealedBoxes) || 0)),
      sealedPacks: Math.max(0, Math.trunc(Number(lot.sealedPacks) || 0)),
      looseUnits: Math.max(0, Math.trunc(Number(lot.looseUnitsAvailable) || 0)),
    };

    if (packStateToBaseUnits(initialState, config) !== currentRemaining) {
      if (config.unitsPerPack === 1) {
        initialState = { sealedBoxes: 0, sealedPacks: 0, looseUnits: currentRemaining };
      } else {
        initialState = {
          sealedBoxes: 0,
          sealedPacks: Math.floor(currentRemaining / config.unitsPerPack),
          looseUnits: currentRemaining % config.unitsPerPack,
        };
      }
    }

    lot.reservedPackState = lot.reservedPackState || { sealedBoxes: 0, sealedPacks: 0, looseUnits: 0 };
    lot.quarantinedPackState = lot.quarantinedPackState || { sealedBoxes: 0, sealedPacks: 0, looseUnits: 0 };
    lot.expiredPackState = lot.expiredPackState || { sealedBoxes: 0, sealedPacks: 0, looseUnits: 0 };

    if (lot.expiryDate && new Date(lot.expiryDate) <= now && lot.status === 'ACTIVE' && currentRemaining > 0) {
      lot.expiredPackState = initialState;
      lot.sellablePackState = { sealedBoxes: 0, sealedPacks: 0, looseUnits: 0 };
      lot.status = 'EXPIRED';
      expiredSweptCount += 1;
    } else {
      lot.sellablePackState = initialState;
    }

    syncLotBuckets(lot);
    assertLotInvariants(lot);
    lot.phase2MigratedAt = now;

    if (!dryRun) {
      await lot.save();
    }
    migratedCount += 1;
  }

  return {
    scannedCount: lots.length,
    migratedCount,
    expiredSweptCount,
    dryRun,
  };
}

module.exports = {
  migrateInventoryLotsToPhase2,
};
