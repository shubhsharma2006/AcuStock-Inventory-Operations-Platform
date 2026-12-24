"use client";

import { useMyModules } from "@/hooks/use-module-permission";
import { useEffect, useRef, useState } from "react";
import { useCounterLocation } from "@/components/pharmacy/use-counter-location";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { apiFetch, downloadAuthenticatedPdf } from "@/lib/api";
import { remainingBatchStock, resolveMedicineScan } from "@/lib/resolve-medicine-scan";
import { ModuleGuard } from "@/components/ModuleGuard";
import {
  OFFLINE_BILLS_EVENT,
  buildProvisionalNumber,
  cachePosCatalog,
  deleteParkedBill,
  enqueueOfflineBill,
  listOfflineBills,
  listParkedBills,
  loadCachedPosCatalog,
  removeOfflineBill,
  saveParkedBill,
  searchCachedCatalog,
  type ParkedBill,
  type QueuedOfflineBill,
} from "@/lib/pos-offline-store";
import {
  hasWebSerialSupport,
  isThermalPrinterPaired,
  pairSerialThermalPrinter,
  printEscPosReceipt,
} from "@/lib/thermal-printer";

interface ActiveLot {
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

interface CatalogItem {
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
  activeLots: ActiveLot[];
}

function catalogQuery(search: string, shiftId?: string) {
  const term = search.trim();
  const scopeKey = `pos:${shiftId || "default"}`;
  return {
    queryKey: ["pharmacy-catalog", "pos", shiftId || "", term],
    queryFn: async () => {
      if (typeof navigator !== "undefined" && !navigator.onLine) {
        const [cached, bills] = await Promise.all([loadCachedPosCatalog(scopeKey), listOfflineBills()]);
        return searchCachedCatalog<ActiveLot, CatalogItem>(cached as CatalogItem[], term, bills);
      }
      try {
        const res = await apiFetch<{ items: CatalogItem[]; exactProductId: string | null }>(
          `/pharmacy/catalog?lookup=pos&search=${encodeURIComponent(term)}${shiftId ? `&shiftId=${encodeURIComponent(shiftId)}` : ""}`
        );
        if (!term && res.items.length) {
          void cachePosCatalog(scopeKey, res.items);
        }
        return res;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "";
        if (/Failed to fetch|NetworkError|Request timed out|Load failed/i.test(msg)) {
          const [cached, bills] = await Promise.all([loadCachedPosCatalog(scopeKey), listOfflineBills()]);
          return searchCachedCatalog<ActiveLot, CatalogItem>(cached as CatalogItem[], term, bills);
        }
        throw err;
      }
    },
  };
}

interface CartLine {
  batch: ActiveLot;
  productId: string;
  name: string;
  lotId: string;
  lotNumber: string;
  expiryDate: string;
  dispenseMode: "PACK" | "LOOSE";
  quantity: number;
  unitsPerPack: number;
  allowSplit: boolean;
  scheduleClass: string;
  prescriptionRequired?: boolean;
  packMrpPaise: number;
  discountPercent: number;
}

interface FinalizedInvoice {
  _id: string;
  invoiceNumber: string;
  invoiceDate: string;
  isOfflineProvisional?: boolean;
  paymentBreakdown?: Array<{ method: string; amountPaise: number }>;
  customerMeta?: {
    patientName?: string;
    doctorName?: string;
    prescriptionRef?: string;
  };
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
  totalsPaise?: {
    taxablePaise: number;
    totalTaxPaise: number;
    grandTotalPaise: number;
    grossProfitPaise: number;
  };
}

function formatINR(paise: number) {
  return `₹${(paise / 100).toFixed(2)}`;
}

export default function CounterBillingPage() {
  const { canAct } = useMyModules();
  const queryClient = useQueryClient();
  const location = useCounterLocation();
  const [search, setSearch] = useState("");
  const [cart, setCart] = useState<CartLine[]>([]);
  const currentCart = useRef<CartLine[]>([]);
  function updateCart(change: (lines: CartLine[]) => CartLine[]) {
    setVerified(false);
    currentCart.current = change(currentCart.current);
    setCart(currentCart.current);
  }
  const [patientName, setPatientName] = useState("");
  const [patientPhone, setPatientPhone] = useState("");
  const [doctorName, setDoctorName] = useState("");
  const [prescriptionRef, setPrescriptionRef] = useState("");
  const [paymentMethod, setPaymentMethod] = useState<"CASH" | "UPI" | "CARD" | "CREDIT" | "SPLIT">("CASH");
  const [splitCashRupees, setSplitCashRupees] = useState("");
  const [splitMethod, setSplitMethod] = useState<"UPI" | "CARD">("UPI");
  const [idempotencyKey, setIdempotencyKey] = useState(() => crypto.randomUUID());
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<FinalizedInvoice | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [parkedBills, setParkedBills] = useState<Array<ParkedBill<CartLine>>>([]);
  const [queuedBills, setQueuedBills] = useState<QueuedOfflineBill[]>([]);
  const [printerPaired, setPrinterPaired] = useState(() => isThermalPrinterPaired());
  const [printStatus, setPrintStatus] = useState<string>("");

  const [selectedId, setSelectedId] = useState("");
  const [counter, setCounter] = useState("");
  const [opening, setOpening] = useState("");
  const [openingShift, setOpeningShift] = useState(false);
  const validOpening = /^\d+(?:\.\d{1,2})?$/.test(opening) && Number.isSafeInteger(Math.round(Number(opening) * 100));
  const { data: shiftData } = useQuery<{ shifts: Array<{ _id: string; shiftNumber: string; counterCode: string; status: string }> }>({
    queryKey: ["my-pharmacy-open-shifts"],
    queryFn: () => apiFetch("/pharmacy/shifts?status=OPEN&mine=true"),
  });
  const activeShift = shiftData?.shifts.find(shift => shift._id === selectedId) || null;

  const [pendingScans, setPendingScans] = useState(0);
  const [closing, setClosing] = useState(false);
  const drawerBusy = openingShift || closing;

  useEffect(() => {
    void listParkedBills<CartLine>().then(setParkedBills);
    void listOfflineBills().then(setQueuedBills);
    const onOfflineChange = () => { void listOfflineBills().then(setQueuedBills); };
    window.addEventListener(OFFLINE_BILLS_EVENT, onOfflineChange);
    return () => window.removeEventListener(OFFLINE_BILLS_EVENT, onOfflineChange);
  }, []);

  async function holdCurrentBill() {
    if (!cart.length || submitting) return;
    const held: ParkedBill<CartLine> = {
      id: crypto.randomUUID(),
      label: patientName.trim() || `Held (${cart.length} items)`,
      parkedAt: new Date().toISOString(),
      cart,
      patientName,
      patientPhone,
      doctorName,
      prescriptionRef,
      paymentMethod,
    };
    await saveParkedBill(held);
    setParkedBills(await listParkedBills<CartLine>());
    setPatientName("");
    setPatientPhone("");
    setDoctorName("");
    setPrescriptionRef("");
    updateCart(() => []);
    setScanMessage(`Parked bill: ${held.label}`);
  }

  async function recallParkedBill(held: ParkedBill<CartLine>) {
    if (submitting || cart.length > 0) return;
    currentCart.current = held.cart;
    setCart(held.cart);
    setPatientName(held.patientName);
    setPatientPhone(held.patientPhone);
    setDoctorName(held.doctorName);
    setPrescriptionRef(held.prescriptionRef);
    setPaymentMethod(held.paymentMethod);
    setIdempotencyKey(crypto.randomUUID());
    await deleteParkedBill(held.id);
    setParkedBills(await listParkedBills<CartLine>());
    setScanMessage(`Recalled bill: ${held.label}`);
  }

  async function discardQueuedConflict(key: string) {
    await removeOfflineBill(key);
    setQueuedBills(await listOfflineBills());
  }

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "F2") {
        e.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      } else if (e.key === "F4") {
        e.preventDefault();
        void holdCurrentBill();
      } else if (e.key === "F8") {
        e.preventDefault();
        const order: Array<"CASH" | "UPI" | "CARD" | "SPLIT" | "CREDIT"> = ["CASH", "UPI", "CARD", "SPLIT", "CREDIT"];
        setPaymentMethod((prev) => order[(order.indexOf(prev) + 1) % order.length]);
      } else if ((e.key === "F9") || ((e.ctrlKey || e.metaKey) && e.key === "Enter")) {
        e.preventDefault();
        void handleCheckout();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });
  const [counted, setCounted] = useState("");
  const [closeResult, setCloseResult] = useState("");
  const canClose = canAct("pos.shift.close") && !cart.length && !pendingScans &&
    /^\d+(?:\.\d{1,2})?$/.test(counted) && Number.isSafeInteger(Math.round(Number(counted) * 100));
  async function closeCounter() {
    if (!activeShift || !canClose || closing || submitting) return;
    setClosing(true);
    setError(null);
    try {
      const { shift } = await apiFetch<{ shift: { expectedCashPaise: number; variancePaise: number } }>(
        "/pharmacy/shifts/" + activeShift._id + "/close",
        { method: "POST", body: JSON.stringify({ countedCashPaise: Math.round(Number(counted) * 100) }) });
      setCloseResult(activeShift.counterCode + " closed · Expected " + formatINR(shift.expectedCashPaise) +
        " · Variance " + formatINR(shift.variancePaise));
      setCounted("");
      setSelectedId("");
      await queryClient.invalidateQueries({ queryKey: ["my-pharmacy-open-shifts"] });
      await queryClient.invalidateQueries({ queryKey: ["pharmacy-reconciliation"] });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not close counter");
    } finally { setClosing(false); }
  }

  async function handleQuickOpenShift() {
    setError(null);
    if (pendingScans || currentCart.current.length || !canAct("pos.shift.open") || !counter.trim() || !validOpening || openingShift) return;
    setOpeningShift(true);
    try {
      const result = await apiFetch<{shift: {_id: string}}>("/pharmacy/shifts/open", {
        method: "POST",
        body: JSON.stringify({ warehouseId: location.warehouseId || undefined, counterCode: counter.trim(), openingFloatPaise: Math.round(Number(opening) * 100) }),
      });
      setCounted("");
      setCloseResult("");
      setSelectedId(result.shift._id);
      setOpening("");
      setCounter("");
      await queryClient.invalidateQueries({ queryKey: ["my-pharmacy-open-shifts"] });
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Failed to open counter shift");
    } finally {
      setOpeningShift(false);
    }
  }

  const [scanMessage, setScanMessage] = useState("");
  const searchRevision = useRef(0);
  const { data: catalogData, isLoading } = useQuery(catalogQuery(search, activeShift?._id));

  async function submitScan(term: string) {
    if (drawerBusy || !term.trim()) return;
    const revision = searchRevision.current;
    setPendingScans(count => count + 1);
    try {
      const result = await queryClient.fetchQuery(catalogQuery(term, activeShift?._id));
      const { item, lot, message } = resolveMedicineScan<ActiveLot, CatalogItem>(result, currentCart.current);
      if (!item || !lot) {
        if (revision === searchRevision.current) setScanMessage(message || "Select a batch.");
        return;
      }
      addToCart(item, lot, "PACK");
      if (revision === searchRevision.current) setScanMessage(`Added ${item.name} · batch ${lot.lotNumber}`);
    } catch {
      if (revision === searchRevision.current) setScanMessage("Lookup failed. Scan again.");
    } finally {
      setPendingScans(count => count - 1);
    }
  }

  const items = catalogData?.items || [];
  const needsRx = cart.some(c => c.scheduleClass !== "OTC" || c.prescriptionRequired);
  const [verified, setVerified] = useState(false);
  const rxReady = !needsRx || (canAct("pharmacy.prescription.verify") && verified &&
    patientName.trim() && doctorName.trim() && prescriptionRef.trim() && !cart.some(c => c.scheduleClass === "X"));

  function addToCart(item: CatalogItem, lot: ActiveLot, mode: "PACK" | "LOOSE") {
    const stock = remainingBatchStock(lot, currentCart.current);
    if (submitting || (mode === "PACK" ? !stock.packs : !stock.units)) return;
    const v = item.verticalData || {};
    const unitsPerPack = lot.unitsPerPack || 1;
    const packMrpPaise =
      lot.mrpPaise ?? item.mrpPaise ?? Math.round((item.mrp || 0) * 100);

    updateCart((prev) => {
      const idx = prev.findIndex((c) => c.lotId === lot._id && c.dispenseMode === mode);
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = { ...next[idx], quantity: next[idx].quantity + 1 };
        return next;
      }
      return [
        ...prev,
        {
          batch: lot,
          productId: item._id,
          name: item.name,
          lotId: lot._id,
          lotNumber: lot.lotNumber,
          expiryDate: lot.expiryDate,
          dispenseMode: mode,
          quantity: 1,
          unitsPerPack,
          allowSplit: Boolean(v.allowSplitDispensing),
          prescriptionRequired: v.prescriptionRequired,
          scheduleClass: v.scheduleClass || "OTC",
          packMrpPaise,
          discountPercent: v.defaultDiscountPercent || 0,
        },
      ];
    });
    setIdempotencyKey(crypto.randomUUID());
  }

  function canIncrement(line: CartLine) {
    const latest = items.find(item => item._id === line.productId)?.activeLots.find(lot => lot._id === line.lotId);
    const stock = remainingBatchStock(latest ?? line.batch, cart);
    return line.dispenseMode === "PACK" ? stock.packs > 0 : stock.units > 0;
  }

  function updateQty(index: number, delta: number) {
    if (submitting || (delta > 0 && !canIncrement(cart[index]))) return;
    updateCart((prev) =>
      prev
        .map((line, i) => (i === index ? { ...line, quantity: line.quantity + delta } : line))
        .filter((line) => line.quantity > 0)
    );
    setIdempotencyKey(crypto.randomUUID());
  }

  function estimateLinePaise(line: CartLine) {
    const baseUnits =
      line.dispenseMode === "PACK" ? line.quantity * line.unitsPerPack : line.quantity;
    const discountedPack = Math.round(
      (line.packMrpPaise * (100 - line.discountPercent)) / 100
    );
    return Math.round((discountedPack * baseUnits) / line.unitsPerPack);
  }

  const cartTotalPaise = cart.reduce((sum, l) => sum + estimateLinePaise(l), 0);

  const cashPaise = Math.round(Number(splitCashRupees) * 100);
  const remainderPaise = cartTotalPaise - cashPaise;
  const validSplit = /^\d+(?:\.\d{1,2})?$/.test(splitCashRupees) &&
    Number.isSafeInteger(cashPaise) && cashPaise > 0 && remainderPaise > 0;

  async function handleCheckout() {
    if (!rxReady || !canAct("pos.sale.create") || cart.length === 0 || !activeShift || (paymentMethod === "SPLIT" && !validSplit)) return;
    setSubmitting(true);
    setError(null);
    const paymentBreakdown = paymentMethod === "SPLIT" ? [
      { method: "CASH", amountPaise: cashPaise },
      { method: splitMethod, amountPaise: remainderPaise },
    ] : undefined;
    const checkoutBody = {
      lines: cart.map((c) => ({
        productId: c.productId,
        lotId: c.lotId,
        dispenseMode: c.dispenseMode,
        quantity: c.quantity,
      })),
      customerMeta: { patientName, patientPhone, doctorName, prescriptionRef, verified },
      paymentMethod,
      ...(paymentBreakdown ? { paymentBreakdown } : {}),
      shiftId: activeShift._id,
    };

    const queueBillOffline = async () => {
      const provisionalNumber = buildProvisionalNumber(activeShift._id);
      const queuedAt = new Date().toISOString();
      const provisionalItems = cart.map((c) => {
        const baseUnits = c.dispenseMode === "PACK" ? c.quantity * c.unitsPerPack : c.quantity;
        const lineTotalPaise = estimateLinePaise(c);
        return {
          name: c.name,
          batchNumber: c.lotNumber,
          expiryDate: c.expiryDate,
          dispenseMode: c.dispenseMode,
          quantity: c.quantity,
          baseUnitsDeducted: baseUnits,
          discountPercent: c.discountPercent,
          lineTotalPaise,
          taxablePaise: lineTotalPaise,
          cgstPaise: 0,
          sgstPaise: 0,
          grossProfitPaise: 0,
        };
      });
      const preview: FinalizedInvoice = {
        _id: `offline-${idempotencyKey}`,
        invoiceNumber: provisionalNumber,
        invoiceDate: queuedAt,
        isOfflineProvisional: true,
        paymentBreakdown: paymentBreakdown || [{ method: paymentMethod, amountPaise: cartTotalPaise }],
        customerMeta: { patientName, doctorName, prescriptionRef },
        items: provisionalItems,
        totalsPaise: {
          taxablePaise: cartTotalPaise,
          totalTaxPaise: 0,
          grandTotalPaise: cartTotalPaise,
          grossProfitPaise: 0,
        },
      };
      await enqueueOfflineBill({
        idempotencyKey,
        provisionalNumber,
        shiftId: activeShift._id,
        createdAt: queuedAt,
        status: "PENDING",
        payload: {
          ...checkoutBody,
          offlineMeta: { provisionalNumber, queuedAt },
        },
        receiptPreview: {
          ...preview,
          totalsPaise: preview.totalsPaise!,
        },
      });
      setQueuedBills(await listOfflineBills());
      setReceipt(preview);
      setPatientName("");
      setPatientPhone("");
      setDoctorName("");
      setPrescriptionRef("");
      setSearch("");
      setScanMessage(`Queued offline bill ${provisionalNumber}. Will sync automatically when online.`);
      setSplitCashRupees("");
      updateCart(() => []);
      setIdempotencyKey(crypto.randomUUID());
      void queryClient.invalidateQueries({ queryKey: ["pharmacy-catalog"] });
    };

    try {
      if (typeof navigator !== "undefined" && !navigator.onLine) {
        await queueBillOffline();
        return;
      }

      const res = await apiFetch<{ success: boolean; invoice: FinalizedInvoice }>(
        "/pharmacy/counter-bills",
        {
          method: "POST",
          headers: { "Idempotency-Key": idempotencyKey },
          body: JSON.stringify(checkoutBody),
        }
      );
      setReceipt(res.invoice);
      setPatientName("");
      setPatientPhone("");
      setDoctorName("");
      setPrescriptionRef("");
      setSearch("");
      setScanMessage("");
      setSplitCashRupees("");
      updateCart(() => []);
      setIdempotencyKey(crypto.randomUUID());
      queryClient.invalidateQueries({ queryKey: ["pharmacy-catalog"] });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Counter checkout failed";
      if (/Failed to fetch|NetworkError|Request timed out|Load failed/i.test(msg)) {
        await queueBillOffline();
      } else {
        setError(msg);
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <ModuleGuard moduleId="counter-billing">
      <div className="space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-2xl font-bold text-white">Counter Billing (POS)</h1>
            <p className="text-sm text-slate-400">
              FEFO batch picking, offline bill queue, parked carts (F4), keyboard shortcuts (F2/F8/F9), and ESC/POS thermal print.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {hasWebSerialSupport() && (
              <button
                type="button"
                onClick={() => {
                  void pairSerialThermalPrinter().then((ok) => {
                    setPrinterPaired(ok);
                    setPrintStatus(ok ? "80mm thermal printer paired." : "Printer pairing unavailable.");
                  }).catch(() => setPrintStatus("Printer pairing cancelled."));
                }}
                className="rounded-lg border border-white/15 bg-slate-900 px-3 py-1.5 text-xs font-semibold text-slate-200 hover:bg-slate-800"
              >
                {printerPaired ? "Thermal Printer Paired" : "Pair Thermal Printer"}
              </button>
            )}
            {cart.length > 0 && (
              <button
                type="button"
                onClick={() => void holdCurrentBill()}
                className="rounded-lg border border-amber-400/40 bg-amber-400/10 px-3 py-1.5 text-xs font-semibold text-amber-200 hover:bg-amber-400/20"
              >
                Hold Bill (F4)
              </button>
            )}
          </div>
        </div>

        {(parkedBills.length > 0 || queuedBills.some((b) => b.status === "CONFLICT")) && (
          <div className="space-y-2">
            {queuedBills.filter((b) => b.status === "CONFLICT").map((b) => (
              <div key={b.idempotencyKey} className="flex items-center justify-between gap-3 rounded-xl border border-rose-500/40 bg-rose-950/30 px-4 py-2.5 text-xs text-rose-200">
                <span>
                  Offline bill <strong>{b.provisionalNumber}</strong> needs review: {b.errorMessage || "Stock changed while offline"}
                </span>
                <button
                  type="button"
                  onClick={() => void discardQueuedConflict(b.idempotencyKey)}
                  className="rounded bg-rose-500/30 px-2.5 py-1 font-semibold hover:bg-rose-500/50"
                >
                  Dismiss
                </button>
              </div>
            ))}
            {parkedBills.length > 0 && (
              <div className="flex flex-wrap items-center gap-2 rounded-xl border border-white/10 bg-slate-900/60 px-3 py-2 text-xs">
                <span className="font-semibold text-slate-300">Held Bills:</span>
                {parkedBills.map((held) => (
                  <button
                    key={held.id}
                    type="button"
                    disabled={cart.length > 0 || submitting}
                    onClick={() => void recallParkedBill(held)}
                    className="rounded-lg border border-amber-400/30 bg-amber-400/10 px-2.5 py-1 text-amber-200 hover:bg-amber-400/20 disabled:opacity-40"
                  >
                    Recall {held.label}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
          {/* Left: Medicine & Batch Search */}
          <div className="lg:col-span-7 space-y-4">
            <input
              ref={searchInputRef}
              type="text"
              value={search}
              disabled={submitting || drawerBusy}
              aria-label="Search or scan medicine"
              onChange={e => {
                searchRevision.current++;
                setSearch(e.target.value);
                setScanMessage("");
              }}
              onKeyDown={e => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing && !e.repeat) {
                  e.preventDefault();
                  e.currentTarget.select();
                  void submitScan(e.currentTarget.value);
                }
              }}
              placeholder="Scan barcode or SKU, or search medicine name or salt"
              className="w-full rounded-xl border border-white/10 bg-slate-900/70 px-4 py-2.5 text-sm text-white placeholder:text-slate-500 outline-none focus:border-amber-400/50"
            />

            <p role="status" className="text-sm text-amber-200">{scanMessage}</p>
            {isLoading ? (
              <div className="text-sm text-slate-400">Loading medicine catalogue...</div>
            ) : items.length === 0 ? (
              <div className="rounded-xl border border-white/10 bg-slate-900/40 p-6 text-center text-sm text-slate-400">
                No medicines found. Add medicines and receive batches first.
              </div>
            ) : (
              <div className="space-y-3">
                {items.map((item) => {
                  const v = item.verticalData || {};
                  return (
                    <div
                      key={item._id}
                      className="rounded-2xl border border-white/10 bg-slate-900/60 p-4 space-y-3"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <div className="flex items-center gap-2">
                            <span className="font-semibold text-white">{item.name}</span>
                            {v.strength && (
                              <span className="rounded bg-slate-800 px-2 py-0.5 text-[11px] text-amber-300">
                                {v.strength}
                              </span>
                            )}
                            {v.scheduleClass && v.scheduleClass !== "OTC" && (
                              <span className="rounded bg-rose-500/20 px-2 py-0.5 text-[11px] font-bold text-rose-300">
                                Sch {v.scheduleClass}
                              </span>
                            )}
                          </div>
                          <p className="text-xs text-slate-400">{[item.sku, item.barcode].filter(Boolean).join(" · ")}</p>
                          {v.saltComposition && (
                            <p className="text-xs text-slate-400 mt-0.5">Salt: {v.saltComposition}</p>
                          )}
                        </div>
                        <div className="text-right text-xs text-slate-400">
                          <div>Discount: {v.defaultDiscountPercent || 0}%</div>
                          <div>GST: {item.taxRate}%</div>
                        </div>
                      </div>

                      {item.activeLots.length === 0 ? (
                        <div className="text-xs text-rose-400">No active non-expired batches available</div>
                      ) : (
                        <div className="space-y-2">
                          {item.activeLots.map((lot) => {
                            const stock = remainingBatchStock(lot, cart);
                            return (
                              <div
                                key={lot._id}
                                className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/5 bg-slate-950/60 px-3 py-2 text-xs"
                              >
                                <div className="space-y-0.5">
                                  <div className="font-mono font-semibold text-emerald-300">
                                    Batch {lot.lotNumber}
                                  </div>
                                  <div className="text-slate-400">
                                    Exp: {new Date(lot.expiryDate).toLocaleDateString()} • Available after cart:{" "}
                                    <span className="text-white font-medium">{stock.units}</span> units
                                    {lot.unitsPerPack > 1 && (
                                      <span className="text-slate-400">
                                        {" "}
                                        ({stock.packs} sealed + {stock.loose} loose)
                                      </span>
                                    )}
                                  </div>
                                </div>
                                <div className="flex items-center gap-2">
                                  <button
                                    type="button"
                                    disabled={submitting || drawerBusy || stock.packs === 0}
                                    onClick={() => addToCart(item, lot, "PACK")}
                                    className="rounded-lg bg-amber-400 px-2.5 py-1.5 font-semibold text-slate-950 hover:bg-amber-300 transition disabled:opacity-40"
                                  >
                                    +1 {item.uom || "Pack"}
                                  </button>
                                  {v.allowSplitDispensing && lot.unitsPerPack > 1 && (
                                    <button
                                      type="button"
                                      disabled={submitting || drawerBusy || stock.units === 0}
                                      onClick={() => addToCart(item, lot, "LOOSE")}
                                      className="rounded-lg border border-amber-400/40 px-2.5 py-1.5 font-semibold text-amber-300 hover:bg-amber-400/10 transition disabled:opacity-40"
                                    >
                                      +1 Loose Tab
                                    </button>
                                  )}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Right: Active Bill & Checkout */}
          <div className="lg:col-span-5 space-y-4">
            <div className="rounded-2xl border border-white/10 bg-slate-900/70 p-5 space-y-4">
              <h2 className="text-base font-bold text-white">Current Counter Bill</h2>

              {error && (
                <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-200">
                  {error}
                </div>
              )}

              {/* Patient / Prescription Metadata */}
              <div className="grid grid-cols-2 gap-2.5">
                <input
                  type="text"
                  placeholder={needsRx ? "Patient Name *" : "Patient Name (optional)"}
                  disabled={submitting || drawerBusy}
                  value={patientName}
                  onChange={(e) => {setVerified(false); setPatientName(e.target.value);}}
                  className="rounded-lg border border-white/10 bg-slate-950/70 px-3 py-2 text-xs text-white outline-none"
                />
                <input
                  type="text"
                  placeholder="Patient Phone"
                  disabled={submitting || drawerBusy}
                  value={patientPhone}
                  onChange={(e) => {setVerified(false); setPatientPhone(e.target.value);}}
                  className="rounded-lg border border-white/10 bg-slate-950/70 px-3 py-2 text-xs text-white outline-none"
                />
                <input
                  type="text"
                  placeholder={needsRx ? "Prescribing Doctor *" : "Doctor Name"}
                  disabled={submitting || drawerBusy}
                  value={doctorName}
                  onChange={(e) => {setVerified(false); setDoctorName(e.target.value);}}
                  className="rounded-lg border border-white/10 bg-slate-950/70 px-3 py-2 text-xs text-white outline-none"
                />
                <input
                  type="text"
                  placeholder="Prescription Ref"
                  disabled={submitting || drawerBusy}
                  value={prescriptionRef}
                  onChange={(e) => {setVerified(false); setPrescriptionRef(e.target.value);}}
                  className="rounded-lg border border-white/10 bg-slate-950/70 px-3 py-2 text-xs text-white outline-none"
                />
              </div>

              {needsRx && <div className="rounded-lg border border-amber-500/40 p-3 text-sm text-amber-200">
                {cart.some(c=>c.scheduleClass==="X") ? "This medicine requires a separate dispensing workflow." :
                  canAct("pharmacy.prescription.verify") ? <label className="flex gap-2">
                    <input type="checkbox" checked={verified} disabled={submitting} onChange={e=>setVerified(e.target.checked)}/>
                    I verified the prescription, patient, prescriber and reference for this bill.
                  </label> : "Ask an authorized pharmacist to complete this bill."}
              </div>}
              {cart.length === 0 ? (
                <div className="py-8 text-center text-xs text-slate-500">
                  Add medicines from the catalogue to start billing.
                </div>
              ) : (
                <div className="space-y-2.5">
                  {cart.map((line, idx) => (
                    <div
                      key={`${line.lotId}-${line.dispenseMode}`}
                      className="flex items-center justify-between gap-2 rounded-xl border border-white/5 bg-slate-950/60 p-3 text-xs"
                    >
                      <div>
                        <div className="font-semibold text-white">{line.name}</div>
                        <div className="text-slate-400">
                          Batch {line.lotNumber} • {line.dispenseMode === "LOOSE" ? "Loose Tablets" : "Sealed Packs"} ({line.discountPercent}% off)
                        </div>
                      </div>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          disabled={submitting || drawerBusy}
                          onClick={() => updateQty(idx, -1)}
                          className="h-6 w-6 rounded bg-slate-800 text-white hover:bg-slate-700 disabled:opacity-40"
                        >
                          -
                        </button>
                        <span className="w-6 text-center font-bold text-white">{line.quantity}</span>
                        <button
                          type="button"
                          disabled={submitting || !canIncrement(line)}
                          onClick={() => updateQty(idx, 1)}
                          className="h-6 w-6 rounded bg-slate-800 text-white hover:bg-slate-700 disabled:opacity-40"
                        >
                          +
                        </button>
                        <span className="ml-2 w-16 text-right font-semibold text-amber-300">
                          {formatINR(estimateLinePaise(line))}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              <fieldset disabled={submitting || openingShift || closing} className="grid gap-2 rounded-xl border border-white/10 bg-slate-950 p-3 text-sm text-white">
                <legend>Cash drawer</legend>
                <label>Your open counter
                  <select disabled={pendingScans > 0 || submitting || cart.length > 0} className="block w-full bg-slate-900 p-2" value={activeShift?._id || ""} onChange={e => { setCounted(""); setCloseResult(""); setSelectedId(e.target.value); }}>
                    <option value="">Select a counter</option>
                    {shiftData?.shifts.map(shift => <option key={shift._id} value={shift._id}>{shift.counterCode} · {shift.shiftNumber}</option>)}
                  </select>
                </label>
                {closeResult && <p role="status" className="text-emerald-300">{closeResult}</p>}
                {activeShift && canAct("pos.shift.close") && <details key={activeShift._id}>
                  <summary className="cursor-pointer">Close {activeShift.counterCode}</summary>
                  <label>Counted cash (₹)<input inputMode="decimal" className="block w-full bg-slate-900 p-2"
                    value={counted} onChange={e => setCounted(e.target.value)}/></label>
                  {cart.length > 0 && <p>Finish the current bill before closing.</p>}
                  <button type="button" disabled={!canClose} onClick={closeCounter}
                    className="mt-2 rounded bg-rose-300 px-3 py-2 text-slate-950 disabled:opacity-40">Confirm day close</button>
                </details>}
                {canAct("pos.shift.open") && !cart.length && <details><summary className="cursor-pointer">Open a new shift</summary>
                  {location.field}
                  <label className="block">Counter name<input className="block w-full bg-slate-900 p-2" value={counter} onChange={e => setCounter(e.target.value)}/></label>
                  <label className="block">Opening cash (₹)<input inputMode="decimal" className="block w-full bg-slate-900 p-2" value={opening} onChange={e => setOpening(e.target.value)}/></label>
                  <button type="button" disabled={pendingScans > 0 || !canAct("pos.shift.open") || !location.ready || !counter.trim() || !validOpening} onClick={handleQuickOpenShift} className="mt-2 rounded bg-amber-400 px-3 py-2 text-slate-950 disabled:opacity-40">Open this counter</button>
                </details>}
              </fieldset>

              <div className="border-t border-white/10 pt-3 flex items-center justify-between">
                <select
                  value={paymentMethod}
                  onChange={(e) => setPaymentMethod(e.target.value as "CASH" | "UPI" | "CARD" | "CREDIT" | "SPLIT")}
                  className="rounded-lg border border-white/10 bg-slate-950 px-3 py-1.5 text-xs text-white"
                >
                  <option value="CASH">Cash</option>
                  <option value="UPI">UPI</option>
                  <option value="CARD">Card</option>
                  <option value="SPLIT">Split payment</option>
                  <option value="CREDIT">Patient Credit</option>
                </select>
                <div className="text-right">
                  <div className="text-[11px] text-slate-400">Payable Total</div>
                  <div className="text-xl font-black text-emerald-400">{formatINR(cartTotalPaise)}</div>
                </div>
              </div>

              {paymentMethod === "SPLIT" && (
                <div className="grid grid-cols-2 gap-2 rounded-xl border border-white/10 bg-slate-950/60 p-2.5 text-xs">
                  <label>Cash received (₹)
                    <input inputMode="decimal" value={splitCashRupees}
                      onChange={e => setSplitCashRupees(e.target.value)}
                      className="block w-full rounded-lg border border-white/10 bg-slate-900 px-2.5 py-1.5 text-white" />
                  </label>
                  <label>Balance via
                    <select value={splitMethod} onChange={e => setSplitMethod(e.target.value as "UPI" | "CARD")}
                      className="block w-full rounded-lg border border-white/10 bg-slate-900 px-2.5 py-1.5 text-white">
                      <option value="UPI">UPI</option><option value="CARD">Card</option>
                    </select>
                  </label>
                  <p className="col-span-2" role="status">{validSplit
                    ? `${splitMethod}: ${formatINR(remainderPaise)}`
                    : "Enter a cash amount greater than zero and below the bill total."}</p>
                </div>
              )}

              <button
                type="button"
                disabled={!rxReady || !canAct("pos.sale.create") || cart.length === 0 || submitting || pendingScans > 0 || !activeShift || (paymentMethod === "SPLIT" && !validSplit)}
                onClick={handleCheckout}
                className="w-full rounded-xl bg-gradient-to-r from-amber-400 to-orange-500 py-3 text-sm font-bold text-slate-950 disabled:opacity-40 hover:brightness-105 transition"
              >
                {submitting ? "Finalizing Bill..." : "Finalize & Print Counter Bill"}
              </button>
            </div>

            {receipt && (
              <div className="rounded-2xl border border-emerald-500/30 bg-emerald-950/20 p-5 space-y-3 print:bg-white print:text-black">
                <div className="flex items-center justify-between">
                  <div>
                    <div className="text-xs font-bold uppercase text-emerald-400">
                      {receipt.isOfflineProvisional ? "Offline Provisional Receipt (Queued)" : "Tax Invoice Issued"}
                    </div>
                    <div className="text-sm font-mono font-bold text-white">{receipt.invoiceNumber}</div>
                  </div>
                  <div className="flex items-center gap-2 print:hidden">
                    {!receipt.isOfflineProvisional && (
                      <button
                        type="button"
                        onClick={() =>
                          downloadAuthenticatedPdf(
                            `/pharmacy/invoices/${receipt._id}/pdf?format=thermal`,
                            `${receipt.invoiceNumber}-thermal.pdf`
                          ).catch(() => {})
                        }
                        className="rounded-lg bg-emerald-500/20 border border-emerald-400/40 px-3 py-1.5 text-xs font-semibold text-emerald-200 hover:bg-emerald-400/30"
                      >
                        80mm PDF
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        void printEscPosReceipt({
                          invoiceNumber: receipt.invoiceNumber,
                          invoiceDate: receipt.invoiceDate,
                          patientName: receipt.customerMeta?.patientName,
                          doctorName: receipt.customerMeta?.doctorName,
                          items: receipt.items,
                          totalsPaise: receipt.totalsPaise,
                          paymentBreakdown: receipt.paymentBreakdown,
                          isOfflineProvisional: receipt.isOfflineProvisional,
                          openCashDrawer: true,
                        }).then((mode) => {
                          if (mode === "fallback") window.print();
                          else setPrintStatus("Printed via ESC/POS thermal printer.");
                        });
                      }}
                      className="rounded-lg border border-emerald-400/40 px-3 py-1.5 text-xs font-semibold text-emerald-300 hover:bg-emerald-400/10"
                    >
                      {printerPaired ? "ESC/POS Print" : "Print"}
                    </button>
                  </div>
                </div>
                {printStatus && <p className="text-xs text-emerald-300 print:hidden">{printStatus}</p>}
                <div className="space-y-1 text-xs text-slate-300">
                  {receipt.items.map((it, i) => (
                    <div key={i} className="flex justify-between">
                      <span>
                        {it.name} (Batch {it.batchNumber}, {it.baseUnitsDeducted} {it.baseUnitsDeducted === 1 ? "unit" : "units"})
                      </span>
                      <span className="font-semibold">{formatINR(it.lineTotalPaise)}</span>
                    </div>
                  ))}
                </div>
                {receipt.totalsPaise && (
                  <div className="border-t border-white/10 pt-2 text-xs space-y-1">
                    <div className="flex justify-between text-slate-400">
                      <span>Taxable Value (Excl. GST)</span>
                      <span>{formatINR(receipt.totalsPaise.taxablePaise)}</span>
                    </div>
                    <div className="flex justify-between text-slate-400">
                      <span>GST Collected</span>
                      <span>{formatINR(receipt.totalsPaise.totalTaxPaise)}</span>
                    </div>
                    <div className="flex justify-between font-bold text-white">
                      <span>Grand Total</span>
                      <span>{formatINR(receipt.totalsPaise.grandTotalPaise)}</span>
                    </div>
                    {receipt.paymentBreakdown?.map((payment, index) => (
                      <div className="flex justify-between" key={index}>
                        <span>{payment.method}</span><span>{formatINR(payment.amountPaise)}</span>
                      </div>
                    ))}
                    <div className="flex justify-between text-emerald-400">
                      <span>Gross Profit (Excl. GST)</span>
                      <span>{formatINR(receipt.totalsPaise.grossProfitPaise)}</span>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </ModuleGuard>
  );
}
