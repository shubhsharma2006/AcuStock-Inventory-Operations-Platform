interface ScanBatch {
  _id: string;
  availablePacks: number;
  expiryDate: string;
  unitsPerPack: number;
  looseUnitsAvailable: number;
}

interface ScanCartLine {
  lotId: string;
  dispenseMode: "PACK" | "LOOSE";
  quantity: number;
}

export function remainingBatchStock(batch: ScanBatch, cart: ScanCartLine[]) {
  let packs = batch.availablePacks;
  let loose = batch.looseUnitsAvailable || 0;
  for (const line of cart) {
    if (line.lotId !== batch._id) continue;
    if (line.dispenseMode === "PACK") packs -= line.quantity;
    else loose -= line.quantity;
  }
  const size = Math.max(1, batch.unitsPerPack || 1);
  const opened = Math.ceil(Math.max(0, -loose) / size);
  if (packs < opened) return { packs: 0, loose: 0, units: 0 };
  return { packs: packs - opened, loose: loose + opened * size, units: packs * size + loose };
}

// The POS catalogue returns active lots in earliest-expiry order.
export function resolveMedicineScan<B extends ScanBatch, I extends { _id: string; activeLots: B[] }>(
  result: { items: I[]; exactProductId: string | null },
  cart: ScanCartLine[],
  now = Date.now()
) {
  const item = result.items.find(candidate => candidate._id === result.exactProductId);
  if (!item) {
    return { message: result.items.length ? "Select the medicine and batch below." : "No matching medicine." };
  }

  const lot = item.activeLots.find(batch =>
    Date.parse(batch.expiryDate) > now && remainingBatchStock(batch, cart).packs > 0
  );
  if (!lot) return { message: "No more sellable packs available for this medicine." };
  return { item, lot };
}
