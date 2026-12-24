"use client";

import { useMyModules } from "@/hooks/use-module-permission";
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { apiFetch } from "@/lib/api";

interface PreviewRow {
  rowNumber: number;
  externalSku: string;
  externalName: string;
  mappingSource: string | null;
  productId: string | null;
  productName: string | null;
  unitsPerPack: number;
  packsPerBox: number;
  batchNumber: string;
  expiryDate: string | null;
  shelfBin: string;
  mrpPaise: number;
  rateExGstPaisePerPack: number;
  purchaseDiscountPercent: number;
  gstRatePercent: number;
  status: string;
  issues: string[];
  costBreakdown: {
    paidPacks: number;
    freeBonusPacks: number;
    physicalPacksReceived: number;
    physicalBaseUnits: number;
    shortageBaseUnits: number;
    batchTotalCostPaise: number;
    shortageClaimPaise: number;
    packCostPaise: number;
  };
}

export function PharmacyBatchReceivingWorkbench() {
  const { canAct } = useMyModules();
  const queryClient = useQueryClient();
  const [warehouseId, setWarehouseId] = useState("");
  const { data: receiving } = useQuery<{ locations: { _id: string; name: string; code: string }[] }>({
    queryKey: ["receiving-locations"],
    queryFn: () => apiFetch("/pharmacy/receiving/locations"),
  });
  const [tab, setTab] = useState<"manual" | "csv" | "opening">("manual");
  const [feedback, setFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const { data: catalogData } = useQuery<{ items: Array<{ _id: string; name: string; sku?: string }> }>({
    queryKey: ["pharmacy-catalog-mini"],
    queryFn: () => apiFetch("/pharmacy/catalog"),
  });
  const { data: companiesData } = useQuery<{ companies?: Array<{ _id: string; name: string; gstin?: string }> }>({
    queryKey: ["pharmacy-suppliers"],
    queryFn: () =>
      apiFetch<{ companies?: Array<{ _id: string; name: string; gstin?: string }> }>(
        "/companies?type=SUPPLIER"
      ).catch(() => ({ companies: [] })),
  });

  const items = catalogData?.items || [];
  const suppliers = companiesData?.companies || [];

  // Manual Receive State
  const [mProductId, setMProductId] = useState("");
  const [mLotNumber, setMLotNumber] = useState("");
  const [mExpiry, setMExpiry] = useState("");
  const [mBoxes, setMBoxes] = useState(0);
  const [mPacks, setMPacks] = useState(10);
  const [mLoose, setMLoose] = useState(0);
  const [mInvoicedUnits, setMInvoicedUnits] = useState("");
  const [mMrpRupees, setMMrpRupees] = useState(100);
  const [mCostRupees, setMCostRupees] = useState(70);
  const [mShelfBin, setMShelfBin] = useState("");

  // Supplier CSV State
  const [supplierId, setSupplierId] = useState("");
  const [vendorInvoiceNumber, setVendorInvoiceNumber] = useState("");
  const [vendorInvoiceDate, setVendorInvoiceDate] = useState(new Date().toISOString().slice(0, 10));
  const [csvText, setCsvText] = useState(
    "supplier_sku,item_name,batch,exp,qty,free,physical_qty,mrp,rate,gst,shelf\nSUP-01,Paracetamol 500mg,B2027,2027-12-31,10,2,12,100,80,12,Rack A-1"
  );
  const [previewRows, setPreviewRows] = useState<PreviewRow[]>([]);
  const [shortagePolicy, setShortagePolicy] = useState<"CLAIMABLE_SHORTAGE" | "ABSORBED_BY_BUSINESS">("CLAIMABLE_SHORTAGE");

  // Opening Stock State
  const [openProductId, setOpenProductId] = useState("");
  const [openLotNumber, setOpenLotNumber] = useState("");
  const [openExpiry, setOpenExpiry] = useState("");
  const [openBoxes, setOpenBoxes] = useState(0);
  const [openPacks, setOpenPacks] = useState(9);
  const [openLoose, setOpenLoose] = useState(5);
  const [openMrpRupees, setOpenMrpRupees] = useState(100);
  const [openCostRupees, setOpenCostRupees] = useState(65);
  const [openShelfBin, setOpenShelfBin] = useState("Rack A-1");

  async function handleManualReceive(e: React.FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    setFeedback(null);
    try {
      const res = await apiFetch<{ lot: { lotNumber: string; remainingQty: number; shortageQty: number } }>(
        "/pharmacy/receive-batch",
        {
          method: "POST",
          headers: { "Idempotency-Key": crypto.randomUUID() },
          body: JSON.stringify({
            warehouseId,
            productId: mProductId,
            lotNumber: mLotNumber,
            expiryDate: mExpiry,
            receivedBoxes: mBoxes,
            receivedPacks: mPacks,
            receivedBaseUnits: mLoose,
            invoicedBaseUnits: mInvoicedUnits ? Number(mInvoicedUnits) : null,
            mrpPaise: Math.round(mMrpRupees * 100),
            costPaise: Math.round(mCostRupees * 100),
            shelfBin: mShelfBin,
          }),
        }
      );
      setFeedback(`Received batch ${res.lot.lotNumber} (${res.lot.remainingQty} base units, shortage: ${res.lot.shortageQty}).`);
      setMLotNumber("");
      await queryClient.invalidateQueries({ queryKey: ["pharmacy-batches-summary"] });
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Failed to receive batch");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleCsvPreview() {
    setSubmitting(true);
    setError(null);
    try {
      const res = await apiFetch<{ rows: PreviewRow[] }>("/pharmacy/import/supplier-csv/preview", {
        method: "POST",
        body: JSON.stringify({ supplierId: supplierId || null, csvText }),
      });
      setPreviewRows(res.rows || []);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "CSV preview failed");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleCsvCommit() {
    setSubmitting(true);
    setError(null);
    setFeedback(null);
    try {
      const payloadRows = previewRows
        .filter((r) => r.productId && r.batchNumber && r.expiryDate)
        .map((r) => ({
          productId: r.productId,
          batchNumber: r.batchNumber,
          expiryDate: r.expiryDate,
          paidPacks: r.costBreakdown.paidPacks,
          freeBonusPacks: r.costBreakdown.freeBonusPacks,
          physicalPacksReceived: r.costBreakdown.physicalPacksReceived,
          mrpPaise: r.mrpPaise,
          rateExGstPaisePerPack: r.rateExGstPaisePerPack,
          purchaseDiscountPercent: r.purchaseDiscountPercent,
          gstRatePercent: r.gstRatePercent,
          shortagePolicy,
          shelfBin: r.shelfBin,
          externalSku: r.externalSku,
          externalName: r.externalName,
          unitsPerPack: r.unitsPerPack,
          packsPerBox: r.packsPerBox,
        }));

      const res = await apiFetch<{ vendorBill: { billNumber: string }; lotIds: string[] }>(
        "/pharmacy/import/supplier-csv/commit",
        {
          method: "POST",
          headers: { "Idempotency-Key": crypto.randomUUID() },
          body: JSON.stringify({
            warehouseId,
            supplierId,
            vendorInvoiceNumber,
            vendorInvoiceDate,
            saveMappings: true,
            rows: payloadRows,
          }),
        }
      );
      setFeedback(`Committed ${res.lotIds.length} batch(es) and posted Vendor Bill ${res.vendorBill.billNumber}.`);
      setPreviewRows([]);
      await queryClient.invalidateQueries({ queryKey: ["pharmacy-batches-summary"] });
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Failed to commit supplier invoice CSV");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleOpeningStock(e: React.FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    setFeedback(null);
    try {
      const res = await apiFetch<{ importRecord: { importNumber: string }; lotIds: string[] }>(
        "/pharmacy/import/opening-stock",
        {
          method: "POST",
          headers: { "Idempotency-Key": crypto.randomUUID() },
          body: JSON.stringify({
            warehouseId,
            rows: [{
              productId: openProductId,
              lotNumber: openLotNumber,
              expiryDate: openExpiry,
              sealedBoxes: openBoxes,
              sealedPacks: openPacks,
              looseUnitsAvailable: openLoose,
              mrpPaise: Math.round(openMrpRupees * 100),
              costPaise: Math.round(openCostRupees * 100),
              shelfBin: openShelfBin,
            }],
          }),
        }
      );
      setFeedback(`Opening stock ${res.importRecord.importNumber} migrated (${res.lotIds.length} batch).`);
      setOpenLotNumber("");
      await queryClient.invalidateQueries({ queryKey: ["pharmacy-batches-summary"] });
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Opening stock migration failed");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-2xl font-bold text-white">Batch Receiving &amp; Supplier CSV</h1>
        <p className="text-sm text-slate-400">
          Receive boxes/strips/loose stock, import supplier invoices with free bonus &amp; shortage accounting, or migrate Day-1 opening balances.
        </p>
      </div>

      <label className="block text-sm text-slate-300">
        Receiving branch / warehouse
        <select value={warehouseId} disabled={submitting} onChange={e => setWarehouseId(e.target.value)}
          className="mt-2 block w-full rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-white">
          <option value="">Select an assigned warehouse</option>
          {receiving?.locations.map(location => <option key={location._id} value={location._id}>
            {location.name} ({location.code})
          </option>)}
        </select>
      </label>
      <div className="flex flex-wrap gap-2">
        {[
          { id: "manual", label: "Manual Batch Entry" },
          { id: "csv", label: "Supplier Invoice CSV" },
          { id: "opening", label: "Opening Stock Migration" },
        ].map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => setTab(t.id as typeof tab)}
            className={`rounded-xl px-4 py-2 text-xs font-bold transition ${
              tab === t.id
                ? "bg-amber-400 text-slate-950"
                : "border border-white/10 bg-slate-900/60 text-slate-300 hover:bg-white/5"
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {feedback && <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs text-emerald-200">{feedback}</div>}
      {error && <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-200">{error}</div>}

      {tab === "manual" && (
        <form onSubmit={handleManualReceive} className="rounded-2xl border border-white/10 bg-slate-900/60 p-5 grid grid-cols-1 gap-4 sm:grid-cols-3">
          <div>
            <label className="block text-xs text-slate-300 mb-1">Medicine *</label>
            <select required value={mProductId} onChange={(e) => setMProductId(e.target.value)} className="w-full rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-sm text-white">
              <option value="">Select medicine...</option>
              {items.map((it) => <option key={it._id} value={it._id}>{it.name}</option>)}
            </select>
          </div>
          <div>
            <label className="block text-xs text-slate-300 mb-1">Batch Number *</label>
            <input required value={mLotNumber} onChange={(e) => setMLotNumber(e.target.value)} placeholder="BATCH-01" className="w-full rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-sm text-white" />
          </div>
          <div>
            <label className="block text-xs text-slate-300 mb-1">Expiry Date *</label>
            <input required type="date" value={mExpiry} onChange={(e) => setMExpiry(e.target.value)} className="w-full rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-sm text-white" />
          </div>
          <div>
            <label className="block text-xs text-slate-300 mb-1">Boxes / Strips / Loose</label>
            <div className="grid grid-cols-3 gap-2">
              <input type="number" min={0} value={mBoxes} onChange={(e) => setMBoxes(Number(e.target.value))} title="Boxes" className="rounded-xl border border-white/10 bg-slate-950 px-2 py-2 text-sm text-white" />
              <input type="number" min={0} value={mPacks} onChange={(e) => setMPacks(Number(e.target.value))} title="Strips" className="rounded-xl border border-white/10 bg-slate-950 px-2 py-2 text-sm text-white" />
              <input type="number" min={0} value={mLoose} onChange={(e) => setMLoose(Number(e.target.value))} title="Loose" className="rounded-xl border border-white/10 bg-slate-950 px-2 py-2 text-sm text-white" />
            </div>
          </div>
          <div>
            <label className="block text-xs text-slate-300 mb-1">Invoiced Base Units (optional)</label>
            <input type="number" min={0} value={mInvoicedUnits} onChange={(e) => setMInvoicedUnits(e.target.value)} placeholder="Auto if exact" className="w-full rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-sm text-white" />
          </div>
          <div>
            <label className="block text-xs text-slate-300 mb-1">MRP / Cost (₹ per pack) &amp; Bin</label>
            <div className="grid grid-cols-3 gap-2">
              <input type="number" min={0} step="0.01" value={mMrpRupees} onChange={(e) => setMMrpRupees(Number(e.target.value))} className="rounded-xl border border-white/10 bg-slate-950 px-2 py-2 text-sm text-white" />
              <input type="number" min={0} step="0.01" value={mCostRupees} onChange={(e) => setMCostRupees(Number(e.target.value))} className="rounded-xl border border-white/10 bg-slate-950 px-2 py-2 text-sm text-white" />
              <input value={mShelfBin} onChange={(e) => setMShelfBin(e.target.value)} placeholder="Rack" className="rounded-xl border border-white/10 bg-slate-950 px-2 py-2 text-sm text-white" />
            </div>
          </div>
          <div className="sm:col-span-3 flex justify-end">
            <button type="submit" disabled={!warehouseId || submitting || !canAct("pharmacy.batch.receive") || !canAct("inventory.stock.receive")} className="rounded-xl bg-amber-400 px-5 py-2.5 text-xs font-bold text-slate-950">
              {submitting ? "Receiving..." : "Post Physical Batch Receipt"}
            </button>
          </div>
        </form>
      )}

      {tab === "csv" && (
        <div className="rounded-2xl border border-white/10 bg-slate-900/60 p-5 space-y-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-4">
            <select value={supplierId} onChange={(e) => setSupplierId(e.target.value)} className="rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-xs text-white">
              <option value="">Select Supplier *</option>
              {suppliers.map((s) => <option key={s._id} value={s._id}>{s.name}</option>)}
            </select>
            <input value={vendorInvoiceNumber} onChange={(e) => setVendorInvoiceNumber(e.target.value)} placeholder="Supplier Invoice # *" className="rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-xs text-white" />
            <input type="date" value={vendorInvoiceDate} onChange={(e) => setVendorInvoiceDate(e.target.value)} className="rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-xs text-white" />
            <select value={shortagePolicy} onChange={(e) => setShortagePolicy(e.target.value as typeof shortagePolicy)} className="rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-xs text-white">
              <option value="CLAIMABLE_SHORTAGE">Claimable Shortage (Supplier Credit)</option>
              <option value="ABSORBED_BY_BUSINESS">Absorb Shortage in Unit Cost</option>
            </select>
          </div>

          <textarea
            rows={5}
            value={csvText}
            onChange={(e) => setCsvText(e.target.value)}
            className="w-full rounded-xl border border-white/10 bg-slate-950 p-3 font-mono text-xs text-slate-200"
          />

          <div className="flex gap-2">
            <button type="button" onClick={handleCsvPreview} disabled={!warehouseId || submitting || !canAct("pharmacy.batch.receive") || !canAct("inventory.stock.receive")} className="rounded-xl border border-amber-400/40 bg-amber-400/10 px-4 py-2 text-xs font-bold text-amber-300">
              Preview &amp; Auto-Map CSV
            </button>
            {previewRows.length > 0 && (
              <button type="button" onClick={handleCsvCommit} disabled={!warehouseId || submitting || !supplierId || !vendorInvoiceNumber} className="rounded-xl bg-emerald-500 px-4 py-2 text-xs font-bold text-slate-950 disabled:opacity-40">
                Confirm &amp; Post Vendor Bill + Batches
              </button>
            )}
          </div>

          {previewRows.length > 0 && (
            <div className="overflow-x-auto border border-white/10 rounded-xl">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-white/10 text-slate-400">
                  <tr>
                    <th className="p-2.5">Row / Item</th>
                    <th className="p-2.5">Matched Product</th>
                    <th className="p-2.5">Batch &amp; Exp</th>
                    <th className="p-2.5">Paid + Free → Phys</th>
                    <th className="p-2.5">Ex-GST Cost / Pack</th>
                    <th className="p-2.5">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/5 text-slate-200">
                  {previewRows.map((row, i) => (
                    <tr key={row.rowNumber}>
                      <td className="p-2.5">{row.externalSku || row.externalName}</td>
                      <td className="p-2.5">
                        <select
                          value={row.productId || ""}
                          onChange={(e) => {
                            const next = [...previewRows];
                            next[i] = { ...row, productId: e.target.value || null };
                            setPreviewRows(next);
                          }}
                          className="rounded border border-white/10 bg-slate-950 px-2 py-1 text-xs text-white"
                        >
                          <option value="">Map to Catalogue...</option>
                          {items.map((it) => <option key={it._id} value={it._id}>{it.name}</option>)}
                        </select>
                      </td>
                      <td className="p-2.5">{row.batchNumber} • {row.expiryDate?.slice(0, 10) || "Invalid"}</td>
                      <td className="p-2.5">
                        {row.costBreakdown.paidPacks} + {row.costBreakdown.freeBonusPacks} free → {row.costBreakdown.physicalPacksReceived} packs
                      </td>
                      <td className="p-2.5">₹{(row.costBreakdown.packCostPaise / 100).toFixed(2)}</td>
                      <td className="p-2.5 font-semibold text-amber-300">{row.status}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {tab === "opening" && (
        <form onSubmit={handleOpeningStock} className="rounded-2xl border border-white/10 bg-slate-900/60 p-5 grid grid-cols-1 gap-4 sm:grid-cols-3">
          <div>
            <label className="block text-xs text-slate-300 mb-1">Medicine *</label>
            <select required value={openProductId} onChange={(e) => setOpenProductId(e.target.value)} className="w-full rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-sm text-white">
              <option value="">Select medicine...</option>
              {items.map((it) => <option key={it._id} value={it._id}>{it.name}</option>)}
            </select>
          </div>
          <div>
            <label className="block text-xs text-slate-300 mb-1">Batch Number *</label>
            <input required value={openLotNumber} onChange={(e) => setOpenLotNumber(e.target.value)} placeholder="OPEN-01" className="w-full rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-sm text-white" />
          </div>
          <div>
            <label className="block text-xs text-slate-300 mb-1">Expiry Date *</label>
            <input required type="date" value={openExpiry} onChange={(e) => setOpenExpiry(e.target.value)} className="w-full rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-sm text-white" />
          </div>
          <div>
            <label className="block text-xs text-slate-300 mb-1">Physical Sealed Boxes / Strips / Loose</label>
            <div className="grid grid-cols-3 gap-2">
              <input type="number" min={0} value={openBoxes} onChange={(e) => setOpenBoxes(Number(e.target.value))} className="rounded-xl border border-white/10 bg-slate-950 px-2 py-2 text-sm text-white" />
              <input type="number" min={0} value={openPacks} onChange={(e) => setOpenPacks(Number(e.target.value))} className="rounded-xl border border-white/10 bg-slate-950 px-2 py-2 text-sm text-white" />
              <input type="number" min={0} value={openLoose} onChange={(e) => setOpenLoose(Number(e.target.value))} className="rounded-xl border border-white/10 bg-slate-950 px-2 py-2 text-sm text-white" />
            </div>
          </div>
          <div>
            <label className="block text-xs text-slate-300 mb-1">MRP / Cost (₹ per pack)</label>
            <div className="grid grid-cols-2 gap-2">
              <input type="number" min={0} step="0.01" value={openMrpRupees} onChange={(e) => setOpenMrpRupees(Number(e.target.value))} className="rounded-xl border border-white/10 bg-slate-950 px-2 py-2 text-sm text-white" />
              <input type="number" min={0} step="0.01" value={openCostRupees} onChange={(e) => setOpenCostRupees(Number(e.target.value))} className="rounded-xl border border-white/10 bg-slate-950 px-2 py-2 text-sm text-white" />
            </div>
          </div>
          <div>
            <label className="block text-xs text-slate-300 mb-1">Shelf Bin</label>
            <input value={openShelfBin} onChange={(e) => setOpenShelfBin(e.target.value)} className="w-full rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-sm text-white" />
          </div>
          <div className="sm:col-span-3 flex justify-end">
            <button type="submit" disabled={!warehouseId || submitting || !canAct("pharmacy.batch.receive") || !canAct("inventory.stock.receive")} className="rounded-xl bg-emerald-500 px-5 py-2.5 text-xs font-bold text-slate-950">
              {submitting ? "Migrating..." : "Migrate Opening Stock Balance"}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
