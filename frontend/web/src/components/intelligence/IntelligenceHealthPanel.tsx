"use client";

import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { apiFetch } from "@/lib/api";

interface LossAction {
  _id: string;
  actionType: string;
  severity: "CRITICAL" | "HIGH" | "MEDIUM";
  title: string;
  summary: string;
  atRiskPaise: number;
  recoverablePaise: number;
}

interface HealthReportResponse {
  potentialLossPaise: number;
  recoverablePaise: number;
  capitalBlockedDeadStockPaise: number;
  stagedSavingsThisMonthPaise?: number;
  verifiedSavingsThisMonthPaise?: number;
  realizedSavingsThisMonthPaise: number;
  actionsRequiringReview: number;
  openActions: LossAction[];
}

function formatINR(paise: number) {
  return `₹${((paise || 0) / 100).toLocaleString("en-IN", { maximumFractionDigits: 0 })}`;
}

export function IntelligenceHealthPanel() {
  const queryClient = useQueryClient();
  const [scanning, setScanning] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ type: "ok" | "err"; msg: string } | null>(null);

  const { data, isLoading } = useQuery<HealthReportResponse>({
    queryKey: ["intelligence-health-report"],
    queryFn: () => apiFetch<HealthReportResponse>("/intelligence/health-report"),
  });

  async function runScan() {
    setScanning(true);
    setNotice(null);
    try {
      const res = await apiFetch<{ actionsCreated?: number; actionsRequiringReview?: number }>(
        "/intelligence/scan",
        { method: "POST" }
      );
      setNotice({
        type: "ok",
        msg: `Loss Prevention scan complete: ${res.actionsCreated ?? 0} new action(s) staged (${res.actionsRequiringReview ?? 0} open).`,
      });
      await queryClient.invalidateQueries({ queryKey: ["intelligence-health-report"] });
    } catch (err: unknown) {
      setNotice({ type: "err", msg: err instanceof Error ? err.message : "Scan failed" });
    } finally {
      setScanning(false);
    }
  }

  async function approveAction(action: LossAction) {
    setBusyId(action._id);
    setNotice(null);
    try {
      await apiFetch(`/intelligence/actions/${action._id}/approve`, {
        method: "POST",
        headers: { "Idempotency-Key": `lp-approve-${action._id}-${Date.now()}` },
        body: JSON.stringify({}),
      });
      setNotice({
        type: "ok",
        msg: `Executed "${action.title}" — ${formatINR(action.recoverablePaise)} added to Realized Savings.`,
      });
      await queryClient.invalidateQueries({ queryKey: ["intelligence-health-report"] });
    } catch (err: unknown) {
      setNotice({ type: "err", msg: err instanceof Error ? err.message : "Approval failed" });
    } finally {
      setBusyId(null);
    }
  }

  async function dismissAction(actionId: string) {
    setBusyId(actionId);
    setNotice(null);
    try {
      await apiFetch(`/intelligence/actions/${actionId}/dismiss`, {
        method: "POST",
        body: JSON.stringify({ reason: "Dismissed from Morning Health Dashboard" }),
      });
      await queryClient.invalidateQueries({ queryKey: ["intelligence-health-report"] });
    } catch (err: unknown) {
      setNotice({ type: "err", msg: err instanceof Error ? err.message : "Dismiss failed" });
    } finally {
      setBusyId(null);
    }
  }

  const actions = data?.openActions || [];

  return (
    <section className="rounded-[1.75rem] border border-amber-400/20 bg-gradient-to-br from-slate-900/95 via-slate-900 to-indigo-950/30 p-6 shadow-xl">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-white/10 pb-4">
        <div>
          <span className="text-[11px] font-bold uppercase tracking-[0.16em] text-amber-400">
            AcuStock Intelligence • Daily Business Health Report
          </span>
          <h2 className="mt-1 text-xl font-bold text-white">
            Business Loss Prevention &amp; Profit Recovery
          </h2>
        </div>
        <button
          type="button"
          disabled={scanning}
          onClick={runScan}
          className="rounded-xl bg-amber-400 px-4 py-2 text-xs font-bold text-slate-950 hover:bg-amber-300 disabled:opacity-50"
        >
          {scanning ? "Scanning Stock & Ledgers..." : "Run Loss Prevention Scan"}
        </button>
      </div>

      {notice && (
        <div
          className={`mt-4 rounded-xl border px-4 py-2.5 text-xs ${
            notice.type === "ok"
              ? "border-emerald-400/30 bg-emerald-500/10 text-emerald-200"
              : "border-rose-400/30 bg-rose-500/10 text-rose-200"
          }`}
        >
          {notice.msg}
        </div>
      )}

      <div className="mt-5 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <div className="rounded-2xl border border-rose-500/20 bg-slate-950/60 p-4">
          <div className="text-[11px] text-slate-400">Potential Losses Identified</div>
          <div className="mt-1 text-2xl font-black text-rose-400">
            {isLoading ? "—" : formatINR(data?.potentialLossPaise || 0)}
          </div>
        </div>
        <div className="rounded-2xl border border-emerald-500/20 bg-slate-950/60 p-4">
          <div className="text-[11px] text-slate-400">Potentially Recoverable</div>
          <div className="mt-1 text-2xl font-black text-emerald-400">
            {isLoading ? "—" : formatINR(data?.recoverablePaise || 0)}
          </div>
        </div>
        <div className="rounded-2xl border border-amber-500/20 bg-slate-950/60 p-4">
          <div className="text-[11px] text-slate-400">Capital Blocked in Dead Stock</div>
          <div className="mt-1 text-2xl font-black text-amber-300">
            {isLoading ? "—" : formatINR(data?.capitalBlockedDeadStockPaise || 0)}
          </div>
        </div>
        <div className="rounded-2xl border border-indigo-400/25 bg-slate-950/60 p-4">
          <div className="text-[11px] text-slate-400">Verified Realized Savings (Mo)</div>
          <div className="mt-1 text-2xl font-black text-indigo-300">
            {isLoading ? "—" : formatINR(data?.verifiedSavingsThisMonthPaise ?? data?.realizedSavingsThisMonthPaise ?? 0)}
          </div>
          {(data?.stagedSavingsThisMonthPaise ?? 0) > 0 && (
            <div className="mt-1 text-[11px] text-slate-400">
              + {formatINR(data?.stagedSavingsThisMonthPaise || 0)} staged in-flight
            </div>
          )}
        </div>
      </div>

      {actions.length > 0 ? (
        <div className="mt-5 space-y-2.5">
          <div className="text-xs font-semibold text-slate-300">
            Recommended Actions Requiring Approval ({actions.length})
          </div>
          {actions.slice(0, 5).map((act) => (
            <div
              key={act._id}
              className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-white/10 bg-slate-950/70 p-3.5 text-xs"
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span
                    className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${
                      act.severity === "CRITICAL"
                        ? "bg-rose-500/20 text-rose-300"
                        : "bg-amber-500/20 text-amber-300"
                    }`}
                  >
                    {act.severity}
                  </span>
                  <span className="font-semibold text-white">{act.title}</span>
                  <span className="font-bold text-emerald-400">
                    +{formatINR(act.recoverablePaise)}
                  </span>
                </div>
                <p className="mt-1 text-slate-400">{act.summary}</p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={busyId === act._id}
                  onClick={() => approveAction(act)}
                  className="rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-bold text-slate-950 hover:bg-emerald-400 disabled:opacity-50"
                >
                  Approve &amp; Execute
                </button>
                <button
                  type="button"
                  disabled={busyId === act._id}
                  onClick={() => dismissAction(act._id)}
                  className="rounded-lg border border-white/15 px-2.5 py-1.5 text-xs text-slate-300 hover:bg-white/5"
                >
                  Dismiss
                </button>
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="mt-4 rounded-xl border border-dashed border-white/10 p-4 text-center text-xs text-slate-400">
          No open loss-prevention alerts. Click <strong>Run Loss Prevention Scan</strong> to analyze expiry, branch imbalances, supplier overcharges, and counter leakage.
        </div>
      )}
    </section>
  );
}
