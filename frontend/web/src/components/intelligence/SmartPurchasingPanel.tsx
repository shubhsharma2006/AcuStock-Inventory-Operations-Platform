"use client";

import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { apiFetch } from "@/lib/api";

interface PurchasingLine {
  productId: string;
  name: string;
  sku: string;
  uom: string;
  currentStock: number;
  incomingUnits: number;
  weightedDailyVelocity: number;
  daysOfCover: number;
  recommendedQty: number;
  bestSupplierId: string | null;
  bestSupplierName: string;
  bestUnitCostPaise: number;
  estimatedOrderCostPaise: number;
  withinBudget: boolean;
}

interface PurchasingPlanResponse {
  targetCoverDays: number;
  budgetPaise: number;
  allocatedSpendPaise: number;
  totalUnconstrainedCostPaise: number;
  recommendations: PurchasingLine[];
}

export function SmartPurchasingPanel() {
  const queryClient = useQueryClient();
  const [budgetRupees, setBudgetRupees] = useState("50000");
  const [creating, setCreating] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const { data, isLoading } = useQuery<PurchasingPlanResponse>({
    queryKey: ["smart-purchasing-plan", budgetRupees],
    queryFn: () =>
      apiFetch<PurchasingPlanResponse>(
        `/intelligence/purchasing-plan?budgetRupees=${encodeURIComponent(Number(budgetRupees) || 0)}&targetCoverDays=30`
      ),
  });

  const recs = data?.recommendations || [];
  const withinBudgetLines = recs.filter((r) => r.withinBudget && r.bestSupplierId);

  async function stageBudgetedPos() {
    if (withinBudgetLines.length === 0) return;
    setCreating(true);
    setNotice(null);
    try {
      const res = await apiFetch<{ purchaseOrders: Array<{ poNumber: string }> }>(
        "/intelligence/purchasing-plan/create-pos",
        {
          method: "POST",
          headers: { "Idempotency-Key": `po-plan-${Date.now()}` },
          body: JSON.stringify({
            lines: withinBudgetLines.map((l) => ({
              productId: l.productId,
              supplierId: l.bestSupplierId,
              quantity: l.recommendedQty,
              unitCostPaise: l.bestUnitCostPaise,
            })),
          }),
        }
      );
      setNotice(
        `Staged ${res.purchaseOrders.length} draft Purchase Order(s): ${res.purchaseOrders
          .map((p) => p.poNumber)
          .join(", ")}`
      );
      await queryClient.invalidateQueries({ queryKey: ["purchase-orders"] });
    } catch (err: unknown) {
      setNotice(err instanceof Error ? err.message : "Failed to stage POs");
    } finally {
      setCreating(false);
    }
  }

  return (
    <section className="rounded-3xl border border-indigo-400/20 bg-slate-900/60 p-6 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <span className="text-[11px] font-bold uppercase tracking-wider text-indigo-300">
            Intelligent Purchasing Engine
          </span>
          <h2 className="text-lg font-bold text-white">
            Demand Velocity &amp; Budget-Constrained PO Optimizer
          </h2>
        </div>
        <div className="flex items-center gap-2">
          <label className="text-xs text-slate-400">Owner Budget (₹):</label>
          <input
            type="number"
            min="0"
            value={budgetRupees}
            onChange={(e) => setBudgetRupees(e.target.value)}
            className="w-28 rounded-xl border border-white/10 bg-slate-950 px-3 py-1.5 text-xs text-white"
          />
          <button
            type="button"
            disabled={creating || withinBudgetLines.length === 0}
            onClick={stageBudgetedPos}
            className="rounded-xl bg-indigo-500 px-3.5 py-1.5 text-xs font-bold text-white hover:bg-indigo-400 disabled:opacity-40"
          >
            {creating ? "Staging..." : `Stage ${withinBudgetLines.length} Draft POs`}
          </button>
        </div>
      </div>

      {notice && (
        <div className="rounded-xl border border-emerald-400/30 bg-emerald-500/10 px-4 py-2 text-xs text-emerald-200">
          {notice}
        </div>
      )}

      {isLoading ? (
        <p className="text-xs text-slate-400">Calculating weighted sales velocity &amp; supplier prices...</p>
      ) : recs.length === 0 ? (
        <p className="text-xs text-slate-400">All active SKUs have healthy days of cover.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-white/10 text-slate-400">
              <tr>
                <th className="py-2 pr-3">Product</th>
                <th className="py-2 pr-3">Velocity / Day</th>
                <th className="py-2 pr-3">Cover</th>
                <th className="py-2 pr-3">Order Qty</th>
                <th className="py-2 pr-3">Best Supplier</th>
                <th className="py-2 pr-3">Est. Spend</th>
                <th className="py-2">Budget</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/5 text-slate-200">
              {recs.slice(0, 10).map((r) => (
                <tr key={r.productId}>
                  <td className="py-2 pr-3 font-medium text-white">{r.name}</td>
                  <td className="py-2 pr-3">{r.weightedDailyVelocity}/day</td>
                  <td className="py-2 pr-3">{r.daysOfCover}d</td>
                  <td className="py-2 pr-3 font-semibold">{r.recommendedQty} {r.uom}</td>
                  <td className="py-2 pr-3">{r.bestSupplierName}</td>
                  <td className="py-2 pr-3">₹{(r.estimatedOrderCostPaise / 100).toLocaleString("en-IN")}</td>
                  <td className="py-2">
                    <span
                      className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${
                        r.withinBudget
                          ? "bg-emerald-500/20 text-emerald-300"
                          : "bg-slate-700/60 text-slate-400"
                      }`}
                    >
                      {r.withinBudget ? "In Budget" : "Deferred"}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
