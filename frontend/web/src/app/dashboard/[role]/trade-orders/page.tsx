"use client";

import { useState, useMemo } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { apiFetch, downloadAuthenticatedPdf } from "@/lib/api";
import { ModuleGuard } from "@/components/ModuleGuard";

interface BuyerCompany {
  _id: string;
  name: string;
  type: string;
  priceTier?: "STANDARD" | "WHOLESALE_A" | "WHOLESALE_B" | "HOSPITAL" | "INSTITUTION";
  stateCode?: string;
  creditLimit?: number;
  creditDays?: number;
  outstandingBalance?: number;
  isCreditBlocked?: boolean;
  creditBlockReason?: string;
  complianceProfile?: {
    drugLicenseNo?: string;
    drugLicenseExpiry?: string;
    drugLicenseType?: string;
    licenseExempt?: boolean;
  };
}

interface CatalogProduct {
  _id: string;
  name: string;
  sku?: string;
  uom?: string;
  mrp?: number;
  mrpPaise?: number;
  sellingPricePaise?: number;
  verticalData?: {
    unitsPerPack?: number;
    packsPerBox?: number;
  };
}

interface TradePriceRule {
  _id: string;
  name: string;
  scope: "BUYER" | "TIER";
  buyerId?: { _id: string; name: string; priceTier?: string } | null;
  priceTier?: string;
  productId?: { _id: string; name: string; sku?: string } | null;
  minPacks: number;
  rateExGstPaisePerPack?: number | null;
  discountOffMrpPercent?: number | null;
}

interface WarehouseOption {
  _id: string;
  name: string;
  code?: string;
}

interface TradeOrder {
  _id: string;
  soNumber: string;
  status: string;
  paymentMode: string;
  priceTierApplied?: string;
  isInterState?: boolean;
  createdAt: string;
  companyId?: BuyerCompany;
  warehouseId?: WarehouseOption | null;
  totalsPaise?: {
    taxablePaise: number;
    cgstPaise: number;
    sgstPaise: number;
    igstPaise: number;
    totalTaxPaise: number;
    grandTotalPaise: number;
  };
  linkedInvoiceId?: {
    _id: string;
    invoiceNumber: string;
    status: string;
    financialSummary?: {
      amountPaid?: number;
      amountDue?: number;
      grandTotal?: number;
    };
  } | null;
  items: Array<{
    _id: string;
    productId?: { _id: string; name: string; sku?: string } | string;
    quantity: number;
    dispenseMode: string;
    pricingRuleApplied?: string;
    baseUnitsOrdered: number;
    baseUnitsReserved: number;
    lineTotalPaise: number;
    lotAllocations?: Array<{
      lotNumber: string;
      baseUnits: number;
      pickedBaseUnits: number;
      expiryDate?: string;
    }>;
  }>;
}

function formatINR(paise: number) {
  return `₹${((paise || 0) / 100).toFixed(2)}`;
}

function getLicenseBadge(buyer?: BuyerCompany | null) {
  if (!buyer) return { label: "Select buyer", tone: "bg-slate-100 text-slate-700", valid: false };
  const cp = buyer.complianceProfile;
  if (cp?.licenseExempt) return { label: "Exempt Institution", tone: "bg-sky-100 text-sky-800", valid: true };
  if (!cp?.drugLicenseNo) return { label: "Missing Drug Licence", tone: "bg-rose-100 text-rose-800", valid: false };
  if (!cp.drugLicenseExpiry || new Date(cp.drugLicenseExpiry) <= new Date()) {
    return { label: `Expired (${cp.drugLicenseNo})`, tone: "bg-rose-100 text-rose-800", valid: false };
  }
  const daysLeft = Math.ceil((new Date(cp.drugLicenseExpiry).getTime() - Date.now()) / 86400000);
  if (daysLeft <= 30) {
    return { label: `Expiring in ${daysLeft}d (${cp.drugLicenseNo})`, tone: "bg-amber-100 text-amber-800", valid: true };
  }
  return { label: `Valid DL ${cp.drugLicenseNo}`, tone: "bg-emerald-100 text-emerald-800", valid: true };
}

export default function TradeOrdersPage() {
  const queryClient = useQueryClient();
  const [activeTab, setActiveTab] = useState<"orders" | "pricing" | "buyers">("orders");
  const [feedback, setFeedback] = useState<{ type: "ok" | "err"; msg: string } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  // Order builder state
  const [selectedBuyerId, setSelectedBuyerId] = useState("");
  const [selectedWarehouseId, setSelectedWarehouseId] = useState("");
  const [paymentMode, setPaymentMode] = useState<"CREDIT" | "ADVANCE" | "COD">("CREDIT");
  const [isInterState, setIsInterState] = useState(false);
  const [draftLines, setDraftLines] = useState<Array<{ productId: string; dispenseMode: "BOX" | "PACK"; quantity: number }>>([
    { productId: "", dispenseMode: "BOX", quantity: 1 },
  ]);

  // Trade pricing rule form
  const [ruleName, setRuleName] = useState("");
  const [ruleScope, setRuleScope] = useState<"TIER" | "BUYER">("TIER");
  const [ruleTier, setRuleTier] = useState("WHOLESALE_A");
  const [ruleBuyerId, setRuleBuyerId] = useState("");
  const [ruleProductId, setRuleProductId] = useState("");
  const [ruleMinPacks, setRuleMinPacks] = useState(10);
  const [ruleRateRupees, setRuleRateRupees] = useState("");
  const [ruleDiscountPct, setRuleDiscountPct] = useState("");

  // Dispatch modal metadata
  const [lrNumber, setLrNumber] = useState("");
  const [vehicleNo, setVehicleNo] = useState("");

  // Wholesale AR payment recording state
  const [payingInvoice, setPayingInvoice] = useState<{ _id: string; invoiceNumber: string; amountDue: number } | null>(null);
  const [payAmount, setPayAmount] = useState("");
  const [payMode, setPayMode] = useState<"BANK_TRANSFER" | "UPI" | "CHEQUE" | "CASH">("BANK_TRANSFER");
  const [payRef, setPayRef] = useState("");

  const { data: buyersData } = useQuery({
    queryKey: ["pharmacy-buyers"],
    queryFn: () => apiFetch<{ buyers: BuyerCompany[] }>("/pharmacy/buyers"),
  });

  const { data: catalogData } = useQuery({
    queryKey: ["pharmacy-wholesale-products"],
    queryFn: () => apiFetch<CatalogProduct[] | { items?: CatalogProduct[] }>("/items?limit=200").catch(() => ({ items: [] })),
  });

  const { data: warehousesData } = useQuery({
    queryKey: ["warehouses-list"],
    queryFn: () => apiFetch<WarehouseOption[] | { warehouses?: WarehouseOption[] }>("/warehouses").catch(() => ({ warehouses: [] })),
  });

  const { data: ordersData, isLoading: loadingOrders } = useQuery({
    queryKey: ["pharmacy-trade-orders"],
    queryFn: () => apiFetch<{ orders: TradeOrder[] }>("/pharmacy/trade-orders"),
  });

  const { data: pricingData } = useQuery({
    queryKey: ["pharmacy-trade-pricing"],
    queryFn: () => apiFetch<{ rules: TradePriceRule[] }>("/pharmacy/trade-pricing"),
  });

  const buyers = buyersData?.buyers || [];
  const products = useMemo(
    () => (Array.isArray(catalogData) ? catalogData : catalogData?.items || []),
    [catalogData]
  );
  const warehouses = useMemo(
    () => (Array.isArray(warehousesData) ? warehousesData : warehousesData?.warehouses || []),
    [warehousesData]
  );
  const orders = ordersData?.orders || [];
  const rules = pricingData?.rules || [];

  // Buyer compliance quick-edit state
  const [editingBuyer, setEditingBuyer] = useState<BuyerCompany | null>(null);
  const [editDlNo, setEditDlNo] = useState("");
  const [editDlExpiry, setEditDlExpiry] = useState("");
  const [editTier, setEditTier] = useState<NonNullable<BuyerCompany["priceTier"]>>("STANDARD");
  const [editCreditLimit, setEditCreditLimit] = useState(0);
  const [editBlocked, setEditBlocked] = useState(false);

  function openBuyerEditor(b: BuyerCompany) {
    setEditingBuyer(b);
    setEditDlNo(b.complianceProfile?.drugLicenseNo || "");
    setEditDlExpiry(
      b.complianceProfile?.drugLicenseExpiry
        ? new Date(b.complianceProfile.drugLicenseExpiry).toISOString().slice(0, 10)
        : ""
    );
    setEditTier(b.priceTier || "STANDARD");
    setEditCreditLimit(Number(b.creditLimit) || 0);
    setEditBlocked(Boolean(b.isCreditBlocked));
  }

  async function saveBuyerCompliance(e: React.FormEvent) {
    e.preventDefault();
    if (!editingBuyer) return;
    setBusyId("save-buyer");
    setFeedback(null);
    try {
      await apiFetch(`/pharmacy/buyers/${editingBuyer._id}/compliance`, {
        method: "PATCH",
        body: JSON.stringify({
          priceTier: editTier,
          creditLimit: editCreditLimit,
          isCreditBlocked: editBlocked,
          complianceProfile: {
            drugLicenseNo: editDlNo,
            drugLicenseExpiry: editDlExpiry || null,
          },
        }),
      });
      setEditingBuyer(null);
      setFeedback({ type: "ok", msg: `Updated compliance & credit profile for ${editingBuyer.name}.` });
      await queryClient.invalidateQueries({ queryKey: ["pharmacy-buyers"] });
    } catch (err: unknown) {
      setFeedback({ type: "err", msg: err instanceof Error ? err.message : "Failed to update buyer compliance" });
    } finally {
      setBusyId(null);
    }
  }

  const selectedBuyer = useMemo(
    () => buyers.find((b) => b._id === selectedBuyerId) || null,
    [buyers, selectedBuyerId]
  );

  const selectedLicense = getLicenseBadge(selectedBuyer);

  async function handleCreateDraft(e: React.FormEvent) {
    e.preventDefault();
    setFeedback(null);
    const validLines = draftLines.filter((l) => l.productId && l.quantity > 0);
    if (!selectedBuyerId || validLines.length === 0) {
      setFeedback({ type: "err", msg: "Select a B2B buyer and at least one medicine line." });
      return;
    }

    setBusyId("create-draft");
    try {
      const res = await apiFetch<{ order: TradeOrder }>("/pharmacy/trade-orders", {
        method: "POST",
        headers: { "Idempotency-Key": `to-draft-${Date.now()}-${Math.random().toString(36).slice(2, 8)}` },
        body: JSON.stringify({
          companyId: selectedBuyerId,
          warehouseId: selectedWarehouseId || null,
          paymentMode,
          isInterState,
          lines: validLines,
        }),
      });
      setFeedback({
        type: "ok",
        msg: `Trade Order ${res.order.soNumber} created (${formatINR(res.order.totalsPaise?.grandTotalPaise || 0)}).`,
      });
      setDraftLines([{ productId: "", dispenseMode: "BOX", quantity: 1 }]);
      await queryClient.invalidateQueries({ queryKey: ["pharmacy-trade-orders"] });
    } catch (err: unknown) {
      setFeedback({ type: "err", msg: err instanceof Error ? err.message : "Failed to create trade order" });
    } finally {
      setBusyId(null);
    }
  }

  async function runOrderAction(orderId: string, action: "confirm" | "pick" | "dispatch" | "cancel") {
    setFeedback(null);
    setBusyId(`${orderId}-${action}`);
    try {
      const needsIdem = action === "confirm" || action === "dispatch";
      const headers: Record<string, string> = needsIdem
        ? { "Idempotency-Key": `to-${action}-${orderId}-${Date.now()}` }
        : {};
      const body =
        action === "dispatch"
          ? JSON.stringify({ dispatchMeta: { lrNumber, vehicleNo } })
          : action === "cancel"
          ? JSON.stringify({ reason: "Cancelled by wholesale operator" })
          : JSON.stringify({});

      const res = await apiFetch<{ order: TradeOrder; invoice?: { invoiceNumber: string } }>(
        `/pharmacy/trade-orders/${orderId}/${action}`,
        { method: "POST", headers, body }
      );
      setFeedback({
        type: "ok",
        msg:
          action === "dispatch" && res.invoice
            ? `Dispatched ${res.order.soNumber} — GST Invoice ${res.invoice.invoiceNumber} issued.`
            : `Order ${res.order.soNumber} updated to "${res.order.status}".`,
      });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["pharmacy-trade-orders"] }),
        queryClient.invalidateQueries({ queryKey: ["pharmacy-buyers"] }),
      ]);
    } catch (err: unknown) {
      setFeedback({ type: "err", msg: err instanceof Error ? err.message : `Failed to ${action} order` });
    } finally {
      setBusyId(null);
    }
  }

  async function handleRecordWholesalePayment(e: React.FormEvent) {
    e.preventDefault();
    if (!payingInvoice) return;
    setBusyId(`pay-${payingInvoice._id}`);
    setFeedback(null);
    try {
      const res = await apiFetch<{ message?: string }>(`/invoices/${payingInvoice._id}/payments`, {
        method: "POST",
        body: JSON.stringify({
          amount: Number(payAmount),
          paymentMode: payMode,
          transactionReference: payRef.trim(),
        }),
      });
      setFeedback({ type: "ok", msg: res.message || `Recorded payment for ${payingInvoice.invoiceNumber}` });
      setPayingInvoice(null);
      setPayAmount("");
      setPayRef("");
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["pharmacy-trade-orders"] }),
        queryClient.invalidateQueries({ queryKey: ["pharmacy-buyers"] }),
      ]);
    } catch (err: unknown) {
      setFeedback({ type: "err", msg: err instanceof Error ? err.message : "Failed to record wholesale payment" });
    } finally {
      setBusyId(null);
    }
  }

  async function handleCreatePriceRule(e: React.FormEvent) {
    e.preventDefault();
    setFeedback(null);
    if (!ruleName || !ruleProductId || (!ruleRateRupees && !ruleDiscountPct)) {
      setFeedback({ type: "err", msg: "Provide rule name, medicine, and either pack rate or % off MRP." });
      return;
    }

    setBusyId("create-rule");
    try {
      await apiFetch("/pharmacy/trade-pricing", {
        method: "POST",
        body: JSON.stringify({
          name: ruleName,
          scope: ruleScope,
          buyerId: ruleScope === "BUYER" ? ruleBuyerId : null,
          priceTier: ruleScope === "TIER" ? ruleTier : "STANDARD",
          productId: ruleProductId,
          minPacks: ruleMinPacks,
          rateExGstPaisePerPack: ruleRateRupees ? Math.round(Number(ruleRateRupees) * 100) : null,
          discountOffMrpPercent: ruleDiscountPct ? Number(ruleDiscountPct) : null,
        }),
      });
      setRuleName("");
      setRuleRateRupees("");
      setRuleDiscountPct("");
      setFeedback({ type: "ok", msg: "Wholesale trade pricing rule saved." });
      await queryClient.invalidateQueries({ queryKey: ["pharmacy-trade-pricing"] });
    } catch (err: unknown) {
      setFeedback({ type: "err", msg: err instanceof Error ? err.message : "Failed to save rule" });
    } finally {
      setBusyId(null);
    }
  }

  return (
    <ModuleGuard moduleId="trade-orders">
      <div className="space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h1 className="text-2xl font-bold text-slate-900 dark:text-white">
              Pharma Wholesale Trade Orders
            </h1>
            <p className="text-sm text-slate-500 dark:text-slate-400">
              Drug-licence verified B2B dispatch, box/pack tier pricing, FEFO batch reservation, and credit control.
            </p>
          </div>
          <div className="flex rounded-xl border border-slate-200 bg-white p-1 dark:border-slate-700 dark:bg-slate-800">
            {(["orders", "pricing", "buyers"] as const).map((tab) => (
              <button
                key={tab}
                type="button"
                onClick={() => setActiveTab(tab)}
                className={`rounded-lg px-3.5 py-1.5 text-sm font-medium capitalize transition ${
                  activeTab === tab
                    ? "bg-indigo-600 text-white"
                    : "text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-700"
                }`}
              >
                {tab === "orders" ? "Trade Orders" : tab === "pricing" ? "Trade Pricing Rules" : "B2B Buyers & Licences"}
              </button>
            ))}
          </div>
        </div>

        {feedback && (
          <div
            className={`rounded-xl border px-4 py-3 text-sm ${
              feedback.type === "ok"
                ? "border-emerald-200 bg-emerald-50 text-emerald-800"
                : "border-rose-200 bg-rose-50 text-rose-800"
            }`}
          >
            {feedback.msg}
          </div>
        )}

        {activeTab === "orders" && (
          <div className="grid grid-cols-1 gap-6 xl:grid-cols-12">
            {/* Builder */}
            <form
              onSubmit={handleCreateDraft}
              className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm xl:col-span-5 dark:border-slate-800 dark:bg-slate-900"
            >
              <h2 className="text-base font-semibold text-slate-900 dark:text-white">
                New Wholesale Trade Order
              </h2>

              <div className="space-y-2">
                <label className="block text-xs font-medium text-slate-600 dark:text-slate-300">
                  B2B Buyer / Chemist / Hospital
                </label>
                <select
                  value={selectedBuyerId}
                  onChange={(e) => setSelectedBuyerId(e.target.value)}
                  className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm dark:border-slate-700 dark:bg-slate-800"
                >
                  <option value="">Select verified buyer...</option>
                  {buyers.map((b) => (
                    <option key={b._id} value={b._id}>
                      {b.name} ({b.priceTier || "STANDARD"})
                    </option>
                  ))}
                </select>

                {selectedBuyer && (
                  <div className="flex flex-wrap items-center gap-2 rounded-xl bg-slate-50 p-2.5 text-xs dark:bg-slate-800/60">
                    <span className={`rounded-full px-2.5 py-0.5 font-medium ${selectedLicense.tone}`}>
                      {selectedLicense.label}
                    </span>
                    <span className="text-slate-600 dark:text-slate-300">
                      Tier: <strong>{selectedBuyer.priceTier || "STANDARD"}</strong>
                    </span>
                    <span className="text-slate-600 dark:text-slate-300">
                      Credit: ₹{(selectedBuyer.outstandingBalance || 0).toFixed(0)} / ₹
                      {(selectedBuyer.creditLimit || 0).toFixed(0)}
                    </span>
                    {selectedBuyer.isCreditBlocked && (
                      <span className="rounded-full bg-rose-100 px-2 py-0.5 font-semibold text-rose-800">
                        Credit Blocked
                      </span>
                    )}
                  </div>
                )}
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="mb-1 block text-xs font-medium text-slate-600 dark:text-slate-300">
                    Dispatch Branch / Warehouse
                  </label>
                  <select
                    value={selectedWarehouseId}
                    onChange={(e) => setSelectedWarehouseId(e.target.value)}
                    className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm dark:border-slate-700 dark:bg-slate-800"
                  >
                    <option value="">Any Active Warehouse</option>
                    {warehouses.map((w) => (
                      <option key={w._id} value={w._id}>
                        {w.name} {w.code ? `(${w.code})` : ""}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="mb-1 block text-xs font-medium text-slate-600 dark:text-slate-300">
                    Payment Terms
                  </label>
                  <select
                    value={paymentMode}
                    onChange={(e) => setPaymentMode(e.target.value as "CREDIT" | "ADVANCE" | "COD")}
                    className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm dark:border-slate-700 dark:bg-slate-800"
                  >
                    <option value="CREDIT">Credit Ledger</option>
                    <option value="ADVANCE">Advance Paid</option>
                    <option value="COD">Cash on Delivery</option>
                  </select>
                </div>
              </div>

              <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300">
                <input
                  type="checkbox"
                  checked={isInterState}
                  onChange={(e) => setIsInterState(e.target.checked)}
                />
                Inter-state supply (apply IGST instead of CGST + SGST)
              </label>

              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-slate-600 dark:text-slate-300">Order Lines</span>
                  <button
                    type="button"
                    onClick={() =>
                      setDraftLines((prev) => [...prev, { productId: "", dispenseMode: "BOX", quantity: 1 }])
                    }
                    className="text-xs font-medium text-indigo-600 hover:underline"
                  >
                    + Add Medicine Line
                  </button>
                </div>

                {draftLines.map((line, idx) => (
                  <div key={idx} className="grid grid-cols-12 gap-2">
                    <select
                      value={line.productId}
                      onChange={(e) => {
                        const next = [...draftLines];
                        next[idx].productId = e.target.value;
                        setDraftLines(next);
                      }}
                      className="col-span-6 rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-800"
                    >
                      <option value="">Medicine...</option>
                      {products.map((p) => (
                        <option key={p._id} value={p._id}>
                          {p.name}
                        </option>
                      ))}
                    </select>

                    <select
                      value={line.dispenseMode}
                      onChange={(e) => {
                        const next = [...draftLines];
                        next[idx].dispenseMode = e.target.value as "BOX" | "PACK";
                        setDraftLines(next);
                      }}
                      className="col-span-3 rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-800"
                    >
                      <option value="BOX">BOX</option>
                      <option value="PACK">PACK</option>
                    </select>

                    <input
                      type="number"
                      min={1}
                      value={line.quantity}
                      onChange={(e) => {
                        const next = [...draftLines];
                        next[idx].quantity = Math.max(1, Number(e.target.value) || 1);
                        setDraftLines(next);
                      }}
                      className="col-span-3 rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-800"
                    />
                  </div>
                ))}
              </div>

              <button
                type="submit"
                disabled={busyId === "create-draft"}
                className="w-full rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
              >
                {busyId === "create-draft" ? "Validating Licence & Pricing..." : "Create Draft Trade Order"}
              </button>
            </form>

            {/* Pipeline */}
            <div className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm xl:col-span-7 dark:border-slate-800 dark:bg-slate-900">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-base font-semibold text-slate-900 dark:text-white">
                  Wholesale Order Pipeline ({orders.length})
                </h2>
                <div className="flex gap-2">
                  <input
                    type="text"
                    placeholder="LR / Waybill #"
                    value={lrNumber}
                    onChange={(e) => setLrNumber(e.target.value)}
                    className="w-28 rounded-lg border border-slate-300 px-2.5 py-1 text-xs dark:border-slate-700 dark:bg-slate-800"
                  />
                  <input
                    type="text"
                    placeholder="Vehicle #"
                    value={vehicleNo}
                    onChange={(e) => setVehicleNo(e.target.value)}
                    className="w-28 rounded-lg border border-slate-300 px-2.5 py-1 text-xs dark:border-slate-700 dark:bg-slate-800"
                  />
                </div>
              </div>

              {loadingOrders ? (
                <p className="text-sm text-slate-500">Loading wholesale trade orders...</p>
              ) : orders.length === 0 ? (
                <p className="rounded-xl border border-dashed border-slate-200 p-6 text-center text-sm text-slate-500">
                  No wholesale trade orders yet. Create a draft trade order on the left to test FEFO batch allocation and GST dispatch.
                </p>
              ) : (
                <div className="space-y-3">
                  {orders.map((ord) => (
                    <div
                      key={ord._id}
                      className="rounded-xl border border-slate-200 p-4 dark:border-slate-800"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <div className="flex items-center gap-2">
                            <span className="font-semibold text-slate-900 dark:text-white">{ord.soNumber}</span>
                            <span className="rounded-full bg-slate-100 px-2.5 py-0.5 text-xs font-medium uppercase text-slate-700 dark:bg-slate-800 dark:text-slate-300">
                              {ord.status}
                            </span>
                            <span className="rounded-full bg-indigo-50 px-2.5 py-0.5 text-xs font-medium text-indigo-700">
                              {ord.paymentMode}
                            </span>
                            {ord.linkedInvoiceId && (
                              <span className="rounded-full bg-emerald-50 px-2.5 py-0.5 text-xs font-medium text-emerald-700">
                                {ord.linkedInvoiceId.invoiceNumber}
                              </span>
                            )}
                          </div>
                          <p className="mt-1 text-xs text-slate-500">
                            Buyer: <strong>{ord.companyId?.name || "N/A"}</strong> · Tier:{" "}
                            {ord.priceTierApplied || "STANDARD"} · Tax{" "}
                            {formatINR(ord.totalsPaise?.totalTaxPaise || 0)} · Total{" "}
                            <strong>{formatINR(ord.totalsPaise?.grandTotalPaise || 0)}</strong>
                          </p>
                        </div>

                        <div className="flex flex-wrap gap-1.5">
                          {ord.status === "draft" && (
                            <button
                              type="button"
                              disabled={busyId === `${ord._id}-confirm`}
                              onClick={() => runOrderAction(ord._id, "confirm")}
                              className="rounded-lg bg-indigo-600 px-2.5 py-1 text-xs font-semibold text-white hover:bg-indigo-500"
                            >
                              Confirm & Reserve FEFO
                            </button>
                          )}
                          {ord.status === "confirmed" && (
                            <button
                              type="button"
                              disabled={busyId === `${ord._id}-pick`}
                              onClick={() => runOrderAction(ord._id, "pick")}
                              className="rounded-lg bg-amber-600 px-2.5 py-1 text-xs font-semibold text-white hover:bg-amber-500"
                            >
                              Verify Pick
                            </button>
                          )}
                          {["confirmed", "picking"].includes(ord.status) && (
                            <button
                              type="button"
                              disabled={busyId === `${ord._id}-dispatch`}
                              onClick={() => runOrderAction(ord._id, "dispatch")}
                              className="rounded-lg bg-emerald-600 px-2.5 py-1 text-xs font-semibold text-white hover:bg-emerald-500"
                            >
                              Dispatch & Invoice
                            </button>
                          )}
                          {!["dispatched", "delivered", "cancelled"].includes(ord.status) && (
                            <button
                              type="button"
                              disabled={busyId === `${ord._id}-cancel`}
                              onClick={() => runOrderAction(ord._id, "cancel")}
                              className="rounded-lg border border-rose-300 px-2.5 py-1 text-xs font-semibold text-rose-700 hover:bg-rose-50"
                            >
                              Cancel
                            </button>
                          )}
                          {ord.linkedInvoiceId && (
                            <button
                              type="button"
                              onClick={() =>
                                downloadAuthenticatedPdf(
                                  `/pharmacy/invoices/${ord.linkedInvoiceId!._id}/pdf?format=a4`,
                                  `${ord.linkedInvoiceId!.invoiceNumber}.pdf`
                                ).catch(() => {})
                              }
                              className="rounded-lg border border-slate-300 px-2.5 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200"
                            >
                              GST Invoice PDF
                            </button>
                          )}
                          {ord.linkedInvoiceId &&
                            (ord.linkedInvoiceId.financialSummary?.amountDue ?? 0) > 0 && (
                              <button
                                type="button"
                                onClick={() => {
                                  const due = ord.linkedInvoiceId!.financialSummary?.amountDue || 0;
                                  setPayingInvoice({
                                    _id: ord.linkedInvoiceId!._id,
                                    invoiceNumber: ord.linkedInvoiceId!.invoiceNumber,
                                    amountDue: due,
                                  });
                                  setPayAmount(String(due));
                                }}
                                className="rounded-lg bg-sky-600 px-2.5 py-1 text-xs font-semibold text-white hover:bg-sky-500"
                              >
                                Record Payment (Due ₹{(ord.linkedInvoiceId.financialSummary?.amountDue ?? 0).toFixed(2)})
                              </button>
                            )}
                        </div>
                      </div>

                      <div className="mt-2.5 space-y-1 border-t border-slate-100 pt-2 text-xs text-slate-600 dark:border-slate-800 dark:text-slate-400">
                        {ord.items.map((it) => (
                          <div key={it._id} className="flex flex-wrap items-center justify-between gap-2">
                            <span>
                              {typeof it.productId === "object" ? it.productId?.name : "Medicine"} —{" "}
                              {it.quantity} {it.dispenseMode} ({it.baseUnitsOrdered} base units) ·{" "}
                              <span className="text-slate-400">{it.pricingRuleApplied}</span>
                            </span>
                            <span>
                              {it.lotAllocations && it.lotAllocations.length > 0
                                ? it.lotAllocations.map((a) => `${a.lotNumber} (${a.baseUnits}u)`).join(", ")
                                : "Unreserved"}{" "}
                              · <strong>{formatINR(it.lineTotalPaise)}</strong>
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {payingInvoice && (
                <form
                  onSubmit={handleRecordWholesalePayment}
                  className="mt-4 grid grid-cols-1 gap-3 rounded-xl border border-sky-200 bg-sky-50/50 p-4 sm:grid-cols-4 dark:border-sky-900/50 dark:bg-slate-800/70"
                >
                  <div className="sm:col-span-4 flex items-center justify-between">
                    <span className="text-xs font-semibold text-slate-900 dark:text-white">
                      Record Payment for {payingInvoice.invoiceNumber} (Due: ₹{payingInvoice.amountDue.toFixed(2)})
                    </span>
                    <button type="button" onClick={() => setPayingInvoice(null)} className="text-xs text-slate-500">
                      Close
                    </button>
                  </div>
                  <input
                    type="number"
                    step="0.01"
                    min="0.01"
                    max={payingInvoice.amountDue}
                    required
                    value={payAmount}
                    onChange={(e) => setPayAmount(e.target.value)}
                    placeholder="Amount ₹"
                    className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-900"
                  />
                  <select
                    value={payMode}
                    onChange={(e) => setPayMode(e.target.value as "BANK_TRANSFER" | "UPI" | "CHEQUE" | "CASH")}
                    className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-900"
                  >
                    <option value="BANK_TRANSFER">NEFT / RTGS</option>
                    <option value="UPI">UPI</option>
                    <option value="CHEQUE">Cheque</option>
                    <option value="CASH">Cash</option>
                  </select>
                  <input
                    type="text"
                    value={payRef}
                    onChange={(e) => setPayRef(e.target.value)}
                    placeholder="UTR / Cheque Ref"
                    className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-900"
                  />
                  <button
                    type="submit"
                    disabled={busyId === `pay-${payingInvoice._id}`}
                    className="rounded-lg bg-sky-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-sky-500"
                  >
                    Save Payment
                  </button>
                </form>
              )}
            </div>
          </div>
        )}

        {activeTab === "pricing" && (
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
            <form
              onSubmit={handleCreatePriceRule}
              className="space-y-3 rounded-2xl border border-slate-200 bg-white p-5 lg:col-span-5 dark:border-slate-800 dark:bg-slate-900"
            >
              <h2 className="text-base font-semibold text-slate-900 dark:text-white">
                Add Buyer / Tier / Volume Trade Price Rule
              </h2>
              <input
                type="text"
                placeholder="Rule name (e.g. Hospital 50-Pack Slab)"
                value={ruleName}
                onChange={(e) => setRuleName(e.target.value)}
                className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm dark:border-slate-700 dark:bg-slate-800"
              />
              <div className="grid grid-cols-2 gap-3">
                <select
                  value={ruleScope}
                  onChange={(e) => setRuleScope(e.target.value as "TIER" | "BUYER")}
                  className="rounded-xl border border-slate-300 px-3 py-2 text-sm dark:border-slate-700 dark:bg-slate-800"
                >
                  <option value="TIER">Price Tier Rule</option>
                  <option value="BUYER">Specific Buyer Contract</option>
                </select>
                {ruleScope === "TIER" ? (
                  <select
                    value={ruleTier}
                    onChange={(e) => setRuleTier(e.target.value)}
                    className="rounded-xl border border-slate-300 px-3 py-2 text-sm dark:border-slate-700 dark:bg-slate-800"
                  >
                    <option value="STANDARD">STANDARD</option>
                    <option value="WHOLESALE_A">WHOLESALE_A</option>
                    <option value="WHOLESALE_B">WHOLESALE_B</option>
                    <option value="HOSPITAL">HOSPITAL</option>
                    <option value="INSTITUTION">INSTITUTION</option>
                  </select>
                ) : (
                  <select
                    value={ruleBuyerId}
                    onChange={(e) => setRuleBuyerId(e.target.value)}
                    className="rounded-xl border border-slate-300 px-3 py-2 text-sm dark:border-slate-700 dark:bg-slate-800"
                  >
                    <option value="">Select Buyer...</option>
                    {buyers.map((b) => (
                      <option key={b._id} value={b._id}>
                        {b.name}
                      </option>
                    ))}
                  </select>
                )}
              </div>
              <select
                value={ruleProductId}
                onChange={(e) => setRuleProductId(e.target.value)}
                className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm dark:border-slate-700 dark:bg-slate-800"
              >
                <option value="">Select Medicine...</option>
                {products.map((p) => (
                  <option key={p._id} value={p._id}>
                    {p.name}
                  </option>
                ))}
              </select>
              <div className="grid grid-cols-3 gap-2">
                <div>
                  <label className="mb-1 block text-xs text-slate-500">Min Packs</label>
                  <input
                    type="number"
                    min={1}
                    value={ruleMinPacks}
                    onChange={(e) => setRuleMinPacks(Math.max(1, Number(e.target.value) || 1))}
                    className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm dark:border-slate-700 dark:bg-slate-800"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs text-slate-500">Ex-GST Rate ₹/Pack</label>
                  <input
                    type="number"
                    step="0.01"
                    placeholder="e.g. 82.50"
                    value={ruleRateRupees}
                    onChange={(e) => setRuleRateRupees(e.target.value)}
                    className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm dark:border-slate-700 dark:bg-slate-800"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs text-slate-500">Or % Off MRP</label>
                  <input
                    type="number"
                    step="0.1"
                    placeholder="e.g. 22"
                    value={ruleDiscountPct}
                    onChange={(e) => setRuleDiscountPct(e.target.value)}
                    className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm dark:border-slate-700 dark:bg-slate-800"
                  />
                </div>
              </div>
              <button
                type="submit"
                disabled={busyId === "create-rule"}
                className="w-full rounded-xl bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-500"
              >
                Save Pricing Rule
              </button>
            </form>

            <div className="rounded-2xl border border-slate-200 bg-white p-5 lg:col-span-7 dark:border-slate-800 dark:bg-slate-900">
              <h2 className="mb-3 text-base font-semibold text-slate-900 dark:text-white">
                Active Trade Pricing Rules ({rules.length})
              </h2>
              <div className="space-y-2 text-xs">
                {rules.map((r) => (
                  <div
                    key={r._id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 p-3 dark:border-slate-800"
                  >
                    <div>
                      <span className="font-semibold text-slate-900 dark:text-white">{r.name}</span>{" "}
                      <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] dark:bg-slate-800">
                        {r.scope === "BUYER" ? `Buyer: ${r.buyerId?.name || "?"}` : `Tier: ${r.priceTier}`}
                      </span>
                      <p className="text-slate-500">
                        {r.productId?.name || "Medicine"} · Min {r.minPacks} packs
                      </p>
                    </div>
                    <div className="font-semibold text-indigo-700 dark:text-indigo-400">
                      {r.rateExGstPaisePerPack != null
                        ? `${formatINR(r.rateExGstPaisePerPack)} / pack ex-GST`
                        : `${r.discountOffMrpPercent}% off MRP`}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}

        {activeTab === "buyers" && (
          <div className="rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
            <h2 className="mb-4 text-base font-semibold text-slate-900 dark:text-white">
              Wholesale Buyer Accounts, Drug Licences & Credit Exposure
            </h2>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-200 text-slate-500 dark:border-slate-800">
                  <tr>
                    <th className="py-2 pr-4">Buyer</th>
                    <th className="py-2 pr-4">Tier</th>
                    <th className="py-2 pr-4">Drug Licence</th>
                    <th className="py-2 pr-4">Expiry</th>
                    <th className="py-2 pr-4">Outstanding / Credit Limit</th>
                    <th className="py-2 pr-4">Status</th>
                    <th className="py-2 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {buyers.map((b) => {
                    const badge = getLicenseBadge(b);
                    return (
                      <tr key={b._id}>
                        <td className="py-2.5 pr-4 font-medium text-slate-900 dark:text-white">{b.name}</td>
                        <td className="py-2.5 pr-4">{b.priceTier || "STANDARD"}</td>
                        <td className="py-2.5 pr-4">
                          <span className={`rounded-full px-2 py-0.5 font-medium ${badge.tone}`}>{badge.label}</span>
                        </td>
                        <td className="py-2.5 pr-4">
                          {b.complianceProfile?.drugLicenseExpiry
                            ? new Date(b.complianceProfile.drugLicenseExpiry).toLocaleDateString()
                            : "—"}
                        </td>
                        <td className="py-2.5 pr-4">
                          ₹{(b.outstandingBalance || 0).toFixed(2)} / ₹{(b.creditLimit || 0).toFixed(2)}
                        </td>
                        <td className="py-2.5 pr-4">
                          {b.isCreditBlocked ? (
                            <span className="font-semibold text-rose-600">Blocked</span>
                          ) : (
                            <span className="font-semibold text-emerald-600">Approved</span>
                          )}
                        </td>
                        <td className="py-2.5 text-right">
                          <button
                            type="button"
                            onClick={() => openBuyerEditor(b)}
                            className="rounded-lg border border-slate-300 px-2 py-1 text-[11px] font-medium hover:bg-slate-100 dark:border-slate-700 dark:hover:bg-slate-800"
                          >
                            Edit Licence / Credit
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {editingBuyer && (
              <form
                onSubmit={saveBuyerCompliance}
                className="mt-5 grid grid-cols-1 gap-3 rounded-xl border border-indigo-200 bg-indigo-50/40 p-4 sm:grid-cols-5 dark:border-indigo-900/50 dark:bg-slate-800/60"
              >
                <div className="sm:col-span-5 flex items-center justify-between">
                  <h3 className="text-sm font-semibold text-slate-900 dark:text-white">
                    Compliance & Credit Profile: {editingBuyer.name}
                  </h3>
                  <button
                    type="button"
                    onClick={() => setEditingBuyer(null)}
                    className="text-xs text-slate-500 hover:underline"
                  >
                    Close
                  </button>
                </div>
                <div>
                  <label className="mb-1 block text-xs text-slate-600 dark:text-slate-300">Drug Licence No.</label>
                  <input
                    type="text"
                    value={editDlNo}
                    onChange={(e) => setEditDlNo(e.target.value)}
                    placeholder="MH-MZ1-123456"
                    className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-900"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs text-slate-600 dark:text-slate-300">Licence Expiry</label>
                  <input
                    type="date"
                    value={editDlExpiry}
                    onChange={(e) => setEditDlExpiry(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-900"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs text-slate-600 dark:text-slate-300">Price Tier</label>
                  <select
                    value={editTier}
                    onChange={(e) => setEditTier(e.target.value as NonNullable<BuyerCompany["priceTier"]>)}
                    className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-900"
                  >
                    <option value="STANDARD">STANDARD</option>
                    <option value="WHOLESALE_A">WHOLESALE_A</option>
                    <option value="WHOLESALE_B">WHOLESALE_B</option>
                    <option value="HOSPITAL">HOSPITAL</option>
                    <option value="INSTITUTION">INSTITUTION</option>
                  </select>
                </div>
                <div>
                  <label className="mb-1 block text-xs text-slate-600 dark:text-slate-300">Credit Limit (₹)</label>
                  <input
                    type="number"
                    min={0}
                    value={editCreditLimit}
                    onChange={(e) => setEditCreditLimit(Math.max(0, Number(e.target.value) || 0))}
                    className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-900"
                  />
                </div>
                <div className="flex flex-col justify-between gap-2">
                  <label className="flex items-center gap-2 pt-5 text-xs text-slate-700 dark:text-slate-300">
                    <input
                      type="checkbox"
                      checked={editBlocked}
                      onChange={(e) => setEditBlocked(e.target.checked)}
                    />
                    Credit Blocked
                  </label>
                  <button
                    type="submit"
                    disabled={busyId === "save-buyer"}
                    className="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-500"
                  >
                    Save Compliance
                  </button>
                </div>
              </form>
            )}
          </div>
        )}
      </div>
    </ModuleGuard>
  );
}
