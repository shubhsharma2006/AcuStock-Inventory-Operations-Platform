"use client";

import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { apiFetch } from "@/lib/api";
import { useMyModules } from "@/hooks/use-module-permission";

interface MedicineItem {
  _id: string;
  name: string;
  sku?: string;
  barcode?: string;
  hsn?: string;
  uom: string;
  taxRate?: number;
  mrpPaise?: number;
  mrp?: number;
  verticalData?: {
    saltComposition?: string;
    dosageForm?: string;
    strength?: string;
    scheduleClass?: string;
    storageCondition?: string;
    unitsPerPack?: number;
    packsPerBox?: number;
    allowSplitDispensing?: boolean;
    defaultDiscountPercent?: number;
  };
  activeLots?: Array<{ _id: string; remainingQty: number; sealedPacks: number; looseUnitsAvailable: number }>;
}

const formatINR = (paise: number) => `₹${((paise || 0) / 100).toFixed(2)}`;

export function MedicineCataloguePanel() {
  const queryClient = useQueryClient();
  const { allowedUoms } = useMyModules();
  const [search, setSearch] = useState("");
  const [saltFilter, setSaltFilter] = useState("");
  const [showCreate, setShowCreate] = useState(false);

  // Create medicine form state
  const [name, setName] = useState("");
  const [sku, setSku] = useState("");
  const [barcode, setBarcode] = useState("");
  const [purchasePrice, setPurchasePrice] = useState("");
  const [hsn, setHsn] = useState("3004");
  const [uom, setUom] = useState("STRIP");
  const [saltComposition, setSaltComposition] = useState("");
  const [dosageForm, setDosageForm] = useState("TABLET");
  const [strength, setStrength] = useState("");
  const [scheduleClass, setScheduleClass] = useState("OTC");
  const [storageCondition, setStorageCondition] = useState("ROOM_TEMP");
  const [unitsPerPack, setUnitsPerPack] = useState(10);
  const [packsPerBox, setPacksPerBox] = useState(10);
  const [allowSplitDispensing, setAllowSplitDispensing] = useState(true);
  const [defaultDiscountPercent, setDefaultDiscountPercent] = useState(10);
  const [mrpRupees, setMrpRupees] = useState(100);
  const [taxRate, setTaxRate] = useState(12);
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const effectiveSearch = saltFilter.trim() || search.trim();
  const { data, isLoading } = useQuery<{ items: MedicineItem[] }>({
    queryKey: ["pharmacy-catalog", effectiveSearch],
    queryFn: () => apiFetch(`/pharmacy/catalog?search=${encodeURIComponent(effectiveSearch)}`),
  });

  const items = data?.items || [];
  const uomOptions = allowedUoms?.length
    ? allowedUoms
    : ["STRIP", "TABLET", "CAPSULE", "BOTTLE", "VIAL", "TUBE", "SACHET", "BOX", "PCS"];

  async function handleCreateMedicine(e: React.FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    setFeedback(null);

    try {
      const mrpPaise = Math.round(Number(mrpRupees) * 100);
      await apiFetch("/pharmacy/items", {
        method: "POST",
        body: JSON.stringify({
          name: name.trim(),
          sku: sku.trim().toUpperCase() || undefined,
          barcode: barcode.trim() || undefined,
          purchasePrice: Number(purchasePrice),
          purchaseCostPaise: Math.round(Number(purchasePrice) * 100),
          hsn: hsn.trim() || "3004",
          uom,
          mrpPaise,
          mrp: mrpRupees,
          salesPrice: mrpRupees,
          taxRate: Number(taxRate),
          taxProfiles: [{ hsnCode: hsn.trim() || "3004", taxRatePercent: Number(taxRate), effectiveFrom: new Date().toISOString() }],
          verticalData: {
            saltComposition: saltComposition.trim(),
            dosageForm,
            strength: strength.trim(),
            scheduleClass,
            storageCondition,
            unitsPerPack: Number(unitsPerPack),
            packsPerBox: Number(packsPerBox),
            allowSplitDispensing,
            defaultDiscountPercent: Number(defaultDiscountPercent),
            prescriptionRequired: scheduleClass === "H1" || scheduleClass === "X",
          },
        }),
      });
      setFeedback(`Medicine "${name}" added to catalogue.`);
      setName("");
      setSku("");
      setBarcode("");
      setPurchasePrice("");
      setSaltComposition("");
      setStrength("");
      setShowCreate(false);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["pharmacy-catalog"] }),
        queryClient.invalidateQueries({ queryKey: ["pharmacy-catalog-mini"] }),
      ]);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Failed to create medicine");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-white">Medicine Catalogue</h1>
          <p className="text-sm text-slate-400">
            One SKU per strength &amp; form, generic salt substitute lookup, pack hierarchy, and Schedule H/H1/X classification.
          </p>
        </div>
        <button
          type="button"
          onClick={() => setShowCreate((p) => !p)}
          className="rounded-xl bg-gradient-to-r from-amber-400 to-orange-500 px-4 py-2.5 text-xs font-bold text-slate-950 hover:brightness-105 transition"
        >
          {showCreate ? "Close Form" : "+ Add Medicine / Product"}
        </button>
      </div>

      {feedback && (
        <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs text-emerald-200">{feedback}</div>
      )}
      {error && (
        <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-200">{error}</div>
      )}

      {showCreate && (
        <form onSubmit={handleCreateMedicine} className="rounded-2xl border border-white/10 bg-slate-900/70 p-5 space-y-4">
          <h2 className="text-sm font-bold text-amber-300 uppercase tracking-wider">New Pharmacy Catalogue Item</h2>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div>
              <label className="block text-xs text-slate-300 mb-1">Brand / Product Name *</label>
              <input required value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Augmentin 625 Duo" className="w-full rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-sm text-white" />
            </div>
            <label className="block text-xs text-slate-300">SKU
              <input value={sku} onChange={e => setSku(e.target.value)} maxLength={50}
                className="mt-1 w-full rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-sm text-white" />
            </label>
            <label className="block text-xs text-slate-300">Pack barcode
              <input type="text" value={barcode} onChange={e => setBarcode(e.target.value)} maxLength={100}
                onKeyDown={e => { if (e.key === "Enter") e.preventDefault(); }}
                className="mt-1 w-full rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-sm text-white" />
            </label>
            <label className="block text-xs text-slate-300">Purchase price per pack (₹)
              <input required type="number" min="0" step="0.01" value={purchasePrice} onChange={e => setPurchasePrice(e.target.value)}
                className="mt-1 w-full rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-sm text-white" />
            </label>
            <div>
              <label className="block text-xs text-slate-300 mb-1">Salt Composition (Generic)</label>
              <input value={saltComposition} onChange={(e) => setSaltComposition(e.target.value)} placeholder="e.g. Amoxicillin + Clavulanic Acid" className="w-full rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-sm text-white" />
            </div>
            <div>
              <label className="block text-xs text-slate-300 mb-1">Strength</label>
              <input value={strength} onChange={(e) => setStrength(e.target.value)} placeholder="e.g. 625 mg or 100 mL" className="w-full rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-sm text-white" />
            </div>
            <div>
              <label className="block text-xs text-slate-300 mb-1">Dosage Form</label>
              <select value={dosageForm} onChange={(e) => setDosageForm(e.target.value)} className="w-full rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-sm text-white">
                {["TABLET", "CAPSULE", "SYRUP", "INJECTION", "POWDER", "OINTMENT", "COSMETIC", "OTHER"].map((f) => (
                  <option key={f} value={f}>{f}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs text-slate-300 mb-1">Selling Pack UOM</label>
              <select value={uom} onChange={(e) => setUom(e.target.value)} className="w-full rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-sm text-white">
                {uomOptions.map((u) => (
                  <option key={u} value={u}>{u}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs text-slate-300 mb-1">Schedule Class</label>
              <select value={scheduleClass} onChange={(e) => setScheduleClass(e.target.value)} className="w-full rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-sm text-white">
                <option value="OTC">OTC (General)</option>
                <option value="H">Schedule H</option>
                <option value="H1">Schedule H1 (Register Required)</option>
                <option value="X">Schedule X (Restricted)</option>
              </select>
            </div>
            <div>
              <label className="block text-xs text-slate-300 mb-1">Storage Condition</label>
              <select value={storageCondition} onChange={(e) => setStorageCondition(e.target.value)} className="w-full rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-sm text-white">
                <option value="ROOM_TEMP">Room Temp (&lt; 25°C)</option>
                <option value="COLD_CHAIN">Cold Chain (2–8°C)</option>
                <option value="FROZEN">Frozen (&lt; -15°C)</option>
              </select>
            </div>
            <div>
              <label className="block text-xs text-slate-300 mb-1">Units Per Pack (e.g. Tabs/Strip)</label>
              <input type="number" min={1} value={unitsPerPack} onChange={(e) => setUnitsPerPack(Number(e.target.value))} className="w-full rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-sm text-white" />
            </div>
            <div>
              <label className="block text-xs text-slate-300 mb-1">Packs Per Box</label>
              <input type="number" min={1} value={packsPerBox} onChange={(e) => setPacksPerBox(Number(e.target.value))} className="w-full rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-sm text-white" />
            </div>
            <div>
              <label className="block text-xs text-slate-300 mb-1">Pack MRP (₹)</label>
              <input type="number" min={0} step="0.01" value={mrpRupees} onChange={(e) => setMrpRupees(Number(e.target.value))} className="w-full rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-sm text-white" />
            </div>
            <div>
              <label className="block text-xs text-slate-300 mb-1">Walk-in Discount %</label>
              <input type="number" min={0} max={100} step="0.5" value={defaultDiscountPercent} onChange={(e) => setDefaultDiscountPercent(Number(e.target.value))} className="w-full rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-sm text-white" />
            </div>
            <div>
              <label className="block text-xs text-slate-300 mb-1">GST % / HSN ({hsn})</label>
              <div className="flex gap-2">
                <input type="number" min={0} max={28} value={taxRate} onChange={(e) => setTaxRate(Number(e.target.value))} className="w-20 rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-sm text-white" />
                <input value={hsn} onChange={(e) => setHsn(e.target.value)} placeholder="HSN" className="flex-1 rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-sm text-white" />
              </div>
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
            <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
              <input type="checkbox" checked={allowSplitDispensing} onChange={(e) => setAllowSplitDispensing(e.target.checked)} className="mwg-accent-control" />
              Allow loose / split-strip dispensing on Counter Billing
            </label>
            <button type="submit" disabled={submitting} className="rounded-xl bg-emerald-500 px-5 py-2.5 text-xs font-bold text-slate-950 hover:bg-emerald-400 disabled:opacity-50">
              {submitting ? "Saving..." : "Save Medicine to Catalogue"}
            </button>
          </div>
        </form>
      )}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <input
          value={search}
          onChange={(e) => { setSearch(e.target.value); setSaltFilter(""); }}
          placeholder="Search medicine name, SKU, barcode, or salt…"
          className="rounded-xl border border-white/10 bg-slate-900/70 px-4 py-2.5 text-sm text-white placeholder:text-slate-500"
        />
        {saltFilter && (
          <div className="flex items-center justify-between rounded-xl border border-amber-400/30 bg-amber-400/10 px-4 py-2 text-xs text-amber-200">
            <span>Showing generic substitutes matching salt: <strong>{saltFilter}</strong></span>
            <button type="button" onClick={() => setSaltFilter("")} className="underline">Clear</button>
          </div>
        )}
      </div>

      <div className="rounded-2xl border border-white/10 bg-slate-900/60 overflow-x-auto">
        <table className="w-full text-left text-xs">
          <thead className="border-b border-white/10 text-slate-400 uppercase">
            <tr>
              <th className="p-3.5">Medicine / Form</th>
              <th className="p-3.5">Salt Composition</th>
              <th className="p-3.5">Pack Spec</th>
              <th className="p-3.5">MRP / Disc</th>
              <th className="p-3.5">Sellable Stock</th>
              <th className="p-3.5">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-white/5 text-slate-200">
            {isLoading ? (
              <tr><td colSpan={6} className="p-6 text-center text-slate-400">Loading medicine catalogue...</td></tr>
            ) : items.length === 0 ? (
              <tr><td colSpan={6} className="p-6 text-center text-slate-400">No medicines found.</td></tr>
            ) : items.map((item) => {
              const v = item.verticalData || {};
              const totalUnits = (item.activeLots || []).reduce((s, l) => s + (l.remainingQty || 0), 0);
              const totalSealed = (item.activeLots || []).reduce((s, l) => s + (l.sealedPacks || 0), 0);
              const totalLoose = (item.activeLots || []).reduce((s, l) => s + (l.looseUnitsAvailable || 0), 0);
              return (
                <tr key={item._id} className="hover:bg-white/[0.02]">
                  <td className="p-3.5">
                    <div className="font-semibold text-white">{item.name}</div>
                    {item.sku && <div className="text-[11px] text-slate-400">SKU {item.sku}</div>}
                    {item.barcode && <div className="text-[11px] text-slate-400">Barcode {item.barcode}</div>}
                    <div className="text-[11px] text-slate-400">
                      {v.dosageForm || "MEDICINE"} {v.strength ? `• ${v.strength}` : ""} • Sched {v.scheduleClass || "OTC"}
                      {v.storageCondition === "COLD_CHAIN" && <span className="ml-1.5 text-cyan-300">❄️ Cold Chain</span>}
                    </div>
                  </td>
                  <td className="p-3.5 text-slate-300">{v.saltComposition || "—"}</td>
                  <td className="p-3.5">
                    <div>{v.unitsPerPack || 1} / {item.uom} • {v.packsPerBox || 1} / Box</div>
                    <div className="text-[11px] text-slate-400">{v.allowSplitDispensing ? "Split OK" : "Sealed Only"}</div>
                  </td>
                  <td className="p-3.5">
                    <div className="font-semibold text-amber-300">{formatINR(item.mrpPaise || (item.mrp || 0) * 100)}</div>
                    <div className="text-[11px] text-slate-400">{v.defaultDiscountPercent || 0}% off • GST {item.taxRate || 0}%</div>
                  </td>
                  <td className="p-3.5">
                    <span className="font-bold text-emerald-400">{totalUnits}</span> units
                    <div className="text-[11px] text-slate-400">{totalSealed} sealed + {totalLoose} loose</div>
                  </td>
                  <td className="p-3.5">
                    {v.saltComposition && (
                      <button
                        type="button"
                        onClick={() => setSaltFilter(v.saltComposition || "")}
                        className="rounded-lg border border-white/10 px-2.5 py-1 text-[11px] text-amber-300 hover:bg-amber-400/10"
                      >
                        Substitutes
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
