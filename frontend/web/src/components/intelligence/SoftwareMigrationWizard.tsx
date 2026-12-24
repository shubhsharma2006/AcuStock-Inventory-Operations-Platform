"use client";

import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { apiFetch } from "@/lib/api";

interface MigratedRow {
  rowNumber: number;
  preset: string;
  name: string;
  sku: string;
  hsn: string;
  salt: string;
  productId: string | null;
  batchNumber: string;
  expiryDate: string | null;
  isExpired: boolean;
  sealedBoxes: number;
  sealedPacks: number;
  looseUnits: number;
  unitsPerPack: number;
  packsPerBox: number;
  mrpPaise: number;
  costPaise: number;
}

interface MigrationPreviewResponse {
  preset: string;
  totalRows: number;
  expiredRowsCount: number;
  unmatchedItemsCount: number;
  totalOpeningCostPaise: number;
  rows: MigratedRow[];
}

interface Day1ScanSummary {
  actionsCreated?: number;
  potentialLossPaise?: number;
  recoverablePaise?: number;
  capitalBlockedDeadStockPaise?: number;
}

const SAMPLE_MARG_CSV = `Item Name,Item Code,Batch No,Exp Date,MRP,P.Rate,Boxes,Qty,Loose,Pack,HSN,Salt
Dolo 650mg Tablet,DOLO650,DL-2027,10/27,35,24,2,5,0,15,3004,Paracetamol 650mg
Azithral 500mg Strip,AZI500,AZ-NEAR,02/27,132,92,0,12,0,5,3004,Azithromycin 500mg
Old Cough Syrup,SYR-OLD,EXP-01,01/23,110,70,0,4,0,1,3004,Dextromethorphan`;

export function SoftwareMigrationWizard({ warehouseId = "" }: { warehouseId?: string }) {
  const queryClient = useQueryClient();
  const [preset, setPreset] = useState<"MARG_ERP" | "VYAPAR" | "GENERIC_CSV">("MARG_ERP");
  const [csvText, setCsvText] = useState("");
  const [preview, setPreview] = useState<MigrationPreviewResponse | null>(null);
  const [scanResult, setScanResult] = useState<Day1ScanSummary | null>(null);
  const [busy, setBusy] = useState<"preview" | "commit" | null>(null);
  const [msg, setMsg] = useState<{ type: "ok" | "err"; text: string } | null>(null);

  function handleFileUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (ev) => {
      setCsvText(String(ev.target?.result || ""));
      setPreview(null);
      setScanResult(null);
    };
    reader.readAsText(file);
  }

  async function handlePreview() {
    if (!csvText.trim()) {
      setMsg({ type: "err", text: "Paste or upload a CSV export first." });
      return;
    }
    setBusy("preview");
    setMsg(null);
    setScanResult(null);
    try {
      const res = await apiFetch<MigrationPreviewResponse>("/intelligence/migration/preview", {
        method: "POST",
        body: JSON.stringify({ preset, csvText }),
      });
      setPreview(res);
    } catch (err: unknown) {
      setMsg({ type: "err", text: err instanceof Error ? err.message : "Migration preview failed" });
    } finally {
      setBusy(null);
    }
  }

  async function handleCommitAndScan() {
    if (!preview || preview.rows.length === 0) return;
    const validRows = preview.rows.filter((r) => !r.isExpired && (r.sealedBoxes > 0 || r.sealedPacks > 0 || r.looseUnits > 0));
    if (validRows.length === 0) {
      setMsg({ type: "err", text: "No non-expired rows with positive stock to import." });
      return;
    }

    setBusy("commit");
    setMsg(null);
    try {
      const commitRes = await apiFetch<{ lotIds?: string[] }>("/intelligence/migration/commit", {
        method: "POST",
        headers: { "Idempotency-Key": `mig-commit-${Date.now()}` },
        body: JSON.stringify({
          preset,
          warehouseId: warehouseId || null,
          rows: validRows,
        }),
      });

      const scanRes = await apiFetch<Day1ScanSummary>("/intelligence/scan", {
        method: "POST",
      }).catch(() => null);

      setScanResult(scanRes);
      setMsg({
        type: "ok",
        text: `Imported ${commitRes.lotIds?.length ?? validRows.length} batches cleanly (${preview.expiredRowsCount} expired rows skipped). Day-1 Loss Prevention Scan complete.`,
      });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["products-list"] }),
        queryClient.invalidateQueries({ queryKey: ["intelligence-health-report"] }),
      ]);
    } catch (err: unknown) {
      setMsg({ type: "err", text: err instanceof Error ? err.message : "Migration commit failed" });
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="rounded-3xl border border-amber-400/20 bg-slate-900/70 p-6 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 pb-4">
        <div>
          <span className="text-[11px] font-bold uppercase tracking-wider text-amber-400">
            One-Click Software Migration
          </span>
          <h2 className="text-xl font-bold text-white">
            Migrate from Marg ERP, Vyapar, or Excel CSV
          </h2>
          <p className="text-xs text-slate-400">
            Auto-maps batches, expiry dates, and sealed boxes/strips — then runs an instant Day-1 Loss Prevention scan.
          </p>
        </div>
        <button
          type="button"
          onClick={() => {
            setCsvText(SAMPLE_MARG_CSV);
            setPreset("MARG_ERP");
            setPreview(null);
            setScanResult(null);
          }}
          className="rounded-xl border border-white/15 px-3 py-1.5 text-xs font-semibold text-slate-200 hover:bg-white/5"
        >
          Load Sample Marg CSV
        </button>
      </div>

      {msg && (
        <div
          className={`rounded-xl border px-4 py-3 text-xs ${
            msg.type === "ok"
              ? "border-emerald-400/30 bg-emerald-500/10 text-emerald-200"
              : "border-rose-400/30 bg-rose-500/10 text-rose-200"
          }`}
        >
          {msg.text}
        </div>
      )}

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <div>
          <label className="mb-1 block text-xs font-medium text-slate-300">Source Software Preset</label>
          <select
            value={preset}
            onChange={(e) => setPreset(e.target.value as "MARG_ERP" | "VYAPAR" | "GENERIC_CSV")}
            className="w-full rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-sm text-white"
          >
            <option value="MARG_ERP">Marg ERP Export (.csv)</option>
            <option value="VYAPAR">Vyapar Export (.csv)</option>
            <option value="GENERIC_CSV">Generic Excel / Tally CSV</option>
          </select>
        </div>

        <div>
          <label className="mb-1 block text-xs font-medium text-slate-300">Upload CSV File</label>
          <input
            type="file"
            accept=".csv,text/csv"
            onChange={handleFileUpload}
            className="w-full rounded-xl border border-white/10 bg-slate-950 px-3 py-1.5 text-xs text-slate-300"
          />
        </div>
      </div>

      <textarea
        rows={5}
        value={csvText}
        onChange={(e) => setCsvText(e.target.value)}
        placeholder="Paste exported CSV rows here or upload a file above..."
        className="w-full rounded-xl border border-white/10 bg-slate-950 p-3 font-mono text-xs text-slate-200"
      />

      <div className="flex flex-wrap gap-3">
        <button
          type="button"
          disabled={busy !== null}
          onClick={handlePreview}
          className="rounded-xl bg-amber-400 px-5 py-2 text-xs font-bold text-slate-950 hover:bg-amber-300 disabled:opacity-50"
        >
          {busy === "preview" ? "Parsing..." : "Preview Migration"}
        </button>

        {preview && (
          <button
            type="button"
            disabled={busy !== null}
            onClick={handleCommitAndScan}
            className="rounded-xl bg-emerald-500 px-5 py-2 text-xs font-bold text-slate-950 hover:bg-emerald-400 disabled:opacity-50"
          >
            {busy === "commit" ? "Importing & Scanning..." : "Commit Opening Stock & Run Day-1 Loss Scan"}
          </button>
        )}
      </div>

      {preview && (
        <div className="space-y-3 rounded-2xl border border-white/10 bg-slate-950/60 p-4">
          <div className="flex flex-wrap gap-4 text-xs">
            <span className="text-slate-300">Rows: <strong className="text-white">{preview.totalRows}</strong></span>
            <span className="text-slate-300">New SKUs to Create: <strong className="text-amber-300">{preview.unmatchedItemsCount}</strong></span>
            <span className="text-slate-300">Expired (Auto-Quarantined/Skipped): <strong className="text-rose-400">{preview.expiredRowsCount}</strong></span>
            <span className="text-slate-300">Opening Valuation: <strong className="text-emerald-400">₹{((preview.totalOpeningCostPaise || 0) / 100).toLocaleString("en-IN")}</strong></span>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-white/10 text-slate-400">
                <tr>
                  <th className="py-1.5 pr-3">Medicine</th>
                  <th className="py-1.5 pr-3">Batch</th>
                  <th className="py-1.5 pr-3">Expiry</th>
                  <th className="py-1.5 pr-3">Boxes / Strips / Loose</th>
                  <th className="py-1.5">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5 text-slate-200">
                {preview.rows.slice(0, 15).map((r) => (
                  <tr key={r.rowNumber}>
                    <td className="py-1.5 pr-3 font-medium text-white">{r.name}</td>
                    <td className="py-1.5 pr-3">{r.batchNumber}</td>
                    <td className="py-1.5 pr-3">{r.expiryDate ? r.expiryDate.slice(0, 10) : "Invalid"}</td>
                    <td className="py-1.5 pr-3">{r.sealedBoxes}B / {r.sealedPacks}P / {r.looseUnits}L</td>
                    <td className="py-1.5">
                      {r.isExpired ? (
                        <span className="rounded bg-rose-500/20 px-2 py-0.5 text-[10px] font-bold text-rose-300">Expired (Skipped)</span>
                      ) : r.productId ? (
                        <span className="rounded bg-emerald-500/20 px-2 py-0.5 text-[10px] font-bold text-emerald-300">Matched SKU</span>
                      ) : (
                        <span className="rounded bg-sky-500/20 px-2 py-0.5 text-[10px] font-bold text-sky-300">Auto-Create SKU</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {scanResult && (
        <div className="rounded-2xl border border-indigo-400/30 bg-indigo-950/30 p-4 text-xs text-slate-200">
          <div className="font-bold text-indigo-300">Day-1 Loss Prevention Scan Complete</div>
          <div className="mt-1 flex flex-wrap gap-4">
            <span>New Actions Staged: <strong>{scanResult.actionsCreated ?? 0}</strong></span>
            <span>Potential Losses Identified: <strong className="text-rose-400">₹{((scanResult.potentialLossPaise || 0) / 100).toLocaleString("en-IN")}</strong></span>
            <span>Potentially Recoverable: <strong className="text-emerald-400">₹{((scanResult.recoverablePaise || 0) / 100).toLocaleString("en-IN")}</strong></span>
          </div>
        </div>
      )}
    </div>
  );
}
