export interface OfflineLot {
  _id: string;
  lotNumber: string;
  expiryDate: string;
  remainingQty: number;
  sealedPacks: number;
  availablePacks: number;
  looseUnitsAvailable: number;
  unitsPerPack: number;
  mrpPaise?: number;
}

export interface OfflineCatalogItem {
  _id: string;
  name: string;
  sku?: string;
  barcode?: string;
  uom: string;
  taxRate: number;
  mrp?: number;
  mrpPaise?: number;
  verticalData?: {
    saltComposition?: string;
    dosageForm?: string;
    strength?: string;
    scheduleClass?: string;
    prescriptionRequired?: boolean;
    unitsPerPack?: number;
    allowSplitDispensing?: boolean;
    defaultDiscountPercent?: number;
  };
  activeLots: OfflineLot[];
}

export interface OfflineBillLine {
  productId: string;
  lotId: string;
  dispenseMode: "PACK" | "LOOSE";
  quantity: number;
  name?: string;
  batchNumber?: string;
  unitsPerPack?: number;
  lineTotalPaise?: number;
}

export interface QueuedOfflineBill {
  idempotencyKey: string;
  provisionalNumber: string;
  shiftId: string;
  createdAt: string;
  status: "PENDING" | "SYNCING" | "CONFLICT" | "SYNCED";
  errorMessage?: string;
  officialInvoiceNumber?: string;
  payload: {
    lines: Array<{ productId: string; lotId: string; dispenseMode: "PACK" | "LOOSE"; quantity: number }>;
    customerMeta: {
      patientName: string;
      patientPhone: string;
      doctorName: string;
      prescriptionRef: string;
      verified: boolean;
    };
    paymentMethod: "CASH" | "UPI" | "CARD" | "CREDIT" | "SPLIT";
    paymentBreakdown?: Array<{ method: string; amountPaise: number }>;
    shiftId: string;
    offlineMeta: { provisionalNumber: string; queuedAt: string };
  };
  receiptPreview: {
    _id: string;
    invoiceNumber: string;
    invoiceDate: string;
    items: Array<{
      name: string;
      batchNumber: string;
      expiryDate: string;
      dispenseMode: string;
      quantity: number;
      baseUnitsDeducted: number;
      discountPercent: number;
      lineTotalPaise: number;
      taxablePaise: number;
      cgstPaise: number;
      sgstPaise: number;
      grossProfitPaise: number;
    }>;
    totalsPaise: {
      taxablePaise: number;
      totalTaxPaise: number;
      grandTotalPaise: number;
      grossProfitPaise: number;
    };
    paymentBreakdown?: Array<{ method: string; amountPaise: number }>;
    isOfflineProvisional?: boolean;
  };
}

export interface ParkedBill<CartLine = unknown> {
  id: string;
  label: string;
  parkedAt: string;
  cart: CartLine[];
  patientName: string;
  patientPhone: string;
  doctorName: string;
  prescriptionRef: string;
  paymentMethod: "CASH" | "UPI" | "CARD" | "CREDIT" | "SPLIT";
}

const DB_NAME = "acustock_pos_v1";
const DB_VERSION = 1;
const STORE_CATALOG = "catalog";
const STORE_BILLS = "offlineBills";
const STORE_PARKED = "parkedBills";
export const OFFLINE_BILLS_EVENT = "acustock:offline-bills-changed";

export function buildProvisionalNumber(shiftId: string, seqHint: number = Date.now()): string {
  const shortShift = (shiftId || "POS").slice(-4).toUpperCase();
  const suffix = String(seqHint).slice(-6);
  return `OFF-${shortShift}-${suffix}`;
}

export function deductQueuedBillsFromCatalog<L extends OfflineLot, I extends { _id: string; activeLots: L[] }>(
  items: I[],
  bills: QueuedOfflineBill[],
  now: Date = new Date()
): I[] {
  const deductedByLot = new Map<string, number>();
  for (const bill of bills) {
    if (bill.status === "SYNCED") continue;
    for (const line of bill.payload.lines) {
      const prev = deductedByLot.get(line.lotId) || 0;
      const units = line.dispenseMode === "PACK"
        ? line.quantity * (bill.receiptPreview.items.find((it) => it.batchNumber)?.baseUnitsDeducted
          ? Math.max(1, Math.round((bill.receiptPreview.items.find((it) => it.batchNumber)?.baseUnitsDeducted || line.quantity) / Math.max(1, line.quantity)))
          : 1)
        : line.quantity;
      // Prefer exact unit calculation from lot metadata when adjusting below
      deductedByLot.set(line.lotId, prev + units);
    }
  }

  // Recompute exact base-unit deductions using each lot's unitsPerPack
  const exactDeducted = new Map<string, number>();
  const lotPackSize = new Map<string, number>();
  for (const item of items) {
    for (const lot of item.activeLots) {
      lotPackSize.set(lot._id, Math.max(1, lot.unitsPerPack || 1));
    }
  }
  for (const bill of bills) {
    if (bill.status === "SYNCED") continue;
    for (const line of bill.payload.lines) {
      const packSize = lotPackSize.get(line.lotId) || 1;
      const units = line.dispenseMode === "PACK" ? line.quantity * packSize : line.quantity;
      exactDeducted.set(line.lotId, (exactDeducted.get(line.lotId) || 0) + units);
    }
  }

  const nowMs = now.getTime();
  return items.map((item) => ({
    ...item,
    activeLots: item.activeLots
      .map((lot) => {
        if (new Date(lot.expiryDate).getTime() <= nowMs) return null;
        const used = exactDeducted.get(lot._id) || 0;
        const unitsPerPack = Math.max(1, lot.unitsPerPack || 1);
        const remainingQty = Math.max(0, lot.remainingQty - used);
        if (remainingQty <= 0) return null;
        const availablePacks = Math.floor(remainingQty / unitsPerPack);
        return {
          ...lot,
          remainingQty,
          availablePacks,
          sealedPacks: availablePacks,
          looseUnitsAvailable: remainingQty % unitsPerPack,
        };
      })
      .filter((lot): lot is L => lot !== null),
  }));
}

export function searchCachedCatalog<L extends OfflineLot, I extends OfflineCatalogItem & { activeLots: L[] }>(
  items: I[],
  rawSearch: string,
  queuedBills: QueuedOfflineBill[] = [],
  now: Date = new Date()
): { items: I[]; exactProductId: string | null } {
  const adjusted = deductQueuedBillsFromCatalog(items, queuedBills, now);
  const term = rawSearch.trim();
  if (!term) return { items: adjusted.slice(0, 40), exactProductId: null };

  const upper = term.toUpperCase();
  const exact = adjusted.filter((item) => item.barcode === term || item.sku?.toUpperCase() === upper);
  if (exact.length > 0) {
    return { items: exact.slice(0, 40), exactProductId: exact.length === 1 ? exact[0]._id : null };
  }

  const lower = term.toLowerCase();
  const matched = adjusted.filter((item) =>
    item.name.toLowerCase().includes(lower) ||
    (item.sku && item.sku.toLowerCase().includes(lower)) ||
    (item.barcode && item.barcode.includes(term)) ||
    Boolean(item.verticalData?.saltComposition?.toLowerCase().includes(lower))
  );
  return { items: matched.slice(0, 40), exactProductId: null };
}

export async function syncOfflineBillsWith(
  bills: QueuedOfflineBill[],
  submitter: (bill: QueuedOfflineBill) => Promise<{ invoice?: { invoiceNumber?: string } }>,
  onUpdate?: (bill: QueuedOfflineBill) => Promise<void>
): Promise<{ synced: number; conflicts: number; remaining: QueuedOfflineBill[] }> {
  let synced = 0;
  let conflicts = 0;
  const remaining: QueuedOfflineBill[] = [];

  for (const bill of bills) {
    if (bill.status === "SYNCED") continue;
    try {
      const res = await submitter(bill);
      const updated: QueuedOfflineBill = {
        ...bill,
        status: "SYNCED",
        errorMessage: undefined,
        officialInvoiceNumber: res.invoice?.invoiceNumber,
      };
      if (onUpdate) await onUpdate(updated);
      synced += 1;
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Sync failed";
      const isNetwork = /Failed to fetch|NetworkError|Request timed out|Load failed/i.test(msg);
      const updated: QueuedOfflineBill = {
        ...bill,
        status: isNetwork ? "PENDING" : "CONFLICT",
        errorMessage: msg,
      };
      if (!isNetwork) conflicts += 1;
      if (onUpdate) await onUpdate(updated);
      remaining.push(updated);
    }
  }

  return { synced, conflicts, remaining };
}

function openPosDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB unavailable"));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_CATALOG)) db.createObjectStore(STORE_CATALOG, { keyPath: "scopeKey" });
      if (!db.objectStoreNames.contains(STORE_BILLS)) db.createObjectStore(STORE_BILLS, { keyPath: "idempotencyKey" });
      if (!db.objectStoreNames.contains(STORE_PARKED)) db.createObjectStore(STORE_PARKED, { keyPath: "id" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("Failed to open POS IndexedDB"));
  });
}

function notifyOfflineBillsChanged() {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(OFFLINE_BILLS_EVENT));
  }
}

export async function cachePosCatalog(scopeKey: string, items: OfflineCatalogItem[]): Promise<void> {
  try {
    const db = await openPosDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_CATALOG, "readwrite");
      tx.objectStore(STORE_CATALOG).put({ scopeKey, items, updatedAt: new Date().toISOString() });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Non-fatal in private browsing or SSR
  }
}

export async function loadCachedPosCatalog(scopeKey: string): Promise<OfflineCatalogItem[]> {
  try {
    const db = await openPosDb();
    return await new Promise<OfflineCatalogItem[]>((resolve) => {
      const tx = db.transaction(STORE_CATALOG, "readonly");
      const req = tx.objectStore(STORE_CATALOG).get(scopeKey);
      req.onsuccess = () => resolve((req.result as { items?: OfflineCatalogItem[] } | undefined)?.items || []);
      req.onerror = () => resolve([]);
    });
  } catch {
    return [];
  }
}

export async function enqueueOfflineBill(bill: QueuedOfflineBill): Promise<void> {
  const db = await openPosDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_BILLS, "readwrite");
    tx.objectStore(STORE_BILLS).put(bill);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  notifyOfflineBillsChanged();
}

export async function updateOfflineBill(bill: QueuedOfflineBill): Promise<void> {
  const db = await openPosDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_BILLS, "readwrite");
    tx.objectStore(STORE_BILLS).put(bill);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  notifyOfflineBillsChanged();
}

export async function removeOfflineBill(idempotencyKey: string): Promise<void> {
  const db = await openPosDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_BILLS, "readwrite");
    tx.objectStore(STORE_BILLS).delete(idempotencyKey);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  notifyOfflineBillsChanged();
}

export async function listOfflineBills(): Promise<QueuedOfflineBill[]> {
  try {
    const db = await openPosDb();
    return await new Promise<QueuedOfflineBill[]>((resolve) => {
      const tx = db.transaction(STORE_BILLS, "readonly");
      const req = tx.objectStore(STORE_BILLS).getAll();
      req.onsuccess = () => {
        const rows = (req.result as QueuedOfflineBill[]) || [];
        resolve(rows.filter((r) => r.status !== "SYNCED").sort((a, b) => a.createdAt.localeCompare(b.createdAt)));
      };
      req.onerror = () => resolve([]);
    });
  } catch {
    return [];
  }
}

export async function saveParkedBill<CartLine>(bill: ParkedBill<CartLine>): Promise<void> {
  const db = await openPosDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_PARKED, "readwrite");
    tx.objectStore(STORE_PARKED).put(bill);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function listParkedBills<CartLine>(): Promise<Array<ParkedBill<CartLine>>> {
  try {
    const db = await openPosDb();
    return await new Promise((resolve) => {
      const tx = db.transaction(STORE_PARKED, "readonly");
      const req = tx.objectStore(STORE_PARKED).getAll();
      req.onsuccess = () => resolve(((req.result as Array<ParkedBill<CartLine>>) || []).sort((a, b) => b.parkedAt.localeCompare(a.parkedAt)));
      req.onerror = () => resolve([]);
    });
  } catch {
    return [];
  }
}

export async function deleteParkedBill(id: string): Promise<void> {
  const db = await openPosDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_PARKED, "readwrite");
    tx.objectStore(STORE_PARKED).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}
