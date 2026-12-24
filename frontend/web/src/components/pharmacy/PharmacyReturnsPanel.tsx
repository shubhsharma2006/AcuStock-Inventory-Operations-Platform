"use client";

import { useMyModules } from "@/hooks/use-module-permission";
import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { apiFetch } from "@/lib/api";

interface InvoiceItemLine {
  _id: string;
  name: string;
  batchNumber: string;
  dispenseMode: string;
  baseUnitsDeducted: number;
  returnedBaseUnits?: number;
  lineTotalPaise: number;
  refundedPaise?: number;
}

interface LookupInvoice {
  _id: string;
  invoiceNumber: string;
  invoiceDate: string;
  saleChannel: string;
  customerMeta?: { patientName?: string; patientPhone?: string };
  items: InvoiceItemLine[];
}

interface PendingCreditNote {
  _id: string;
  creditNoteNumber: string;
  originalInvoiceNumber: string;
  refundStatus: string;
  appliedToDuePaise?: number;
  payoutPaise?: number;
  totalsPaise?: { grandTotalPaise: number };
}

const formatINR = (paise: number) => `₹${((paise || 0) / 100).toFixed(2)}`;

export function PharmacyReturnsPanel() {
  const { canAct } = useMyModules();
  const queryClient = useQueryClient();
  const [query, setQuery] = useState("");
  const [selectedInvoice, setSelectedInvoice] = useState<LookupInvoice | null>(null);
  const [lineId, setLineId] = useState("");
  const [returnQty, setReturnQty] = useState(1);
  const [dispenseMode, setDispenseMode] = useState<"PACK" | "LOOSE">("LOOSE");
  const [disposition, setDisposition] = useState<"QUARANTINE" | "RESTOCK" | "SCRAP">("QUARANTINE");
  const [packagingIntact, setPackagingIntact] = useState(false);
  const [coldChainMaintained, setColdChainMaintained] = useState(true);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const rtvAttempt = useRef<{ payload: string; key: string } | null>(null);
  // RTV State
  const [rtvLotId, setRtvLotId] = useState("");
  const [rtvSupplierId, setRtvSupplierId] = useState("");
  const [rtvBucket, setRtvBucket] = useState<"EXPIRED" | "QUARANTINE" | "SELLABLE">("EXPIRED");
  const [rtvQty, setRtvQty] = useState(1);

  const { data: lookupData } = useQuery<{ invoices: LookupInvoice[] }>({
    queryKey: ["pharmacy-invoice-lookup", query],
    queryFn: () => apiFetch(`/pharmacy/invoices/lookup?q=${encodeURIComponent(query)}`),
  });
  const { data: reconData } = useQuery<{
    pendingCreditNotePayouts?: { items: PendingCreditNote[] };
    shifts?: Array<{ shift: { _id: string; shiftNumber: string; status: string } }>;
  }>({
    queryKey: ["pharmacy-recon-returns"],
    queryFn: () => apiFetch("/pharmacy/reports/reconciliation"),
  });
  const { data: batchData } = useQuery<{ lots: Array<{ _id: string; lotNumber: string; expiredQty: number; quarantinedQty: number; effectiveSellableUnits: number; supplierId?: string; warehouseId?: { name: string }; productId?: { name: string }; status: string }> }>({
    queryKey: ["pharmacy-batches-rtv"],
    queryFn: () => apiFetch("/pharmacy/batches/summary"),
  });
  const selectedLot = batchData?.lots.find(lot => lot._id === rtvLotId);
  const available = selectedLot && ({ EXPIRED: selectedLot.expiredQty, QUARANTINE: selectedLot.quarantinedQty, SELLABLE: selectedLot.effectiveSellableUnits })[rtvBucket] || 0;
  const { data: supData } = useQuery<{ companies?: Array<{ _id: string; name: string; type: string }> }>({
    queryKey: ["pharmacy-suppliers-rtv"],
    queryFn: () =>
      apiFetch<{ companies?: Array<{ _id: string; name: string; type: string }> }>(
        "/companies?type=SUPPLIER"
      ).catch(() => ({ companies: [] })),
  });

  const invoices = lookupData?.invoices || [];
  const pendingPayouts = reconData?.pendingCreditNotePayouts?.items || [];
  const [payoutShiftId, setPayoutShiftId] = useState("");
  const { data: drawers } = useQuery<{ shifts: Array<{_id: string; counterCode: string}> }>({
    queryKey: ["my-pharmacy-open-shifts"],
    queryFn: () => apiFetch("/pharmacy/shifts?status=OPEN&mine=true"),
  });
  const openShift = drawers?.shifts.find(shift => shift._id === payoutShiftId);


  async function handleReturnSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!canAct("pos.return.create") || !selectedInvoice || !lineId) return;
    setSubmitting(true);
    setError(null);
    setFeedback(null);
    try {
      const res = await apiFetch<{ rma: { rmaNumber: string }; creditNote: PendingCreditNote }>(
        "/pharmacy/returns",
        {
          method: "POST",
          headers: { "Idempotency-Key": crypto.randomUUID() },
          body: JSON.stringify({
            invoiceId: selectedInvoice._id,
            packagingIntact,
            coldChainMaintained,
            lines: [{
              invoiceItemId: lineId,
              returnQty,
              dispenseMode,
              requestedDisposition: disposition,
            }],
          }),
        }
      );
      const note = res.creditNote;
      const applied = note.appliedToDuePaise ? ` Applied ${formatINR(note.appliedToDuePaise)} to the balance.` : "";
      const pending = note.payoutPaise ? ` Pending payout ${formatINR(note.payoutPaise)}.` : "";
      setFeedback(`Return ${res.rma.rmaNumber} processed. Credit note ${note.creditNoteNumber}.${applied}${pending}`);
      await queryClient.invalidateQueries({ queryKey: ["pharmacy-invoice-lookup"] });
      await queryClient.invalidateQueries({ queryKey: ["pharmacy-recon-returns"] });
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Return failed");
    } finally {
      setSubmitting(false);
    }
  }

  async function handlePayout(cnId: string, refundMethod: "CASH" | "UPI" | "STORE_CREDIT") {
    setError(null);
    setFeedback(null);
    try {
      await apiFetch(`/pharmacy/credit-notes/${cnId}/payout`, {
        method: "POST",
        headers: { "Idempotency-Key": crypto.randomUUID() },
        body: JSON.stringify({
          refundMethod,
          shiftId: refundMethod === "CASH" ? openShift?._id : null,
        }),
      });
      setFeedback(`Credit Note refund completed via ${refundMethod}.`);
      await queryClient.invalidateQueries({ queryKey: ["pharmacy-recon-returns"] });
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Refund payout failed");
    }
  }

  async function handleRtvSubmit(e: React.FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    setFeedback(null);
    try {
      const payload = JSON.stringify({lotId: rtvLotId, supplierId: rtvSupplierId, sourceBucket: rtvBucket, qty: rtvQty});
      if (rtvAttempt.current?.payload !== payload) rtvAttempt.current = { payload, key: crypto.randomUUID() };
      const res = await apiFetch<{ rtv: { rmaNumber: string }; returnedBaseUnits: number }>("/pharmacy/rtv", {
        method: "POST",
        headers: { "Idempotency-Key": rtvAttempt.current.key },
        body: payload,
      });
      rtvAttempt.current = null;
      setRtvLotId("");
      setRtvSupplierId("");
      setRtvQty(1);
      setFeedback(`Supplier RTV ${res.rtv.rmaNumber} dispatched (${res.returnedBaseUnits} base units).`);
      await Promise.all(["pharmacy-batches-rtv","pharmacy-batches-summary","pharmacy-expiry-risk"].map(
        key => queryClient.invalidateQueries({ queryKey: [key] })
      ));
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Supplier RTV failed");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-white">Pharmacy Returns, Refund Payouts &amp; Supplier RTV</h1>
        <p className="text-sm text-slate-400">
          Process patient counter returns with pharmacist safety gates, settle decoupled Credit Note payouts, or dispatch expired batches to suppliers.
        </p>
      </div>

      {feedback && <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs text-emerald-200">{feedback}</div>}
      {error && <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-200">{error}</div>}

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        {/* Counter Bill Return Lookup */}
        <div className="rounded-2xl border border-white/10 bg-slate-900/60 p-5 space-y-4">
          <h2 className="text-sm font-bold text-amber-300 uppercase tracking-wider">1. Counter Bill Return</h2>
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search invoice # or patient phone..."
            className="w-full rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-xs text-white"
          />
          <div className="max-h-40 overflow-y-auto space-y-1.5">
            {invoices.map((inv) => (
              <button
                key={inv._id}
                type="button"
                onClick={() => {
                  setSelectedInvoice(inv);
                  setLineId(inv.items[0]?._id || "");
                }}
                className={`w-full rounded-lg border p-2.5 text-left text-xs transition ${
                  selectedInvoice?._id === inv._id
                    ? "border-amber-400 bg-amber-400/10"
                    : "border-white/5 bg-slate-950/60 hover:border-white/20"
                }`}
              >
                <div className="font-bold text-white">{inv.invoiceNumber}</div>
                <div className="text-slate-400">
                  {inv.customerMeta?.patientName || "Walk-in"} • {new Date(inv.invoiceDate).toLocaleDateString()}
                </div>
              </button>
            ))}
          </div>

          {selectedInvoice && (
            <form onSubmit={handleReturnSubmit} className="space-y-3 border-t border-white/10 pt-3">
              <select value={lineId} onChange={(e) => setLineId(e.target.value)} className="w-full rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-xs text-white">
                {selectedInvoice.items.map((it) => {
                  const rem = (it.baseUnitsDeducted || 0) - (it.returnedBaseUnits || 0);
                  return (
                    <option key={it._id} value={it._id}>
                      {it.name} (Batch {it.batchNumber} • {rem} returnable units)
                    </option>
                  );
                })}
              </select>
              <div className="grid grid-cols-3 gap-2">
                <input type="number" min={1} value={returnQty} onChange={(e) => setReturnQty(Number(e.target.value))} className="rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-xs text-white" />
                <select value={dispenseMode} onChange={(e) => setDispenseMode(e.target.value as "PACK" | "LOOSE")} className="rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-xs text-white">
                  <option value="LOOSE">Loose Units</option>
                  <option value="PACK">Sealed Packs</option>
                </select>
                <select value={disposition} onChange={(e) => setDisposition(e.target.value as typeof disposition)} className="rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-xs text-white">
                  <option value="QUARANTINE">Quarantine (Safe Default)</option>
                  <option value="RESTOCK">Restock (Pharmacist Req.)</option>
                  <option value="SCRAP">Scrap / Damaged</option>
                </select>
              </div>
              <div className="flex flex-wrap gap-4 text-xs text-slate-300">
                <label className="flex items-center gap-1.5">
                  <input type="checkbox" checked={packagingIntact} onChange={(e) => setPackagingIntact(e.target.checked)} className="mwg-accent-control" />
                  Packaging intact &amp; untampered
                </label>
                <label className="flex items-center gap-1.5">
                  <input type="checkbox" checked={coldChainMaintained} onChange={(e) => setColdChainMaintained(e.target.checked)} className="mwg-accent-control" />
                  Cold-chain maintained
                </label>
              </div>
              <button type="submit" disabled={submitting || !canAct("pos.return.create")} className="w-full rounded-xl bg-amber-400 py-2.5 text-xs font-bold text-slate-950">
                {submitting ? "Processing..." : "Issue Return & GST Credit Note"}
              </button>
            </form>
          )}
        </div>

        {/* Pending Credit Note Payouts + Supplier RTV */}
        <div className="space-y-5">
          <div className="rounded-2xl border border-white/10 bg-slate-900/60 p-5 space-y-3">
            <h2 className="text-sm font-bold text-amber-300 uppercase tracking-wider">
              2. Pending Refund Payouts ({pendingPayouts.length})
            </h2>
            {pendingPayouts.length > 0 && <label>Cash refund counter
              <select className="ml-2 bg-slate-900 p-2" value={openShift?._id || ""} onChange={e => setPayoutShiftId(e.target.value)}>
                <option value="">Select your drawer</option>
                {drawers?.shifts.map(shift => <option key={shift._id} value={shift._id}>{shift.counterCode}</option>)}
              </select>
            </label>}
            {pendingPayouts.length === 0 ? (
              <div className="text-xs text-slate-400">No credit notes awaiting refund payout.</div>
            ) : (
              <div className="space-y-2">
                {pendingPayouts.map((cn) => (
                  <div key={cn._id} className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/5 bg-slate-950/60 p-3 text-xs">
                    <div>
                      <div className="font-bold text-white">{cn.creditNoteNumber}</div>
                      <div className="text-slate-400">Bill {cn.originalInvoiceNumber} • {formatINR(cn.payoutPaise ?? cn.totalsPaise?.grandTotalPaise ?? 0)}</div>
                    </div>
                    <div className="flex gap-1.5">
                      <button type="button" disabled={!openShift || !canAct("pos.refund.approve")} onClick={() => handlePayout(cn._id, "CASH")} className="rounded bg-emerald-500/20 border border-emerald-500/40 px-2.5 py-1 text-emerald-300">Pay Cash</button>
                      <button type="button" disabled={!canAct("pos.refund.approve")} onClick={() => handlePayout(cn._id, "UPI")} className="rounded bg-sky-500/20 border border-sky-500/40 px-2.5 py-1 text-sky-300">UPI</button>
                      {cn.payoutPaise == null && <button type="button" disabled={!canAct("pos.refund.approve")} onClick={() => handlePayout(cn._id, "STORE_CREDIT")} className="rounded bg-amber-500/20 border border-amber-500/40 px-2.5 py-1 text-amber-300">Store Credit</button>}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          <form onSubmit={handleRtvSubmit} className="rounded-2xl border border-white/10 bg-slate-900/60 p-5 space-y-3">
            <h2 className="text-sm font-bold text-amber-300 uppercase tracking-wider">3. Supplier Return-to-Vendor (RTV)</h2>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <select required value={rtvLotId} aria-label="Return batch" onChange={(e) => {
                const lot = batchData?.lots.find(l => l._id === e.target.value);
                setRtvLotId(e.target.value);
                setRtvSupplierId(lot?.supplierId || "");
                setRtvBucket(lot?.expiredQty ? "EXPIRED" : lot?.quarantinedQty ? "QUARANTINE" : "SELLABLE");
                setRtvQty(1);
              }} className="rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-xs text-white">
                <option value="">Select Batch Lot...</option>
                {(batchData?.lots || []).map((l) => (
                  <option key={l._id} value={l._id}>{l.productId?.name} · {l.lotNumber} · {l.warehouseId?.name} · {l.status} (Exp:{l.expiredQty} Quar:{l.quarantinedQty} Sell:{l.effectiveSellableUnits})</option>
                ))}
              </select>
              <select aria-label="Return supplier" required disabled={!!selectedLot?.supplierId} value={rtvSupplierId} onChange={(e) => setRtvSupplierId(e.target.value)} className="rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-xs text-white">
                <option value="">Select Supplier...</option>
                {selectedLot?.supplierId && !supData?.companies?.some(s => s._id === selectedLot.supplierId) && <option value={selectedLot.supplierId}>Original batch supplier</option>}
                {(supData?.companies || []).filter(s => s.type === "SUPPLIER").map((s) => <option key={s._id} value={s._id}>{s.name}</option>)}
              </select>
              <select aria-label="Stock bucket" value={rtvBucket} onChange={(e) => setRtvBucket(e.target.value as typeof rtvBucket)} className="rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-xs text-white">
                <option value="EXPIRED">From Expired Bucket</option>
                <option value="QUARANTINE">From Quarantine Bucket</option>
                <option value="SELLABLE">Near-Expiry from Sellable</option>
              </select>
              <input type="number" aria-label="Units to return" min={1} max={available} value={rtvQty} onChange={(e) => setRtvQty(Number(e.target.value))} placeholder="Base units" className="rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-xs text-white" />
            </div>
            {selectedLot && <p className="text-xs text-slate-300">{available} base units available in this bucket. Supplier credit is tracked separately.</p>}
            <button type="submit" disabled={submitting || !canAct("pharmacy.batch.manage") || !rtvSupplierId || !Number.isInteger(rtvQty) || rtvQty < 1 || rtvQty > available} className="w-full rounded-xl border border-rose-500/40 bg-rose-500/15 py-2 text-xs font-bold text-rose-200">
              Dispatch Supplier RTV
            </button>
          </form>
        </div>
      </div>
    </div>
  );
}
