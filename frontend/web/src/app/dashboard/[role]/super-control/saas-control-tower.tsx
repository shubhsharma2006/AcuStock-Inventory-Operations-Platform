"use client";

import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { apiFetch } from "@/lib/api";

interface SaasTenantRow {
  _id: string;
  name: string;
  slug: string;
  businessProfile?: string;
  plan: string;
  subscriptionStatus?: string;
  status: string;
  planExpiresAt?: string;
  ownerId?: { name?: string; email?: string };
  usage?: { users?: number; items?: number; warehouses?: number };
  limits?: { maxUsers?: number; maxItems?: number; maxWarehouses?: number };
}

interface RevenueMetricsResponse {
  metrics: {
    totalTenants: number;
    activePaidCount: number;
    trialingCount: number;
    suspendedCount: number;
    estimatedMrrInr: number;
  };
  recentTransactions: Array<{
    _id: string;
    transactionId: string;
    planId: string;
    gateway: string;
    amountMinor: number;
    currency: string;
    status: string;
    createdAt: string;
    tenantId?: { name?: string };
  }>;
}

export function SaasControlTowerView() {
  const queryClient = useQueryClient();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const { data: tenantsData, isLoading } = useQuery<{ tenants: SaasTenantRow[] }>({
    queryKey: ["superadmin-saas-tenants"],
    queryFn: () => apiFetch<{ tenants: SaasTenantRow[] }>("/superadmin/tenants"),
  });

  const { data: revData } = useQuery<RevenueMetricsResponse>({
    queryKey: ["superadmin-revenue-metrics"],
    queryFn: () => apiFetch<RevenueMetricsResponse>("/superadmin/revenue-metrics"),
  });

  const tenants = tenantsData?.tenants || [];
  const m = revData?.metrics;

  async function patchTenant(tenantId: string, body: object, msg: string) {
    setBusyId(tenantId);
    setNotice(null);
    try {
      await apiFetch(`/superadmin/tenants/${tenantId}`, {
        method: "PATCH",
        body: JSON.stringify(body),
      });
      setNotice(msg);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["superadmin-saas-tenants"] }),
        queryClient.invalidateQueries({ queryKey: ["superadmin-revenue-metrics"] }),
      ]);
    } catch (err: unknown) {
      setNotice(err instanceof Error ? err.message : "Failed to update tenant");
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="space-y-6">
      {notice && (
        <div className="rounded-xl border border-amber-400/30 bg-amber-400/10 px-4 py-2.5 text-xs text-amber-200">
          {notice}
        </div>
      )}

      <div className="grid grid-cols-2 gap-4 md:grid-cols-5">
        <div className="rounded-2xl border border-white/10 bg-slate-900/50 p-4">
          <div className="text-xs text-slate-400">Est. MRR (INR)</div>
          <div className="mt-1 text-2xl font-black text-emerald-400">
            ₹{(m?.estimatedMrrInr || 0).toLocaleString("en-IN")}
          </div>
        </div>
        <div className="rounded-2xl border border-white/10 bg-slate-900/50 p-4">
          <div className="text-xs text-slate-400">Total Orgs</div>
          <div className="mt-1 text-2xl font-black text-white">{m?.totalTenants ?? tenants.length}</div>
        </div>
        <div className="rounded-2xl border border-white/10 bg-slate-900/50 p-4">
          <div className="text-xs text-slate-400">Paid Active</div>
          <div className="mt-1 text-2xl font-black text-amber-300">{m?.activePaidCount ?? 0}</div>
        </div>
        <div className="rounded-2xl border border-white/10 bg-slate-900/50 p-4">
          <div className="text-xs text-slate-400">14d Trials</div>
          <div className="mt-1 text-2xl font-black text-sky-300">{m?.trialingCount ?? 0}</div>
        </div>
        <div className="rounded-2xl border border-white/10 bg-slate-900/50 p-4">
          <div className="text-xs text-slate-400">Suspended</div>
          <div className="mt-1 text-2xl font-black text-rose-400">{m?.suspendedCount ?? 0}</div>
        </div>
      </div>

      <div className="rounded-2xl border border-white/10 bg-slate-900/40 p-5">
        <h2 className="mb-4 text-base font-bold text-white">Customer Workspaces &amp; Quotas</h2>
        {isLoading ? (
          <p className="text-xs text-slate-400">Loading customer organizations...</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-white/10 text-slate-400">
                <tr>
                  <th className="py-2 pr-4">Organization</th>
                  <th className="py-2 pr-4">Profile</th>
                  <th className="py-2 pr-4">Plan / Status</th>
                  <th className="py-2 pr-4">Usage (Users / SKUs)</th>
                  <th className="py-2 pr-4">Expires</th>
                  <th className="py-2 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5 text-slate-200">
                {tenants.map((t) => (
                  <tr key={t._id}>
                    <td className="py-2.5 pr-4">
                      <div className="font-semibold text-white">{t.name}</div>
                      <div className="text-[11px] text-slate-400">{t.ownerId?.email || t.slug}</div>
                    </td>
                    <td className="py-2.5 pr-4">{t.businessProfile || "GENERAL_INVENTORY"}</td>
                    <td className="py-2.5 pr-4">
                      <span className="rounded bg-white/10 px-2 py-0.5 font-semibold uppercase">{t.plan}</span>{" "}
                      <span className={t.status === "SUSPENDED" ? "text-rose-400" : "text-emerald-400"}>
                        ({t.subscriptionStatus || t.status})
                      </span>
                    </td>
                    <td className="py-2.5 pr-4">
                      {t.usage?.users ?? 0}/{t.limits?.maxUsers ?? 0} users · {t.usage?.items ?? 0}/{t.limits?.maxItems ?? 0} SKUs
                    </td>
                    <td className="py-2.5 pr-4">
                      {t.planExpiresAt ? new Date(t.planExpiresAt).toLocaleDateString() : "—"}
                    </td>
                    <td className="py-2.5 text-right space-x-1.5">
                      <button
                        type="button"
                        disabled={busyId === t._id}
                        onClick={() => patchTenant(t._id, { extendTrialDays: 14 }, `Extended ${t.name} trial by 14 days.`)}
                        className="rounded-lg border border-sky-400/30 px-2 py-1 text-[11px] text-sky-300 hover:bg-sky-500/10"
                      >
                        +14d Trial
                      </button>
                      <button
                        type="button"
                        disabled={busyId === t._id}
                        onClick={() => patchTenant(t._id, { plan: "professional" }, `Upgraded ${t.name} to Professional.`)}
                        className="rounded-lg border border-amber-400/30 px-2 py-1 text-[11px] text-amber-300 hover:bg-amber-500/10"
                      >
                        Set Pro
                      </button>
                      <button
                        type="button"
                        disabled={busyId === t._id}
                        onClick={() =>
                          patchTenant(
                            t._id,
                            { status: t.status === "SUSPENDED" ? "ACTIVE" : "SUSPENDED" },
                            `${t.status === "SUSPENDED" ? "Reactivated" : "Suspended"} ${t.name}.`
                          )
                        }
                        className="rounded-lg border border-rose-400/30 px-2 py-1 text-[11px] text-rose-300 hover:bg-rose-500/10"
                      >
                        {t.status === "SUSPENDED" ? "Reactivate" : "Suspend"}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
