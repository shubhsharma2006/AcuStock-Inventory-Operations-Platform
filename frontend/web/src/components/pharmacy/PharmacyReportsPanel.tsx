"use client";

import { useMyModules } from "@/hooks/use-module-permission";
import { useState } from "react";
import { useCounterLocation } from "@/components/pharmacy/use-counter-location";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { apiFetch } from "@/lib/api";

const formatINR = (paise: number) => `₹${((paise || 0) / 100).toFixed(2)}`;

interface MarginReport {
  reportTitle: string;
  netSalesInclGstPaise: number;
  netGstCollectedPaise: number;
  netTaxableSalesPaise: number;
  netCogsPaise: number;
  grossProfitPaise: number;
  grossMarginPercent: number;
  wasteAndExpiryLossPaise: number;
  netMarginAfterWastePaise: number;
  invoiceCount: number;
  creditNoteCount: number;
}

interface ExpiryRiskBucket {
  count: number;
  units: number;
  costAtRiskPaise: number;
  mrpAtRiskPaise: number;
}

interface ShiftSummaryItem {
  review?: { invoiceCount: number; recorded: number | null; issues: string[] };
  mine: boolean;
  shift: {
    _id: string;
    shiftNumber: string;
    counterCode: string;
    status: string;
    openingFloatPaise: number;
    variancePaise: number;
    varianceApprovalStatus: string;
  };
  liveCalc: {
    byMethodPaise: Record<string, number>;
    cashRefundsPaise: number;
    expectedCashPaise: number;
  };
}

export function PharmacyReportsPanel() {
  const { canAct } = useMyModules();
  const queryClient = useQueryClient();
  const location = useCounterLocation();
  const [counterCode, setCounterCode] = useState("");
  const [openingFloatRupees, setOpeningFloatRupees] = useState("");
  const [countedCashRupees, setCountedCashRupees] = useState<Record<string, string>>({});
  const [feedback, setFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const { data: marginData } = useQuery<{ report: MarginReport }>({
    queryKey: ["pharmacy-margin-report"],
    queryFn: () => apiFetch("/pharmacy/reports/margins"),
  });
  const { data: expiryData } = useQuery<{ buckets: Record<string, ExpiryRiskBucket> }>({
    queryKey: ["pharmacy-expiry-risk"],
    queryFn: () => apiFetch("/pharmacy/reports/expiry-risk"),
  });
  const { data: reconData } = useQuery<{
    dayCollectionsPaise: Record<string, number>;
    shifts: ShiftSummaryItem[];
    supplierPayablesDue: null | { count: number; totalAmountDueRupees: number; totalShortageClaimsPaise: number };
  }>({
    queryKey: ["pharmacy-reconciliation"],
    queryFn: () => apiFetch("/pharmacy/reports/reconciliation"),
  });

  const m = marginData?.report;
  const exp = expiryData?.buckets || {};
  const shifts = reconData?.shifts || [];

  async function handleOpenShift() {
    setError(null);
    setFeedback(null);
    try {
      await apiFetch("/pharmacy/shifts/open", {
        method: "POST",
        body: JSON.stringify({
          warehouseId: location.warehouseId || undefined,
          counterCode,
          openingFloatPaise: Math.round(Number(openingFloatRupees) * 100),
        }),
      });
      setFeedback(`Shift opened for ${counterCode}.`);
      await queryClient.invalidateQueries({ queryKey: ["pharmacy-reconciliation"] });
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Failed to open shift");
    }
  }

  async function handleCloseShift(shiftId: string) {
    setError(null);
    setFeedback(null);
    try {
      const counted = Number(countedCashRupees[shiftId]);
      await apiFetch(`/pharmacy/shifts/${shiftId}/close`, {
        method: "POST",
        body: JSON.stringify({ countedCashPaise: Math.round(counted * 100) }),
      });
      setFeedback("Shift closed & drawer reconciled.");
      await queryClient.invalidateQueries({ queryKey: ["pharmacy-reconciliation"] });
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Failed to close shift");
    }
  }

  async function handleApproveVariance(shiftId: string) {
    setError(null);
    try {
      await apiFetch(`/pharmacy/shifts/${shiftId}/approve-variance`, {
        method: "POST",
        body: JSON.stringify({ notes: "Verified at end-of-day audit" }),
      });
      setFeedback("Shift variance approved.");
      await queryClient.invalidateQueries({ queryKey: ["pharmacy-reconciliation"] });
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Approval failed");
    }
  }

  return (
    <div className="space-y-6">
      {feedback && <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs text-emerald-200">{feedback}</div>}
      {error && <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-200">{error}</div>}

      {/* Section 1: Pharmacy Gross Margin & Tax Report */}
      <div className="rounded-2xl border border-white/10 bg-slate-900/60 p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-lg font-bold text-white">Pharmacy Gross Margin &amp; Tax Report</h2>
            <p className="text-xs text-slate-400">
              GST-excluded taxable sales minus return-adjusted COGS. Scrapped returns &amp; expired write-offs tracked separately (zero COGS double-counting).
            </p>
          </div>
          <span className="rounded-full border border-emerald-400/30 bg-emerald-400/10 px-3 py-1 text-xs font-bold text-emerald-300">
            Margin {m?.grossMarginPercent ?? 0}%
          </span>
        </div>

        <div className="grid grid-cols-2 gap-3 sm:grid-cols-6 text-xs">
          <div className="rounded-xl border border-white/5 bg-slate-950/60 p-3">
            <div className="text-slate-400">Sales (Incl. GST)</div>
            <div className="mt-1 text-base font-bold text-white">{formatINR(m?.netSalesInclGstPaise || 0)}</div>
          </div>
          <div className="rounded-xl border border-white/5 bg-slate-950/60 p-3">
            <div className="text-slate-400">Net GST Collected</div>
            <div className="mt-1 text-base font-bold text-sky-300">{formatINR(m?.netGstCollectedPaise || 0)}</div>
          </div>
          <div className="rounded-xl border border-white/5 bg-slate-950/60 p-3">
            <div className="text-slate-400">Net Taxable Sales</div>
            <div className="mt-1 text-base font-bold text-amber-300">{formatINR(m?.netTaxableSalesPaise || 0)}</div>
          </div>
          <div className="rounded-xl border border-white/5 bg-slate-950/60 p-3">
            <div className="text-slate-400">Return-Adj. COGS</div>
            <div className="mt-1 text-base font-bold text-slate-200">{formatINR(m?.netCogsPaise || 0)}</div>
          </div>
          <div className="rounded-xl border border-white/5 bg-slate-950/60 p-3">
            <div className="text-slate-400">Gross Profit</div>
            <div className="mt-1 text-base font-bold text-emerald-400">{formatINR(m?.grossProfitPaise || 0)}</div>
          </div>
          <div className="rounded-xl border border-rose-500/20 bg-rose-950/20 p-3">
            <div className="text-slate-400">Waste &amp; Expiry Loss</div>
            <div className="mt-1 text-base font-bold text-rose-300">{formatINR(m?.wasteAndExpiryLossPaise || 0)}</div>
          </div>
        </div>
      </div>

      {/* Section 2: Expiry Risk Valuation */}
      <div className="rounded-2xl border border-white/10 bg-slate-900/60 p-5 space-y-3">
        <h2 className="text-sm font-bold text-amber-300 uppercase tracking-wider">Expiry Risk &amp; RTV Exposure</h2>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 text-xs">
          {["EXPIRED", "CRITICAL", "WARNING", "NOTICE"].map((tier) => {
            const b = exp[tier] || { count: 0, units: 0, costAtRiskPaise: 0, mrpAtRiskPaise: 0 };
            return (
              <div key={tier} className="rounded-xl border border-white/5 bg-slate-950/60 p-3">
                <div className="font-bold text-white">{tier}</div>
                <div className="text-slate-400">{b.count} batches · {b.units} units</div>
                <div className="mt-1 text-amber-300 font-semibold">Cost: {formatINR(b.costAtRiskPaise)}</div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Section 3: Multi-Counter Cash Shift & Supplier Payables Reconciliation */}
      <div className="rounded-2xl border border-white/10 bg-slate-900/60 p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-bold text-amber-300 uppercase tracking-wider">Cash Shifts &amp; Daily Till Reconciliation</h2>
            <p className="text-xs text-slate-400">
              {reconData?.supplierPayablesDue && <>Supplier Payables Due: ₹{(reconData?.supplierPayablesDue?.totalAmountDueRupees || 0).toFixed(2)} • Shortage Claims: {formatINR(reconData?.supplierPayablesDue?.totalShortageClaimsPaise || 0)}</>}
            </p>
          </div>
          <div className="flex items-center gap-2">
            {location.field}
            <input placeholder="Counter name" aria-label="Counter name" value={counterCode} onChange={(e) => setCounterCode(e.target.value)} className="w-28 rounded-lg border border-white/10 bg-slate-950 px-2.5 py-1.5 text-xs text-white" />
            <input type="number" min={0} value={openingFloatRupees} onChange={(e) => setOpeningFloatRupees(e.target.value)} className="w-24 rounded-lg border border-white/10 bg-slate-950 px-2.5 py-1.5 text-xs text-white" title="Opening float (₹)" />
            <button type="button" disabled={!canAct("pos.shift.open") || !location.ready || !counterCode.trim() || !/^\d+(?:\.\d{1,2})?$/.test(openingFloatRupees)} onClick={handleOpenShift} className="rounded-lg bg-amber-400 px-3 py-1.5 text-xs font-bold text-slate-950">Open Shift</button>
          </div>
        </div>

        <div className="space-y-2.5">
          {shifts.length === 0 ? (
            <div className="text-xs text-slate-400">No shifts recorded today.</div>
          ) : shifts.map(({ shift, liveCalc, mine, review }) => (
            <div key={shift._id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-white/5 bg-slate-950/60 p-3.5 text-xs">
              <div>
                <div className="font-bold text-white">{shift.shiftNumber} ({shift.counterCode}) — <span className={shift.status === "OPEN" ? "text-emerald-400" : "text-slate-400"}>{shift.status}</span></div>
                <div className="text-slate-400">
                  {review && <span>{review.invoiceCount} bills · </span>}Expected Cash: {formatINR(liveCalc.expectedCashPaise)} • UPI: {formatINR(liveCalc.byMethodPaise.UPI || 0)} • Card: {formatINR(liveCalc.byMethodPaise.CARD || 0)} • Credit: {formatINR(liveCalc.byMethodPaise.CREDIT || 0)} • Cash Refunds: {formatINR(liveCalc.cashRefundsPaise)}
                </div>
                {review && review.issues.length > 0 && (
                  <div className="mt-1 text-amber-300" role="status">
                    {review.issues.includes("BILL_COUNT") && <>Shift recorded {review.recorded} bills. Found {review.invoiceCount} invoices. </>}
                    {review.issues.includes("EXPECTED_CASH") && <>Saved closing balance differs from current payments. </>}
                    {review.issues.includes("VARIANCE_RECORD") && <>Check the recorded cash variance. </>}
                    Refresh and verify before approval.
                  </div>
                )}
              </div>
              {shift.status === "OPEN" && mine && canAct("pos.shift.close") ? (
                <div className="flex items-center gap-2">
                  <input
                    type="number"
                    min={0}
                    step="0.01"
                    placeholder="Counted ₹" aria-label="Counted cash in rupees"
                    onChange={(e) => setCountedCashRupees((p) => ({ ...p, [shift._id]: e.target.value }))}
                    className="w-24 rounded-lg border border-white/10 bg-slate-900 px-2 py-1 text-white"
                  />
                  <button type="button" disabled={!/^\d+(?:\.\d{1,2})?$/.test(countedCashRupees[shift._id] || "")} onClick={() => handleCloseShift(shift._id)} className="rounded-lg bg-rose-500 px-3 py-1.5 font-bold text-white">Close Shift</button>
                </div>
              ) : shift.status === "OPEN" ? (
                <span className="text-amber-300">Cash count pending</span>
              ) : shift.varianceApprovalStatus === "PENDING_REVIEW" && !mine && canAct("pos.variance.approve") ? (
                <button type="button" onClick={() => handleApproveVariance(shift._id)} className="rounded-lg border border-amber-400/40 bg-amber-400/10 px-3 py-1.5 font-bold text-amber-300">
                  Approve Variance ({formatINR(shift.variancePaise)})
                </button>
              ) : (
                <span className="text-slate-400">Variance: {formatINR(shift.variancePaise)} ({shift.varianceApprovalStatus})</span>
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
