'use strict';

const mongoose = require('mongoose');
const InventoryLot = require('../models/InventoryLot');
const StockTransfer = require('../models/StockTransfer');

/**
 * Normalize pack configuration on a lot (minimum 1).
 */
function normalizePackConfig(lot = {}) {
  const unitsPerPack = Math.max(1, Math.trunc(Number(lot.unitsPerPack) || 1));
  const packsPerBox = Math.max(1, Math.trunc(Number(lot.packsPerBox) || 1));
  return { unitsPerPack, packsPerBox };
}

/**
 * Total base units represented by a physical pack state object.
 */
function packStateToBaseUnits(packState = {}, config = {}) {
  const { unitsPerPack, packsPerBox } = normalizePackConfig(config);
  const sealedBoxes = Math.max(0, Math.trunc(Number(packState.sealedBoxes) || 0));
  const sealedPacks = Math.max(0, Math.trunc(Number(packState.sealedPacks) || 0));
  const looseUnits = Math.max(0, Math.trunc(Number(packState.looseUnits) || 0));
  return sealedBoxes * packsPerBox * unitsPerPack + sealedPacks * unitsPerPack + looseUnits;
}

function clonePackState(state = {}) {
  return {
    sealedBoxes: Math.max(0, Math.trunc(Number(state?.sealedBoxes) || 0)),
    sealedPacks: Math.max(0, Math.trunc(Number(state?.sealedPacks) || 0)),
    looseUnits: Math.max(0, Math.trunc(Number(state?.looseUnits) || 0)),
  };
}

/**
 * Initialize a physical pack state from explicit box/pack/loose counts (never converting loose -> sealed).
 */
function buildInitialPackState({ boxes = 0, packs = 0, looseUnits = 0 }) {
  return {
    sealedBoxes: Math.max(0, Math.trunc(Number(boxes) || 0)),
    sealedPacks: Math.max(0, Math.trunc(Number(packs) || 0)),
    looseUnits: Math.max(0, Math.trunc(Number(looseUnits) || 0)),
  };
}

/**
 * Extract or reconstruct sellable pack state from a lot document safely.
 */
function getSellablePackState(lot) {
  const config = normalizePackConfig(lot);
  const sellableSub = lot.sellablePackState;
  const subSum = packStateToBaseUnits(sellableSub, config);
  const remaining = Math.max(0, Math.trunc(Number(lot.remainingQty) || 0));

  if (sellableSub && subSum === remaining) {
    return clonePackState(sellableSub);
  }

  const topState = {
    sealedBoxes: Math.max(0, Math.trunc(Number(lot.sealedBoxes) || 0)),
    sealedPacks: Math.max(0, Math.trunc(Number(lot.sealedPacks) || 0)),
    looseUnits: Math.max(0, Math.trunc(Number(lot.looseUnitsAvailable) || 0)),
  };
  if (packStateToBaseUnits(topState, config) === remaining) {
    return topState;
  }

  // Fallback for legacy pre-Phase-2 lots that only tracked remainingQty
  if (config.unitsPerPack === 1) {
    return { sealedBoxes: 0, sealedPacks: 0, looseUnits: remaining };
  }
  return {
    sealedBoxes: 0,
    sealedPacks: Math.floor(remaining / config.unitsPerPack),
    looseUnits: remaining % config.unitsPerPack,
  };
}

// Count the requested containers, including strips obtainable by opening a sealed box.
function availableContainers(lot, mode) {
  const stock = getSellablePackState(lot);
  if (mode === 'BOX') return stock.sealedBoxes;
  const { packsPerBox } = normalizePackConfig(lot);
  return stock.sealedPacks + (packsPerBox > 1 ? stock.sealedBoxes * packsPerBox : 0);
}

/**
 * Sync top-level lot quantities and pack counters from bucket pack states.
 * When `useExistingSellable` is false (default), `lot.sellablePackState` is treated as authoritative.
 */
function syncLotBuckets(lot, { initializeFromLegacy = false } = {}) {
  const config = normalizePackConfig(lot);
  const sellable = initializeFromLegacy || !lot.sellablePackState
    ? getSellablePackState(lot)
    : clonePackState(lot.sellablePackState);
  const reserved = clonePackState(lot.reservedPackState);
  const quarantined = clonePackState(lot.quarantinedPackState);
  const expired = clonePackState(lot.expiredPackState);

  const sellableUnits = packStateToBaseUnits(sellable, config);
  const reservedUnits = packStateToBaseUnits(reserved, config);
  const quarantinedUnits = packStateToBaseUnits(quarantined, config);
  const expiredUnits = packStateToBaseUnits(expired, config);

  lot.sellablePackState = sellable;
  lot.reservedPackState = reserved;
  lot.quarantinedPackState = quarantined;
  lot.expiredPackState = expired;

  lot.sealedBoxes = sellable.sealedBoxes;
  lot.sealedPacks = sellable.sealedPacks;
  lot.looseUnitsAvailable = sellable.looseUnits;

  lot.remainingQty = sellableUnits;
  lot.reservedQty = reservedUnits;
  lot.quarantinedQty = quarantinedUnits;
  lot.expiredQty = expiredUnits;
  lot.physicalOnHandQty = sellableUnits + reservedUnits + quarantinedUnits + expiredUnits;

  if (!['BLOCKED', 'RECALLED'].includes(lot.status)) {
    if (sellableUnits === 0 && reservedUnits === 0 && quarantinedUnits === 0 && expiredUnits > 0) {
      lot.status = 'EXPIRED';
    } else if (sellableUnits === 0 && reservedUnits === 0 && quarantinedUnits === 0) {
      lot.status = 'DEPLETED';
    } else if (lot.expiryDate && new Date(lot.expiryDate) <= new Date() && expiredUnits > 0 && sellableUnits === 0) {
      lot.status = 'EXPIRED';
    } else if (sellableUnits > 0) {
      lot.status = 'ACTIVE';
    }
  }

  return lot;
}

/**
 * Strictly validate all 4 bucket invariants on a lot.
 */
function assertLotInvariants(lot) {
  const config = normalizePackConfig(lot);
  const checks = [
    ['sellable', lot.remainingQty, lot.sellablePackState],
    ['reserved', lot.reservedQty || 0, lot.reservedPackState],
    ['quarantined', lot.quarantinedQty || 0, lot.quarantinedPackState],
    ['expired', lot.expiredQty || 0, lot.expiredPackState],
  ];

  for (const [name, qty, state] of checks) {
    const expected = packStateToBaseUnits(state, config);
    if (expected !== Number(qty)) {
      throw new Error(`Lot invariant violation (${name}): packState=${expected} != qty=${qty}`);
    }
  }

  const physicalSum =
    (Number(lot.remainingQty) || 0) +
    (Number(lot.reservedQty) || 0) +
    (Number(lot.quarantinedQty) || 0) +
    (Number(lot.expiredQty) || 0);

  if (Number(lot.physicalOnHandQty) !== physicalSum) {
    throw new Error(`Lot invariant violation: physicalOnHandQty=${lot.physicalOnHandQty} != sum=${physicalSum}`);
  }
}

/**
 * Pure physical deduction from a packState for sales/consumption.
 * - BOX: strictly requires sealedBoxes >= qty
 * - PACK: uses sealedPacks; opens sealedBoxes only if packsPerBox > 1 and needed
 * - LOOSE: uses looseUnits first; opens sealedPacks (or sealedBoxes -> sealedPacks) when needed
 * Never merges loose units back into sealed packs.
 */
function deductPhysicalPacks(currentState, config, { dispenseMode = 'PACK', qty }) {
  const { unitsPerPack, packsPerBox } = normalizePackConfig(config);
  const reqQty = Math.trunc(Number(qty));
  if (!Number.isInteger(reqQty) || reqQty < 1) {
    const err = new Error('Deduction quantity must be a positive integer');
    err.statusCode = 400;
    throw err;
  }

  const next = clonePackState(currentState);
  let baseUnits = 0;

  if (dispenseMode === 'BOX') {
    if (next.sealedBoxes < reqQty) {
      const err = new Error(`Insufficient sealed boxes: requested ${reqQty}, available ${next.sealedBoxes}`);
      err.statusCode = 409;
      throw err;
    }
    next.sealedBoxes -= reqQty;
    baseUnits = reqQty * packsPerBox * unitsPerPack;
    return {
      nextState: next,
      baseUnits,
      movedBreakdown: { sealedBoxes: reqQty, sealedPacks: 0, looseUnits: 0 },
    };
  }

  if (dispenseMode === 'PACK') {
    if (next.sealedPacks < reqQty) {
      if (packsPerBox > 1 && next.sealedBoxes > 0) {
        const deficitPacks = reqQty - next.sealedPacks;
        const boxesToOpen = Math.ceil(deficitPacks / packsPerBox);
        if (next.sealedBoxes >= boxesToOpen) {
          next.sealedBoxes -= boxesToOpen;
          next.sealedPacks += boxesToOpen * packsPerBox;
        }
      }
      if (next.sealedPacks < reqQty) {
        const err = new Error(
          `Insufficient sealed packs: requested ${reqQty}, available ${next.sealedPacks} (loose units cannot fulfill a sealed-pack sale)`
        );
        err.statusCode = 409;
        throw err;
      }
    }
    next.sealedPacks -= reqQty;
    baseUnits = reqQty * unitsPerPack;
    return {
      nextState: next,
      baseUnits,
      movedBreakdown: { sealedBoxes: 0, sealedPacks: reqQty, looseUnits: 0 },
    };
  }

  // LOOSE / BASE units
  const totalAvailable = packStateToBaseUnits(next, config);
  if (totalAvailable < reqQty) {
    const err = new Error(`Insufficient physical stock: requested ${reqQty} base units, available ${totalAvailable}`);
    err.statusCode = 409;
    throw err;
  }

  let remainingToTake = reqQty;
  if (next.looseUnits >= remainingToTake) {
    next.looseUnits -= remainingToTake;
    remainingToTake = 0;
  } else {
    remainingToTake -= next.looseUnits;
    next.looseUnits = 0;

    const packsNeeded = Math.ceil(remainingToTake / unitsPerPack);
    if (next.sealedPacks < packsNeeded && packsPerBox > 1 && next.sealedBoxes > 0) {
      const deficitPacks = packsNeeded - next.sealedPacks;
      const boxesToOpen = Math.ceil(deficitPacks / packsPerBox);
      next.sealedBoxes -= boxesToOpen;
      next.sealedPacks += boxesToOpen * packsPerBox;
    }

    next.sealedPacks -= packsNeeded;
    const openedUnits = packsNeeded * unitsPerPack;
    next.looseUnits += openedUnits - remainingToTake;
    remainingToTake = 0;
  }

  return {
    nextState: next,
    baseUnits: reqQty,
    movedBreakdown: { sealedBoxes: 0, sealedPacks: 0, looseUnits: reqQty },
  };
}

/**
 * Pure physical addition (e.g., restock from return or reservation release).
 * NEVER promotes loose units into sealedPacks or sealedPacks into sealedBoxes.
 */
function addPhysicalPacks(currentState, additionBreakdown = {}) {
  const next = clonePackState(currentState);
  next.sealedBoxes += Math.max(0, Math.trunc(Number(additionBreakdown.sealedBoxes) || 0));
  next.sealedPacks += Math.max(0, Math.trunc(Number(additionBreakdown.sealedPacks) || 0));
  next.looseUnits += Math.max(0, Math.trunc(Number(additionBreakdown.looseUnits) || 0));
  return next;
}

/**
 * Explicitly unpack sealed boxes into sealed packs, or sealed packs into loose units.
 */
function unpackPhysicalState(currentState, config, { openBoxes = 0, openPacks = 0 }) {
  const { unitsPerPack, packsPerBox } = normalizePackConfig(config);
  const boxes = Math.max(0, Math.trunc(Number(openBoxes) || 0));
  const packs = Math.max(0, Math.trunc(Number(openPacks) || 0));

  if (boxes === 0 && packs === 0) {
    const err = new Error('Specify openBoxes >= 1 or openPacks >= 1');
    err.statusCode = 400;
    throw err;
  }

  const next = clonePackState(currentState);
  if (boxes > 0) {
    if (next.sealedBoxes < boxes) {
      const err = new Error(`Only ${next.sealedBoxes} sealed box(es) available to open`);
      err.statusCode = 409;
      throw err;
    }
    next.sealedBoxes -= boxes;
    next.sealedPacks += boxes * packsPerBox;
  }
  if (packs > 0) {
    if (next.sealedPacks < packs) {
      const err = new Error(`Only ${next.sealedPacks} sealed pack(s) available to open`);
      err.statusCode = 409;
      throw err;
    }
    next.sealedPacks -= packs;
    next.looseUnits += packs * unitsPerPack;
  }

  return next;
}

/**
 * Transfer exact packaging (or base units) between two bucket pack states on the same lot.
 */
function transferBetweenBuckets(sourceState, destState, config, { packBreakdown = null, qty = null }) {
  const src = clonePackState(sourceState);
  const dst = clonePackState(destState);

  if (packBreakdown && packStateToBaseUnits(packBreakdown, config) > 0) {
    const b = Math.max(0, Math.trunc(Number(packBreakdown.sealedBoxes) || 0));
    const p = Math.max(0, Math.trunc(Number(packBreakdown.sealedPacks) || 0));
    const l = Math.max(0, Math.trunc(Number(packBreakdown.looseUnits) || 0));

    if (src.sealedBoxes < b || src.sealedPacks < p || src.looseUnits < l) {
      const err = new Error('Source bucket lacks the exact requested boxes/packs/loose units');
      err.statusCode = 409;
      throw err;
    }

    src.sealedBoxes -= b;
    src.sealedPacks -= p;
    src.looseUnits -= l;

    const moved = { sealedBoxes: b, sealedPacks: p, looseUnits: l };
    return {
      sourceState: src,
      destState: addPhysicalPacks(dst, moved),
      movedBreakdown: moved,
      baseUnits: packStateToBaseUnits(moved, config),
    };
  }

  const targetQty = Math.trunc(Number(qty));
  if (!Number.isInteger(targetQty) || targetQty < 1) {
    const err = new Error('Either packBreakdown or positive integer qty is required');
    err.statusCode = 400;
    throw err;
  }

  const { unitsPerPack, packsPerBox } = normalizePackConfig(config);
  const boxUnits = packsPerBox * unitsPerPack;
  if (packStateToBaseUnits(src, config) < targetQty) {
    const err = new Error(`Insufficient stock in source bucket: requested ${targetQty}`);
    err.statusCode = 409;
    throw err;
  }

  // Prefer taking exact intact boxes/packs when evenly divisible and physically present;
  // otherwise fall back to loose deduction.
  let remaining = targetQty;
  const moved = { sealedBoxes: 0, sealedPacks: 0, looseUnits: 0 };

  if (boxUnits > unitsPerPack && remaining >= boxUnits && src.sealedBoxes > 0) {
    const takeBoxes = Math.min(src.sealedBoxes, Math.floor(remaining / boxUnits));
    src.sealedBoxes -= takeBoxes;
    moved.sealedBoxes += takeBoxes;
    remaining -= takeBoxes * boxUnits;
  }

  if (unitsPerPack > 1 && remaining >= unitsPerPack && src.sealedPacks > 0) {
    const takePacks = Math.min(src.sealedPacks, Math.floor(remaining / unitsPerPack));
    src.sealedPacks -= takePacks;
    moved.sealedPacks += takePacks;
    remaining -= takePacks * unitsPerPack;
  }

  if (remaining > 0) {
    const res = deductPhysicalPacks(src, config, { dispenseMode: 'LOOSE', qty: remaining });
    Object.assign(src, res.nextState);
    moved.looseUnits += remaining;
    remaining = 0;
  }

  return {
    sourceState: src,
    destState: addPhysicalPacks(dst, moved),
    movedBreakdown: moved,
    baseUnits: targetQty,
  };
}

/**
 * Helper to execute work inside an existing session or a new transaction.
 */
async function withOptionalTransaction(existingSession, fn) {
  if (existingSession) {
    return fn(existingSession);
  }
  const session = await mongoose.startSession();
  try {
    let out;
    await session.withTransaction(async () => {
      out = await fn(session);
    });
    return out;
  } finally {
    await session.endSession();
  }
}

/**
 * Move units from sellablePackState -> reservedPackState while preserving packaging metadata.
 */
async function reserveLotStock({ tenantId, lotId, qty = null, packBreakdown = null, session = null }) {
  return withOptionalTransaction(session, async (txSession) => {
    const lot = await InventoryLot.findOne({ _id: lotId, tenantId }).session(txSession);
    if (!lot) {
      const err = new Error('Lot not found');
      err.statusCode = 404;
      throw err;
    }
    if (lot.status !== 'ACTIVE' || (lot.expiryDate && new Date(lot.expiryDate) <= new Date())) {
      const err = new Error(`Lot "${lot.lotNumber}" is not active/non-expired and cannot be reserved`);
      err.statusCode = 409;
      throw err;
    }

    const config = normalizePackConfig(lot);
    const currentSellable = getSellablePackState(lot);
    const { sourceState, destState, movedBreakdown, baseUnits } = transferBetweenBuckets(
      currentSellable,
      lot.reservedPackState,
      config,
      { packBreakdown, qty }
    );

    lot.sellablePackState = sourceState;
    lot.reservedPackState = destState;
    syncLotBuckets(lot);
    assertLotInvariants(lot);
    await lot.save({ session: txSession });

    return { lot, movedBreakdown, baseUnits };
  });
}

/**
 * Restore exact reserved packaging back into sellablePackState (without repacking).
 */
async function releaseReservedLotStock({ tenantId, lotId, qty = null, packBreakdown = null, session = null }) {
  return withOptionalTransaction(session, async (txSession) => {
    const lot = await InventoryLot.findOne({ _id: lotId, tenantId }).session(txSession);
    if (!lot) {
      const err = new Error('Lot not found');
      err.statusCode = 404;
      throw err;
    }

    const config = normalizePackConfig(lot);
    const currentSellable = getSellablePackState(lot);
    const { sourceState, destState, movedBreakdown, baseUnits } = transferBetweenBuckets(
      lot.reservedPackState,
      currentSellable,
      config,
      { packBreakdown, qty }
    );

    lot.reservedPackState = sourceState;
    if (lot.status === 'RECALLED' || lot.status === 'BLOCKED') {
      // Cancellation clears the reservation but cannot clear a safety hold.
      lot.quarantinedPackState = addPhysicalPacks(lot.quarantinedPackState, movedBreakdown);
    } else if (lot.expiryDate && new Date(lot.expiryDate) <= new Date()) {
      lot.expiredPackState = addPhysicalPacks(lot.expiredPackState, movedBreakdown);
      lot.status = 'EXPIRED';
    } else {
      lot.sellablePackState = destState;
      if (lot.status === 'DEPLETED') lot.status = 'ACTIVE';
    }
    syncLotBuckets(lot);
    assertLotInvariants(lot);
    await lot.save({ session: txSession });

    return { lot, movedBreakdown, baseUnits };
  });
}

/**
 * Consume reserved stock upon order dispatch.
 */
async function fulfillReservedLotStock({ tenantId, lotId, qty = null, packBreakdown = null, session = null }) {
  return withOptionalTransaction(session, async (txSession) => {
    const lot = await InventoryLot.findOne({ _id: lotId, tenantId }).session(txSession);
    if (!lot) {
      const err = new Error('Lot not found');
      err.statusCode = 404;
      throw err;
    }

    if (lot.status !== 'ACTIVE' || (lot.expiryDate && new Date(lot.expiryDate) <= new Date())) {
      throw Object.assign(new Error('Reserved batch is unavailable for dispatch'), { statusCode: 409 });
    }
    const config = normalizePackConfig(lot);
    const { sourceState, movedBreakdown, baseUnits } = transferBetweenBuckets(
      lot.reservedPackState,
      {},
      config,
      { packBreakdown, qty }
    );

    lot.reservedPackState = sourceState;
    syncLotBuckets(lot);
    assertLotInvariants(lot);
    await lot.save({ session: txSession });

    return { lot, movedBreakdown, baseUnits };
  });
}

/**
 * Quarantine partial or full units from sellable stock (leaving remaining healthy units sellable).
 */
async function quarantineLotStock({
  location = {},
  tenantId,
  lotId,
  qty = null,
  packBreakdown = null,
  reason = 'Quality inspection hold',
  sourceType = 'MANUAL_QUARANTINE',
  userId = null,
  blockWholeLot = false,
  session = null,
}) {
  return withOptionalTransaction(session, async (txSession) => {
    const lot = await InventoryLot.findOne({ _id: lotId, tenantId, ...location }).session(txSession);
    if (!lot) {
      const err = new Error('Lot not found');
      err.statusCode = 404;
      throw err;
    }

    const config = normalizePackConfig(lot);
    const currentSellable = getSellablePackState(lot);
    const moveQty = blockWholeLot ? packStateToBaseUnits(currentSellable, config) : qty;

    if (!moveQty && (!packBreakdown || packStateToBaseUnits(packBreakdown, config) === 0)) {
      if (blockWholeLot) {
        lot.status = 'BLOCKED';
        lot.blockedReason = reason;
        lot.blockedAt = new Date();
        lot.blockedBy = userId;
        await lot.save({ session: txSession });
        return { lot, movedBreakdown: { sealedBoxes: 0, sealedPacks: 0, looseUnits: 0 }, baseUnits: 0 };
      }
      const err = new Error('No sellable units specified for quarantine');
      err.statusCode = 400;
      throw err;
    }

    const { sourceState, destState, movedBreakdown, baseUnits } = transferBetweenBuckets(
      currentSellable,
      lot.quarantinedPackState,
      config,
      { packBreakdown, qty: moveQty }
    );

    lot.sellablePackState = sourceState;
    lot.quarantinedPackState = destState;
    lot.quarantineEvents.push({
      qty: baseUnits,
      packBreakdown: movedBreakdown,
      reason,
      sourceType,
      recordedBy: userId,
      recordedAt: new Date(),
    });

    if (blockWholeLot || packStateToBaseUnits(sourceState, config) === 0) {
      lot.status = 'BLOCKED';
      lot.blockedReason = reason;
      lot.blockedAt = new Date();
      lot.blockedBy = userId;
    }

    syncLotBuckets(lot);
    assertLotInvariants(lot);
    await lot.save({ session: txSession });

    return { lot, movedBreakdown, baseUnits };
  });
}

/**
 * Release quarantined units back to sellable stock (blocked if expired).
 */
async function releaseQuarantinedLotStock({
  location = {},
  tenantId,
  lotId,
  qty = null,
  packBreakdown = null,
  reason = 'Released after QC clearance',
  userId = null,
  session = null,
}) {
  return withOptionalTransaction(session, async (txSession) => {
    const lot = await InventoryLot.findOne({ _id: lotId, tenantId, ...location }).session(txSession);
    if (!lot) {
      const err = new Error('Lot not found');
      err.statusCode = 404;
      throw err;
    }
    if (lot.status === 'RECALLED') {
      const err = new Error(`Lot "${lot.lotNumber}" is RECALLED and cannot be released back to sellable stock`);
      err.statusCode = 409;
      throw err;
    }
    if (lot.expiryDate && new Date(lot.expiryDate) <= new Date()) {
      const err = new Error(`Lot "${lot.lotNumber}" is expired and cannot be released to sellable stock`);
      err.statusCode = 409;
      throw err;
    }

    const config = normalizePackConfig(lot);
    const currentSellable = getSellablePackState(lot);
    const moveQty = qty == null && !packBreakdown ? lot.quarantinedQty : qty;
    if (!moveQty && (!packBreakdown || packStateToBaseUnits(packBreakdown, config) === 0)) {
      const err = new Error('No quarantined units available to release');
      err.statusCode = 400;
      throw err;
    }

    const { sourceState, destState, movedBreakdown, baseUnits } = transferBetweenBuckets(
      lot.quarantinedPackState,
      currentSellable,
      config,
      { packBreakdown, qty: moveQty }
    );

    lot.quarantinedPackState = sourceState;
    lot.sellablePackState = destState;
    lot.quarantineEvents.push({
      qty: baseUnits,
      packBreakdown: movedBreakdown,
      reason,
      sourceType: 'RELEASE',
      recordedBy: userId,
      recordedAt: new Date(),
    });
    if (lot.status === 'BLOCKED') {
      lot.status = 'ACTIVE';
      lot.blockedReason = undefined;
      lot.blockedAt = undefined;
      lot.blockedBy = undefined;
    }

    syncLotBuckets(lot);
    assertLotInvariants(lot);
    await lot.save({ session: txSession });

    return { lot, movedBreakdown, baseUnits };
  });
}

/**
 * Whole-batch recall: moves all remaining sellable stock into quarantine and marks lot RECALLED.
 */
async function recallBatch({ assignedWarehouseIds = [], tenantId, lotId, recallRef = '', reason = 'Regulatory / Manufacturer Recall', userId = null, session = null }) {
  return withOptionalTransaction(session, async (txSession) => {
    const lot = await InventoryLot.findOne({ _id: lotId, tenantId, ...(assignedWarehouseIds.length ? {warehouseId:{$in:assignedWarehouseIds}} : {}) }).session(txSession);
    if (!lot) {
      const err = new Error('Lot not found');
      err.statusCode = 404;
      throw err;
    }

    if (lot.status === 'RECALLED') {
      throw Object.assign(new Error('Batch already recalled'), { statusCode: 409 });
    }
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 300 ||
        typeof recallRef !== 'string' || recallRef.length > 100) {
      throw Object.assign(new Error('Provide a valid recall reason and reference'), { statusCode: 400 });
    }
    const config = normalizePackConfig(lot);
    const currentSellable = getSellablePackState(lot);
    const sellableQty = packStateToBaseUnits(currentSellable, config);

    if (sellableQty > 0) {
      lot.quarantinedPackState = addPhysicalPacks(lot.quarantinedPackState, currentSellable);
      lot.sellablePackState = { sealedBoxes: 0, sealedPacks: 0, looseUnits: 0 };
      lot.quarantineEvents.push({
        qty: sellableQty,
        packBreakdown: currentSellable,
        reason,
        sourceType: 'RECALL',
        recordedBy: userId,
        recordedAt: new Date(),
      });
    }

    lot.status = 'RECALLED';
    lot.recallRef = recallRef || lot.recallRef || '';
    lot.blockedReason = reason;
    lot.blockedAt = new Date();
    lot.blockedBy = userId;

    syncLotBuckets(lot);
    assertLotInvariants(lot);
    await lot.save({ session: txSession });

    return { lot, recalledUnits: sellableQty };
  });
}

/**
 * Sweep all active/reserved past-expiry lots into expiredQty & EXPIRED status.
 */
async function sweepExpiredLots({
  location = {}, tenantId, session = null }) {
  return withOptionalTransaction(session, async (txSession) => {
    const now = new Date();
    const lots = await InventoryLot.find({
      tenantId, ...location,
      expiryDate: { $lte: now },
      status: { $in: ['ACTIVE', 'BLOCKED'] },
      $or: [{ remainingQty: { $gt: 0 } }, { reservedQty: { $gt: 0 } }],
    }).session(txSession);

    let modifiedCount = 0;
    let movedUnits = 0;

    for (const lot of lots) {
      const currentSellable = getSellablePackState(lot);
      const currentReserved = clonePackState(lot.reservedPackState);
      const config = normalizePackConfig(lot);

      const moved = addPhysicalPacks(currentSellable, currentReserved);
      const movedBase = packStateToBaseUnits(moved, config);
      if (movedBase > 0) {
        lot.expiredPackState = addPhysicalPacks(lot.expiredPackState, moved);
        lot.sellablePackState = { sealedBoxes: 0, sealedPacks: 0, looseUnits: 0 };
        lot.reservedPackState = { sealedBoxes: 0, sealedPacks: 0, looseUnits: 0 };
        movedUnits += movedBase;
      }

      if (lot.status === 'ACTIVE') {
        lot.status = 'EXPIRED';
      }
      syncLotBuckets(lot);
      assertLotInvariants(lot);
      await lot.save({ session: txSession });
      modifiedCount += 1;
    }

    return { modifiedCount, movedUnits };
  });
}

/**
 * Aggregate 5-bucket inventory visibility:
 * 4 physical on-hand buckets from InventoryLot + 5th IN_TRANSIT bucket from StockTransfer.
 */
async function getFiveBucketBatchSummary({ tenantId, warehouseId = null, productId = null }) {
  const now = new Date();
  const lotFilter = {
    tenantId,
    $or: [
      { remainingQty: { $gt: 0 } },
      { reservedQty: { $gt: 0 } },
      { quarantinedQty: { $gt: 0 } },
      { expiredQty: { $gt: 0 } },
    ],
  };
  if (warehouseId) lotFilter.warehouseId = warehouseId;
  if (productId) lotFilter.productId = productId;

  const [lots, inTransitTransfers] = await Promise.all([
    InventoryLot.find(lotFilter)
      .populate('productId', 'name sku uom verticalData')
      .populate('warehouseId', 'name code')
      .sort({ expiryDate: 1 })
      .lean(),
    StockTransfer.find({
      tenantId,
      status: 'IN_TRANSIT',
      ...(warehouseId ? { $or: [{ fromWarehouse: warehouseId }, { toWarehouse: warehouseId }] } : {}),
    })
      .populate('fromWarehouse', 'name code')
      .populate('toWarehouse', 'name code')
      .populate('items.product', 'name sku uom')
      .lean(),
  ]);

  const buckets = {
    sellableUnits: 0,
    reservedUnits: 0,
    quarantinedUnits: 0,
    expiredUnits: 0,
    inTransitUnits: 0,
    physicalOnHandUnits: 0,
  };

  const enrichedLots = lots.map((lot) => {
    const isPastExpiry = lot.expiryDate && new Date(lot.expiryDate) <= now;
    const sellable = isPastExpiry || ['BLOCKED', 'RECALLED', 'EXPIRED'].includes(lot.status)
      ? 0
      : (lot.remainingQty || 0);
    const expired = (lot.expiredQty || 0) + (isPastExpiry && lot.status === 'ACTIVE' ? (lot.remainingQty || 0) : 0);
    const reserved = lot.reservedQty || 0;
    const quarantined = lot.quarantinedQty || 0;

    buckets.sellableUnits += sellable;
    buckets.reservedUnits += reserved;
    buckets.quarantinedUnits += quarantined;
    buckets.expiredUnits += expired;
    buckets.physicalOnHandUnits += sellable + reserved + quarantined + expired;

    return {
      ...lot,
      sellablePackState: getSellablePackState(lot),
      effectiveSellableUnits: sellable,
      effectiveExpiredUnits: expired,
    };
  });

  const inTransitLines = [];
  for (const trf of inTransitTransfers) {
    for (const item of trf.items || []) {
      if (productId && String(item.product?._id || item.product) !== String(productId)) continue;
      const qtyInTransit = Math.max(0, (item.quantity || 0) - (item.receivedQuantity || 0));
      if (qtyInTransit > 0) {
        buckets.inTransitUnits += qtyInTransit;
        inTransitLines.push({
          transferId: trf._id,
          transferNumber: trf.transferNumber,
          fromWarehouse: trf.fromWarehouse,
          toWarehouse: trf.toWarehouse,
          product: item.product,
          lotId: item.lotId || null,
          lotNumber: item.lotNumber || '',
          expiryDate: item.expiryDate || null,
          qtyInTransit,
          packBreakdown: item.packBreakdown || null,
        });
      }
    }
  }

  return { buckets, lots: enrichedLots, inTransitLines };
}

/**
 * Deduct physical batch stock from source warehouse InventoryLot when a branch transfer ships.
 * Preserves exact sealed boxes / sealed packs / loose units transferred.
 */
async function shipLotTransferItem({ tenantId, fromWarehouse, item, session = null }) {
  if (!item?.lotId) return null;

  const q = InventoryLot.findOne({ _id: item.lotId, tenantId });
  if (session) q.session(session);
  const lot = await q;

  if (!lot) {
    const err = new Error(`Source batch lot ${item.lotId} not found`);
    err.statusCode = 404;
    throw err;
  }
  if (String(lot.productId) !== String(item.product)) {
    throw Object.assign(new Error('Transfer product does not match the source batch'), { statusCode: 409 });
  }
  if (lot.warehouseId && fromWarehouse && String(lot.warehouseId) !== String(fromWarehouse)) {
    const err = new Error(`Batch "${lot.lotNumber}" does not belong to source warehouse`);
    err.statusCode = 409;
    throw err;
  }
  if (['EXPIRED', 'RECALLED', 'BLOCKED'].includes(lot.status) || (lot.expiryDate && new Date(lot.expiryDate) <= new Date())) {
    const err = new Error(`Batch "${lot.lotNumber}" is expired or blocked/recalled and cannot be transferred`);
    err.statusCode = 409;
    throw err;
  }

  const config = normalizePackConfig(lot);
  const currentSellable = getSellablePackState(lot);
  const explicitPackUnits = item.packBreakdown ? packStateToBaseUnits(item.packBreakdown, config) : 0;

  const { sourceState, movedBreakdown, baseUnits } = transferBetweenBuckets(
    currentSellable,
    {},
    config,
    explicitPackUnits > 0 ? { packBreakdown: item.packBreakdown } : { qty: item.quantity }
  );

  lot.sellablePackState = sourceState;
  syncLotBuckets(lot);
  assertLotInvariants(lot);
  await lot.save(session ? { session } : {});

  item.lotNumber = lot.lotNumber;
  item.expiryDate = lot.expiryDate;
  item.shippedUnitsPerPack = config.unitsPerPack;
  item.shippedPacksPerBox = config.packsPerBox;
  item.packBreakdown = movedBreakdown;

  return {
    lot,
    movedBreakdown,
    baseUnits,
    lotAllocation: {
      lotId: lot._id,
      lotNumber: lot.lotNumber,
      quantity: baseUnits,
      expiryDate: lot.expiryDate,
    },
  };
}

/**
 * Receive transferred batch stock at destination branch warehouse, preserving batch metadata and packBreakdown.
 */
async function receiveLotTransferItem({ tenantId, toWarehouse, item, receivedQty, session = null }) {
  if (!item?.lotId || !receivedQty || receivedQty <= 0) return null;

  const now = new Date();
  // Write-lock the source in the receipt transaction so a concurrent recall
  // conflicts and the retry rechecks the new status.
  const sourceFilter = {
    _id: item.lotId, tenantId, productId: item.product,
    status: { $in: ['ACTIVE', 'DEPLETED'] }, expiryDate: { $gt: now },
  };
  const sourceLot = session
    ? await InventoryLot.findOneAndUpdate(sourceFilter, { $inc: { __v: 1 } }, { session, new: true })
    : await InventoryLot.findOne(sourceFilter);
  if (!sourceLot) {
    throw Object.assign(new Error('Source batch unavailable, expired, recalled or mismatched'), { statusCode: 409 });
  }
  const { lotNumber, expiryDate } = sourceLot;
  if ((item.lotNumber && String(item.lotNumber).trim().toUpperCase() !== lotNumber) ||
      (item.expiryDate && new Date(item.expiryDate).getTime() !== expiryDate.getTime())) {
    throw Object.assign(new Error('Shipped batch number or expiry has changed'), { statusCode: 409 });
  }
  const config = normalizePackConfig(sourceLot);
  let recPackBreakdown = { sealedBoxes: 0, sealedPacks: 0, looseUnits: receivedQty };
  const shippedPackUnits = item.packBreakdown ? packStateToBaseUnits(item.packBreakdown, config) : 0;

  if ((item.shippedUnitsPerPack != null && item.shippedUnitsPerPack !== config.unitsPerPack) ||
      (item.shippedPacksPerBox != null && item.shippedPacksPerBox !== config.packsPerBox) ||
      (shippedPackUnits > 0 && shippedPackUnits !== item.quantity)) {
    throw Object.assign(new Error('Shipped packaging no longer matches the source batch'), { statusCode: 409 });
  }

  if (shippedPackUnits === receivedQty && receivedQty === item.quantity) {
    recPackBreakdown = clonePackState(item.packBreakdown);
  } else if (shippedPackUnits >= receivedQty) {
    const split = transferBetweenBuckets(item.packBreakdown, {}, config, { qty: receivedQty });
    recPackBreakdown = split.movedBreakdown;
  }

  const dstQ = InventoryLot.findOne({
    tenantId,
    warehouseId: toWarehouse,
    lotNumber,
  });
  if (session) dstQ.session(session);
  let destLot = await dstQ;

  if (destLot) {
    const destination = normalizePackConfig(destLot);
    if (!['ACTIVE', 'DEPLETED'].includes(destLot.status) ||
        String(destLot.productId) !== String(sourceLot.productId) ||
        destLot.expiryDate?.getTime() !== expiryDate.getTime() ||
        destination.unitsPerPack !== config.unitsPerPack || destination.packsPerBox !== config.packsPerBox) {
      throw Object.assign(new Error('Destination batch is restricted or its product, expiry or packaging differs'), {
        statusCode: 409,
      });
    }
    const currentSellable = getSellablePackState(destLot);
    destLot.sellablePackState = addPhysicalPacks(currentSellable, recPackBreakdown);
    destLot.initialQty = (Number(destLot.initialQty) || 0) + receivedQty;
    if (destLot.status === 'DEPLETED') destLot.status = 'ACTIVE';
  } else {
    destLot = new InventoryLot({
      lotNumber,
      productId: item.product,
      warehouseId: toWarehouse,
      initialQty: receivedQty,
      remainingQty: receivedQty,
      unitsPerPack: config.unitsPerPack,
      packsPerBox: config.packsPerBox,
      sellablePackState: recPackBreakdown,
      mfgDate: sourceLot?.mfgDate || null,
      expiryDate,
      mrpPaise: sourceLot?.mrpPaise,
      costPaise: sourceLot?.costPaise,
      costPrice: sourceLot?.costPrice,
      supplierId: sourceLot?.supplierId,
      supplierBatchNumber: sourceLot?.supplierBatchNumber,
      phase2MigratedAt: new Date(),
      status: 'ACTIVE',
      notes: `Branch transfer receipt (${lotNumber})`,
      tenantId,
    });
  }

  syncLotBuckets(destLot);
  assertLotInvariants(destLot);
  await destLot.save(session ? { session } : {});

  return {
    destLot,
    recPackBreakdown,
    lotAllocation: {
      lotId: destLot._id,
      lotNumber: destLot.lotNumber,
      quantity: receivedQty,
      expiryDate: destLot.expiryDate,
    },
  };
}

/**
 * Restore batch stock to source warehouse lot when an IN_TRANSIT transfer is cancelled.
 */
async function revertLotTransferItem({ tenantId, item, session = null }) {
  if (!item?.lotId) return null;

  const q = InventoryLot.findOne({ _id: item.lotId, tenantId });
  if (session) q.session(session);
  const lot = await q;
  if (!lot) return null;

  const config = normalizePackConfig(lot);
  const restoreBreakdown = item.packBreakdown && packStateToBaseUnits(item.packBreakdown, config) === item.quantity
    ? clonePackState(item.packBreakdown)
    : { sealedBoxes: 0, sealedPacks: 0, looseUnits: item.quantity };

  if (lot.expiryDate && new Date(lot.expiryDate) <= new Date()) {
    lot.expiredPackState = addPhysicalPacks(lot.expiredPackState, restoreBreakdown);
    lot.status = 'EXPIRED';
  } else {
    const currentSellable = getSellablePackState(lot);
    lot.sellablePackState = addPhysicalPacks(currentSellable, restoreBreakdown);
    if (lot.status === 'DEPLETED') lot.status = 'ACTIVE';
  }

  syncLotBuckets(lot);
  assertLotInvariants(lot);
  await lot.save(session ? { session } : {});
  return lot;
}

module.exports = {
  normalizePackConfig,
  packStateToBaseUnits,
  clonePackState,
  buildInitialPackState,
  getSellablePackState,
  availableContainers,
  syncLotBuckets,
  assertLotInvariants,
  deductPhysicalPacks,
  addPhysicalPacks,
  unpackPhysicalState,
  transferBetweenBuckets,
  reserveLotStock,
  releaseReservedLotStock,
  fulfillReservedLotStock,
  quarantineLotStock,
  releaseQuarantinedLotStock,
  recallBatch,
  sweepExpiredLots,
  getFiveBucketBatchSummary,
  shipLotTransferItem,
  receiveLotTransferItem,
  revertLotTransferItem,
};
