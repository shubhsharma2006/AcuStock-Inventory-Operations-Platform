"use client";

import { useState, useEffect } from "react";
import { useRouter } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { apiFetch } from "@/lib/api";

interface TenantProfileResponse {
  success: boolean;
  tenant: {
    id: string;
    name: string;
    businessProfile: string;
    plan: string;
    subscriptionStatus: string;
    trialEndsAt?: string;
    branding?: {
      legalName?: string;
      taxId?: string;
      phone?: string;
      address?: { state?: string; city?: string; zipCode?: string };
    };
    complianceProfile?: {
      drugLicenseNo?: string;
      drugLicenseExpiry?: string;
      wholesaleLicenseNo?: string;
      pharmacistName?: string;
    };
  };
}

export default function OnboardingPage() {
  const router = useRouter();
  const [step, setStep] = useState(0);
  const [orgName, setOrgName] = useState("");
  const [legalName, setLegalName] = useState("");
  const [gstin, setGstin] = useState("");
  const [stateName, setStateName] = useState("Maharashtra");
  const [phone, setPhone] = useState("");
  const [dlNo, setDlNo] = useState("");
  const [dlExpiry, setDlExpiry] = useState("");
  const [pharmacistName, setPharmacistName] = useState("");
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  const { data } = useQuery<TenantProfileResponse>({
    queryKey: ["tenant-profile-onboarding"],
    queryFn: () => apiFetch<TenantProfileResponse>("/settings/tenant-profile"),
  });

  useEffect(() => {
    const t = data?.tenant;
    if (!t) return;
    setOrgName(t.name || "");
    setLegalName(t.branding?.legalName || "");
    setGstin(t.branding?.taxId || "");
    setStateName(t.branding?.address?.state || "Maharashtra");
    setPhone(t.branding?.phone || "");
    setDlNo(t.complianceProfile?.drugLicenseNo || "");
    setDlExpiry(
      t.complianceProfile?.drugLicenseExpiry
        ? new Date(t.complianceProfile.drugLicenseExpiry).toISOString().slice(0, 10)
        : ""
    );
    setPharmacistName(t.complianceProfile?.pharmacistName || "");
  }, [data]);

  const isPharma = Boolean(
    data?.tenant?.businessProfile &&
      ["PHARMACY_RETAIL", "PHARMA_WHOLESALE", "PHARMACY_HYBRID"].includes(data.tenant.businessProfile)
  );

  async function saveProfileAndAdvance(nextStep: number) {
    setSaving(true);
    setMsg(null);
    try {
      await apiFetch("/settings/tenant-profile", {
        method: "PATCH",
        body: JSON.stringify({
          name: orgName.trim() || undefined,
          branding: {
            legalName: legalName.trim(),
            taxId: gstin.trim(),
            phone: phone.trim(),
            address: { state: stateName.trim() },
          },
          ...(isPharma
            ? {
                complianceProfile: {
                  drugLicenseNo: dlNo.trim(),
                  drugLicenseExpiry: dlExpiry || null,
                  pharmacistName: pharmacistName.trim(),
                },
              }
            : {}),
        }),
      });
      setStep(nextStep);
    } catch (err: unknown) {
      setMsg(err instanceof Error ? err.message : "Failed to save profile");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="min-h-screen bg-slate-950 px-4 py-12 text-slate-100">
      <div className="mx-auto max-w-2xl rounded-3xl border border-white/10 bg-slate-900/70 p-8 shadow-2xl">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 pb-5">
          <div>
            <span className="text-xs font-bold uppercase tracking-wider text-amber-400">
              AcuStock Commercial Setup • {data?.tenant?.businessProfile || "WORKSPACE"}
            </span>
            <h1 className="mt-1 text-2xl font-bold text-white">Workspace Onboarding</h1>
          </div>
          {data?.tenant?.subscriptionStatus === "TRIALING" && (
            <span className="rounded-full border border-emerald-400/30 bg-emerald-400/10 px-3 py-1 text-xs font-semibold text-emerald-300">
              14-Day Pro Trial Active
            </span>
          )}
        </div>

        {msg && (
          <div className="mt-4 rounded-xl border border-rose-400/30 bg-rose-500/10 px-4 py-2.5 text-xs text-rose-200">
            {msg}
          </div>
        )}

        {step === 0 && (
          <div className="mt-6 space-y-4">
            <h2 className="text-lg font-semibold text-white">1. Business Identity &amp; GST Tax Profile</h2>
            <p className="text-xs text-slate-400">
              Printed on all 80mm POS thermal receipts and A4 GST tax invoices.
            </p>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-xs text-slate-300">Workspace / Store Name</label>
                <input
                  type="text"
                  value={orgName}
                  onChange={(e) => setOrgName(e.target.value)}
                  className="w-full rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-sm text-white"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs text-slate-300">Registered Legal Entity Name</label>
                <input
                  type="text"
                  value={legalName}
                  onChange={(e) => setLegalName(e.target.value)}
                  placeholder="e.g. MedPlus Enterprises Pvt Ltd"
                  className="w-full rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-sm text-white"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs text-slate-300">GSTIN / Tax ID</label>
                <input
                  type="text"
                  value={gstin}
                  onChange={(e) => setGstin(e.target.value)}
                  placeholder="27AABCU9603R1ZM"
                  className="w-full rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-sm text-white"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs text-slate-300">State (Place of Supply)</label>
                <input
                  type="text"
                  value={stateName}
                  onChange={(e) => setStateName(e.target.value)}
                  className="w-full rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-sm text-white"
                />
              </div>
              <div className="sm:col-span-2">
                <label className="mb-1 block text-xs text-slate-300">Store / Helpline Phone</label>
                <input
                  type="text"
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  placeholder="+91 98200 00000"
                  className="w-full rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-sm text-white"
                />
              </div>
            </div>

            <div className="flex justify-end gap-3 pt-4">
              <button
                type="button"
                onClick={() => router.push("/dashboard/admin")}
                className="rounded-xl border border-white/15 px-4 py-2 text-xs font-semibold text-slate-300"
              >
                Skip to Dashboard
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={() => saveProfileAndAdvance(isPharma ? 1 : 2)}
                className="rounded-xl bg-amber-400 px-5 py-2 text-xs font-bold text-slate-950 hover:bg-amber-300"
              >
                {saving ? "Saving..." : isPharma ? "Save & Configure Drug Licence →" : "Save & Continue →"}
              </button>
            </div>
          </div>
        )}

        {step === 1 && isPharma && (
          <div className="mt-6 space-y-4">
            <h2 className="text-lg font-semibold text-white">2. Drug Licence &amp; Responsible Pharmacist</h2>
            <p className="text-xs text-slate-400">
              Required for Schedule H1 Register, counter receipts, and wholesale trade invoices.
            </p>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-xs text-slate-300">Drug Licence No. (20B/21B/20/21)</label>
                <input
                  type="text"
                  value={dlNo}
                  onChange={(e) => setDlNo(e.target.value)}
                  placeholder="MH-MZ1-123456"
                  className="w-full rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-sm text-white"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs text-slate-300">Licence Expiry Date</label>
                <input
                  type="date"
                  value={dlExpiry}
                  onChange={(e) => setDlExpiry(e.target.value)}
                  className="w-full rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-sm text-white"
                />
              </div>
              <div className="sm:col-span-2">
                <label className="mb-1 block text-xs text-slate-300">Responsible Registered Pharmacist</label>
                <input
                  type="text"
                  value={pharmacistName}
                  onChange={(e) => setPharmacistName(e.target.value)}
                  placeholder="Dr. A. Sharma (PCI Reg #...)"
                  className="w-full rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-sm text-white"
                />
              </div>
            </div>
            <div className="flex justify-between pt-4">
              <button
                type="button"
                onClick={() => setStep(0)}
                className="rounded-xl border border-white/15 px-4 py-2 text-xs text-slate-300"
              >
                ← Back
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={() => saveProfileAndAdvance(2)}
                className="rounded-xl bg-amber-400 px-5 py-2 text-xs font-bold text-slate-950"
              >
                {saving ? "Saving..." : "Save & Launch Quick Actions →"}
              </button>
            </div>
          </div>
        )}

        {step === 2 && (
          <div className="mt-6 space-y-5">
            <h2 className="text-lg font-semibold text-white">3. Go Live in Minutes</h2>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 text-xs">
              <button
                type="button"
                onClick={() => router.push("/dashboard/admin/stock-in")}
                className="rounded-2xl border border-white/10 bg-slate-950 p-4 text-left hover:border-amber-400/50"
              >
                <div className="font-bold text-white">Import Opening Stock / Supplier CSV</div>
                <div className="mt-1 text-slate-400">Load sealed boxes, strips &amp; batches on Day 1.</div>
              </button>
              <button
                type="button"
                onClick={() => router.push("/dashboard/admin/counter-billing")}
                className="rounded-2xl border border-white/10 bg-slate-950 p-4 text-left hover:border-amber-400/50"
              >
                <div className="font-bold text-white">Open CashShift &amp; Counter POS</div>
                <div className="mt-1 text-slate-400">Start billing customers with thermal GST receipts.</div>
              </button>
            </div>
            <button
              type="button"
              onClick={() => router.push("/dashboard/admin")}
              className="w-full rounded-xl bg-amber-400 py-2.5 text-sm font-bold text-slate-950"
            >
              Go to Workspace Dashboard →
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
