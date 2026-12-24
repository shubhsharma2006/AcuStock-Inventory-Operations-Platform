"use client";

import { useMyModules } from "@/hooks/use-module-permission";
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { apiFetch } from "@/lib/api";

interface PackBreakdown {
  sealedBoxes: number;
  sealedPacks: number;
  looseUnits: number;
}

interface SummaryLot {
  _id: string;
  lotNumber: string;
  expiryDate: string;
  status: string;
  shelfBin?: string;
  warehouseId?: { name: string };
  recallRef?: string;
  effectiveSellableUnits: number;
  remainingQty: number;
  reservedQty: number;
  quarantinedQty: number;
  expiredQty: number;
  physicalOnHandQty: number;
  sellablePackState: PackBreakdown;
  productId?: { _id: string; name: string; sku?: string; uom?: string };
}

interface BatchSummaryResponse {
  buckets: {
    sellableUnits: number;
    reservedUnits: number;
    quarantinedUnits: number;
    expiredUnits: number;
    inTransitUnits: number;
    physicalOnHandUnits: number;
  };
  lots: SummaryLot[];
}

export function PharmacyBatchBucketsPanel() {
  const { canAct } = useMyModules();
  const queryClient = useQueryClient();
  const [recallId, setRecallId] = useState("");
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const { data, isLoading } = useQuery<BatchSummaryResponse>({
    queryKey: ["pharmacy-batches-summary"],
    queryFn: () => apiFetch("/pharmacy/batches/summary"),
  });

  const buckets = data?.buckets || {
    sellableUnits: 0,
    reservedUnits: 0,
    quarantinedUnits: 0,
    expiredUnits: 0,
    inTransitUnits: 0,
    physicalOnHandUnits: 0,
  };
  const lots = data?.lots || [];

  const selected = lots.find(lot => lot._id === recallId);

  async function runLotAction(path: string, body: Record<string, unknown>, label: string) {
    if (saving) return;
    setSaving(true);
    setError(null);
    setFeedback(null);
    try {
      await apiFetch(path, { method: "POST", body: JSON.stringify(body) });
      setFeedback(`${label} completed.`);
      setRecallId("");
      await Promise.all(["pharmacy-batches-summary","pharmacy-batches-rtv","pharmacy-expiry-risk"].map(
        key => queryClient.invalidateQueries({ queryKey: [key] })
      ));
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : `${label} failed`);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-white">Batch Stock &amp; Expiry (5-Bucket View)</h1>
          <p className="text-sm text-slate-400">
            Sellable (boxes/strips/loose), Reserved, Quarantined, Expired, and In-Transit transfers across batches.
          </p>
        </div>
        <button
          type="button"
          disabled={saving || !canAct("pharmacy.batch.manage")} onClick={() => runLotAction("/pharmacy/batches/sweep-expired", {}, "Expired batch sweep")}
          className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-2 text-xs font-bold text-rose-200 hover:bg-rose-500/20"
        >
          Sweep Expired Batches
        </button>
      </div>

      {selected && (
        <form key={selected._id} className="space-y-3 rounded-xl border border-rose-400/40 p-4 text-sm"
          onSubmit={event => {
            event.preventDefault();
            const fields = new FormData(event.currentTarget);
            const reason = String(fields.get("reason")).trim();
            if (!reason) return setError("Enter a recall reason.");
            void runLotAction(`/pharmacy/batches/${selected._id}/recall`, {
              reason, recallRef: String(fields.get("reference")).trim(),
            }, "Batch recall");
          }}>
          <h3 className="font-semibold">Recall {selected.productId?.name} · {selected.lotNumber} · {selected.warehouseId?.name}</h3>
          <p>{selected.remainingQty} units will move to quarantine. Dispatch will be blocked for {selected.reservedQty} reserved units.</p>
          <div className="flex flex-wrap gap-3">
            <input aria-label="Recall reference" name="reference" maxLength={100} placeholder="Recall reference (optional)" className="rounded bg-slate-950 p-2" />
            <input aria-label="Recall reason" name="reason" required maxLength={300} placeholder="Reason for recall" className="flex-1 rounded bg-slate-950 p-2" />
            <button type="button" disabled={saving} onClick={() => setRecallId("")}>Cancel</button>
            <button type="submit" disabled={saving || !canAct("pharmacy.batch.recall")} className="rounded bg-rose-700 px-3 py-2 text-white">Confirm recall</button>
          </div>
        </form>
      )}
      {feedback && <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs text-emerald-200">{feedback}</div>}
      {error && <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-200">{error}</div>}

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
        {[
          { label: "Sellable", value: buckets.sellableUnits, tone: "text-emerald-400 border-emerald-500/30" },
          { label: "Reserved", value: buckets.reservedUnits, tone: "text-sky-400 border-sky-500/30" },
          { label: "Quarantined", value: buckets.quarantinedUnits, tone: "text-amber-300 border-amber-500/30" },
          { label: "Expired", value: buckets.expiredUnits, tone: "text-rose-400 border-rose-500/30" },
          { label: "In-Transit", value: buckets.inTransitUnits, tone: "text-purple-300 border-purple-500/30" },
        ].map((card) => (
          <div key={card.label} className={`rounded-2xl border bg-slate-900/60 p-4 ${card.tone}`}>
            <div className="text-[11px] uppercase tracking-wider text-slate-400">{card.label}</div>
            <div className="mt-1 text-2xl font-black">{card.value}</div>
          </div>
        ))}
      </div>

      <div className="rounded-2xl border border-white/10 bg-slate-900/60 overflow-x-auto">
        <table className="w-full text-left text-xs">
          <thead className="border-b border-white/10 text-slate-400 uppercase">
            <tr>
              <th className="p-3">Batch &amp; Product</th>
              <th className="p-3">Expiry / Status</th>
              <th className="p-3">Sellable Packaging</th>
              <th className="p-3">Res / Quar / Exp</th>
              <th className="p-3">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-white/5 text-slate-200">
            {isLoading ? (
              <tr><td colSpan={5} className="p-6 text-center text-slate-400">Loading batches...</td></tr>
            ) : lots.length === 0 ? (
              <tr><td colSpan={5} className="p-6 text-center text-slate-400">No batch stock recorded yet.</td></tr>
            ) : lots.map((lot) => (
              <tr key={lot._id} className="hover:bg-white/[0.02]">
                <td className="p-3">
                  <div className="font-semibold text-white">{lot.productId?.name || "Medicine"}</div>
                  <div className="text-[11px] text-amber-300 font-mono">
                    {lot.lotNumber} {lot.shelfBin ? `• ${lot.shelfBin}` : ""}
                  </div>
                </td>
                <td className="p-3">
                  <div>{new Date(lot.expiryDate).toLocaleDateString()}</div>
                  <div className="text-[11px] text-slate-400">{lot.status} {lot.recallRef}</div>
                </td>
                <td className="p-3">
                  <span className="font-bold text-emerald-400">{lot.effectiveSellableUnits}</span> base
                  <div className="text-[11px] text-slate-400">
                    {lot.sellablePackState?.sealedBoxes || 0} box · {lot.sellablePackState?.sealedPacks || 0} strip · {lot.sellablePackState?.looseUnits || 0} loose
                  </div>
                </td>
                <td className="p-3 text-[11px]">
                  <span className="text-sky-300">{lot.reservedQty || 0}</span> /{" "}
                  <span className="text-amber-300">{lot.quarantinedQty || 0}</span> /{" "}
                  <span className="text-rose-300">{lot.expiredQty || 0}</span>
                </td>
                <td className="p-3 flex flex-wrap gap-1.5">
                  {lot.sellablePackState?.sealedPacks > 0 && (
                    <button
                      type="button"
                      disabled={saving || !canAct("pharmacy.batch.manage")} onClick={() => runLotAction(`/pharmacy/batches/${lot._id}/open-packs`, { openPacks: 1 }, "Open 1 strip")}
                      className="rounded border border-white/10 px-2 py-1 text-[11px] text-slate-200 hover:bg-white/5"
                    >
                      Open 1 Strip
                    </button>
                  )}
                  {lot.remainingQty > 0 && (
                    <button
                      type="button"
                      disabled={saving || !canAct("pharmacy.batch.manage")} onClick={() => runLotAction(`/pharmacy/batches/${lot._id}/quarantine`, { qty: 1, reason: "Damaged / QC hold" }, "Partial quarantine")}
                      className="rounded border border-amber-400/30 px-2 py-1 text-[11px] text-amber-300 hover:bg-amber-400/10"
                    >
                      Quarantine 1
                    </button>
                  )}
                  {lot.quarantinedQty > 0 && lot.status !== "RECALLED" && (
                    <button
                      type="button"
                      disabled={saving || !canAct("pharmacy.batch.manage")} onClick={() => runLotAction(`/pharmacy/batches/${lot._id}/release`, { qty: lot.quarantinedQty }, "QC Release")}
                      className="rounded border border-emerald-400/30 px-2 py-1 text-[11px] text-emerald-300 hover:bg-emerald-400/10"
                    >
                      Release All
                    </button>
                  )}
                  {lot.status !== "RECALLED" && (
                    <button
                      type="button"
                      disabled={saving || !canAct("pharmacy.batch.recall")} onClick={() => { setRecallId(lot._id); setError(null); setFeedback(null); }}
                      className="rounded border border-rose-400/30 px-2 py-1 text-[11px] text-rose-300 hover:bg-rose-400/10"
                    >
                      Recall
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
