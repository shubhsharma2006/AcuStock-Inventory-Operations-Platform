"use client";

import { useMyModules } from "@/hooks/use-module-permission";
import { useEffect, useRef, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiFetch } from "@/lib/api";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { Portal } from "@/components/ui/portal";
import { StockTransferReceiveModal } from "@/components/stock-transfer-receive-modal";
import { CarrierRateComparator } from "@/components/CarrierRateComparator";

interface WarehouseRef {
  _id: string;
  name: string;
  code: string;
  address?: {
    zipCode?: string;
    city?: string;
  };
}

interface TransferItem {
  _id?: string;
  product: {
    _id: string;
    name: string;
    sku?: string;
    uom?: string;
  };
  quantity: number;
  serialNumbers?: string[];
  receivedQuantity?: number;
  shortageQuantity?: number;
  receivedSerials?: string[];
  resolutions?: { requestId: string; outcome: string; quantity: number; serials: string[]; reason: string }[];
  discrepancyNotes?: string;
}

interface StockTransfer {
  _id: string;
  transferNumber: string;
  fromWarehouse: WarehouseRef;
  toWarehouse: WarehouseRef;
  status: "DRAFT" | "APPROVED" | "IN_TRANSIT" | "RECEIVED" | "CANCELLED";
  items: TransferItem[];
  requestedBy: { name: string; email: string };
  transporterId?: { _id: string; name: string; code: string; trackingUrlPattern?: string };
  trackingNumber?: string;
  estimatedArrival?: string;
  receiptNotes?: string;
  notes?: string;
  createdAt: string;
}

interface ProductOption {
  _id: string;
  name: string;
  sku?: string;
  uom?: string;
  currentStock?: number;
}

const STATUS_CONFIG: Record<string, { label: string; color: string; bg: string }> = {
  DRAFT: { label: "Draft Request", color: "text-slate-300", bg: "bg-slate-700/30 border-slate-600/40" },
  APPROVED: { label: "Approved", color: "text-sky-300", bg: "bg-sky-500/20 border-sky-500/30" },
  IN_TRANSIT: { label: "In transit", color: "text-amber-300", bg: "bg-amber-500/20 border-amber-500/30" },
  RECEIVED: { label: "Received", color: "text-emerald-300", bg: "bg-emerald-500/20 border-emerald-500/30" },
  CANCELLED: { label: "Cancelled", color: "text-rose-300", bg: "bg-rose-500/20 border-rose-500/30" },
};

function ShortageResolution({ transferId, line }: { transferId: string; line: TransferItem }) {
  const client = useQueryClient();
  const generateId = () => (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `req-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`);
  const [requestId, setRequestId] = useState(generateId);
  const [selected, setSelected] = useState<string[]>([]);
  const history = line.resolutions ?? [];
  const remaining = (line.shortageQuantity ?? 0) - history.reduce((sum, event) => sum + event.quantity, 0);
  const accounted = new Set([...(line.receivedSerials ?? []), ...history.flatMap(event => event.serials)]);
  const available = (line.serialNumbers ?? []).filter(serial => !accounted.has(serial));
  const mutation = useMutation({
    mutationFn: (body: object) => apiFetch('/stock-transfers/' + transferId + '/shortages', {
      method: 'POST', body: JSON.stringify(body)
    }),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ['stock-transfers'] });
      setSelected([]);
      setRequestId(generateId());
    }
  });
  return <details className="rounded-lg border border-amber-500/40 p-2 text-xs">
    <summary className="cursor-pointer">{line.product?.name} · {remaining} outstanding</summary>
    {history.map(event => <p key={event.requestId}>{event.outcome} · {event.quantity} · {event.reason}</p>)}
    {remaining > 0 && <form className="mt-2 grid gap-2" onSubmit={event => {
      event.preventDefault();
      const fields = new FormData(event.currentTarget);
      mutation.mutate({
        lineId: line._id,
        requestId,
        outcome: String(fields.get('outcome') || 'ARRIVED'),
        reason: String(fields.get('reason') || ''),
        quantity: available.length ? selected.length : Number(fields.get('quantity')),
        serials: selected
      });
    }}>
      <select aria-label="Resolution outcome" name="outcome" className="bg-slate-900">
        <option value="ARRIVED">Arrived at destination</option><option value="AT_SOURCE">Found at source</option>
        <option value="LOST">Lost in transit</option>
      </select>
      {available.length ? available.map(serial => <label key={serial}>
        <input type="checkbox" checked={selected.includes(serial)} onChange={event =>
          setSelected(event.target.checked ? [...selected, serial] : selected.filter(value => value !== serial))} /> {serial}
      </label>) : <input aria-label="Quantity to resolve" name="quantity" type="number" min="0" step="any" max={remaining} defaultValue={remaining} required />}
      <input name="reason" aria-label="Resolution reason" placeholder="Reason" maxLength={500} required />
      <button disabled={mutation.isPending || (available.length > 0 && !selected.length)}>Record resolution</button>
      {mutation.error && <p role="alert">{mutation.error.message}</p>}
    </form>}
  </details>;
}

export default function StockTransfersPage() {
  const { canAct } = useMyModules();
  const queryClient = useQueryClient();
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [selectedTransferForShip, setSelectedTransferForShip] = useState<StockTransfer | null>(null);
  const [selectedTransferForReceive, setSelectedTransferForReceive] = useState<StockTransfer | null>(null);
  const [statusFilter, setStatusFilter] = useState<string>("");

  const { data, isLoading, error } = useQuery<{ transfers: StockTransfer[]; total: number }>({
    queryKey: ["stock-transfers", statusFilter],
    queryFn: () => apiFetch(`/stock-transfers${statusFilter ? `?status=${statusFilter}` : ""}`),
  });

  const transfers = data?.transfers || [];

  const [cancelTarget, setCancelTarget] = useState<StockTransfer | null>(null);
  const [notice, setNotice] = useState("");

  function completed(message: string) {
    setNotice(message);
    return queryClient.invalidateQueries({ queryKey: ["stock-transfers"] });
  }

  const approveMutation = useMutation({
    mutationFn: (id: string) => apiFetch<{ transfer: StockTransfer }>(`/stock-transfers/${id}/approve`, { method: "PUT" }),
    onSuccess: ({ transfer }) => completed(`${transfer.transferNumber} approved.`),
  });

  const shipMutation = useMutation({
    mutationFn: ({ id, data }: { id: string; data: object }) =>
      apiFetch<{ transfer: StockTransfer }>(`/stock-transfers/${id}/ship`, { method: "PUT", body: JSON.stringify(data) }),
    onSuccess: ({ transfer }) => {
      setSelectedTransferForShip(null);
      return completed(`${transfer.transferNumber} dispatched.`);
    },
  });

  const receiveMutation = useMutation({
    mutationFn: ({ id, payload }: { id: string; payload: object }) =>
      apiFetch<{ transfer: StockTransfer }>(`/stock-transfers/${id}/receive`, { method: "PUT", body: JSON.stringify(payload) }),
    onSuccess: ({ transfer }) => {
      setSelectedTransferForReceive(null);
      const shortage = transfer.items.reduce((sum, line) => sum + (line.shortageQuantity ?? 0), 0);
      return completed(`${transfer.transferNumber} received.${shortage ? ` Shortage recorded: ${shortage} units.` : ""}`);
    },
  });

  const cancelMutation = useMutation({
    mutationFn: ({ id, reason }: { id: string; reason: string }) =>
      apiFetch<{ transfer: StockTransfer }>(`/stock-transfers/${id}/cancel`, { method: "PUT", body: JSON.stringify({ reason }) }),
    onSuccess: ({ transfer }) => {
      setCancelTarget(null);
      return completed(`${transfer.transferNumber} cancelled.`);
    },
  });

  return (
    <div className="space-y-6 p-4 sm:p-6 lg:p-8">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-white">Stock transfers</h1>
        </div>

        <div className="flex items-center gap-3">
          <select
            aria-label="Filter transfers by status"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="rounded-2xl border border-white/10 bg-slate-900 px-3 py-2 text-xs text-white outline-none focus:border-amber-400"
          >
            <option value="">All Statuses</option>
            <option value="DRAFT">Draft</option>
            <option value="APPROVED">Approved</option>
            <option value="IN_TRANSIT">In Transit</option>
            <option value="RECEIVED">Received</option>
            <option value="CANCELLED">Cancelled</option>
          </select>

          <button
            id="new-transfer-btn"
            type="button"
            disabled={!canAct("inventory.transfer.create")} onClick={() => setShowCreateModal(true)}
            className="inline-flex items-center gap-2 rounded-2xl bg-amber-400 px-4 py-2 text-sm font-semibold text-slate-950 shadow-lg shadow-amber-400/20 transition hover:bg-amber-300"
          >
            <span>+ New Transfer</span>
          </button>
        </div>
      </div>

      <div role="status" className="text-sm text-emerald-300 empty:hidden">{notice}</div>
      {isLoading ? <div className="text-slate-400">Loading stock transfers…</div> : null}
      {error ? (
        <div className="rounded-2xl border border-rose-500/20 bg-rose-500/10 p-4 text-sm text-rose-300">
          {error instanceof Error ? error.message : "Failed to load transfers"}
        </div>
      ) : null}

      {!isLoading && !error ? (
        <div className="overflow-x-auto rounded-[1.75rem] border border-white/10 bg-slate-900/40 backdrop-blur-xl">
          <table className="min-w-full divide-y divide-white/10 text-left text-sm">
            <thead className="bg-slate-950/60 text-xs font-semibold text-slate-400">
              <tr>
                <th className="px-5 py-4">Transfer #</th>
                <th className="px-5 py-4">Movement Route</th>
                <th className="px-5 py-4">Items & Quantities</th>
                <th className="px-5 py-4">Status</th>
                <th className="px-5 py-4">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/5">
              {transfers.map((trf) => {
                const conf = STATUS_CONFIG[trf.status] || STATUS_CONFIG.DRAFT;
                const totalUnits = trf.items.reduce((sum, it) => sum + (it.quantity || 0), 0);

                return (
                  <tr key={trf._id} className="hover:bg-white/[0.02]">
                    <td className="px-5 py-4">
                      <div className="font-mono text-sm font-bold text-amber-300">{trf.transferNumber}</div>
                      <div className="text-xs text-slate-500 mt-0.5">
                        {new Date(trf.createdAt).toLocaleDateString()}
                      </div>
                    </td>

                    <td className="px-5 py-4">
                      <div className="flex items-center gap-2">
                        <span className="font-medium text-white">{trf.fromWarehouse?.name}</span>
                        <span className="text-slate-500">→</span>
                        <span className="font-medium text-white">{trf.toWarehouse?.name}</span>
                      </div>
                      <div className="font-mono text-xs text-slate-500 mt-0.5">
                        {trf.fromWarehouse?.code} → {trf.toWarehouse?.code}
                      </div>
                    </td>

                    <td className="px-5 py-4">
                      <div className="font-medium text-white">
                        {totalUnits} units ({trf.items.length} product{trf.items.length > 1 ? "s" : ""})
                      </div>
                      <div className="text-xs text-slate-400 truncate max-w-xs mt-0.5">
                        {trf.items.map((it) => `${it.product?.name || "Product"} (${it.quantity})`).join(", ")}
                      </div>
                    </td>

                    <td className="px-5 py-4">
                      <span className={`inline-block rounded-full border px-3 py-1 text-xs font-semibold ${conf.color} ${conf.bg}`}>
                        {conf.label}
                      </span>
                      {trf.trackingNumber ? (
                        <div className="mt-1 flex items-center gap-1.5 text-xs text-slate-400">
                          <span>🚚 {trf.transporterId?.name || "Carrier"}:</span>
                          {trf.transporterId?.trackingUrlPattern ? (
                            <a
                              href={trf.transporterId.trackingUrlPattern.replace(/\{awb\}|\{trackingNumber\}|\{tracking_number\}/gi, trf.trackingNumber)}
                              target="_blank"
                              rel="noreferrer"
                              className="font-mono font-semibold text-amber-400 underline hover:text-amber-300"
                            >
                              {trf.trackingNumber} ↗
                            </a>
                          ) : (
                            <span className="font-mono font-semibold text-white">{trf.trackingNumber}</span>
                          )}
                        </div>
                      ) : null}
                    </td>

                    <td className="px-5 py-4">
                      <div className="flex items-center gap-2">
                        {canAct("inventory.transfer.approve") && trf.status === "RECEIVED" && trf.items.filter(line => Boolean(line._id && (line.shortageQuantity ?? 0) > 0)).map(line =>
                          <ShortageResolution key={line._id} line={line} transferId={trf._id} />
                        )}
                        {canAct("inventory.transfer.approve") && trf.status === "DRAFT" ? (
                          <button
                            type="button"
                            onClick={() => { setNotice(""); approveMutation.mutate(trf._id); }}
                            disabled={approveMutation.isPending}
                            className="rounded-xl bg-sky-500/20 px-3 py-1 text-xs font-semibold text-sky-300 hover:bg-sky-500/30 transition"
                          >
                            {approveMutation.isPending && approveMutation.variables === trf._id ? "Approving…" : "Approve"}
                          </button>
                        ) : null}

                        {approveMutation.error && approveMutation.variables === trf._id && <p role="alert" className="text-xs text-rose-300">{approveMutation.error.message}</p>}

                        {canAct("inventory.transfer.dispatch") && trf.status === "APPROVED" ? (
                          <button
                            type="button"
                            onClick={() => { setNotice(""); shipMutation.reset(); setSelectedTransferForShip(trf); }}
                            disabled={shipMutation.isPending}
                            className="rounded-xl bg-amber-500/20 px-3 py-1 text-xs font-semibold text-amber-300 hover:bg-amber-500/30 transition"
                          >
                            Dispatch
                          </button>
                        ) : null}

                        {canAct("inventory.transfer.receive") && trf.status === "IN_TRANSIT" ? (
                          <button
                            type="button"
                            onClick={() => { setNotice(""); receiveMutation.reset(); setSelectedTransferForReceive(trf); }}
                            className="rounded-xl bg-emerald-500/20 px-3 py-1 text-xs font-semibold text-emerald-300 hover:bg-emerald-500/30 transition flex items-center gap-1"
                          >
                            Receive stock
                          </button>
                        ) : null}

                        {canAct("inventory.transfer.approve") && trf.status !== "RECEIVED" && trf.status !== "CANCELLED" ? (
                          <button
                            type="button"
                            onClick={() => { setNotice(""); cancelMutation.reset(); setCancelTarget(trf); }}
                            disabled={cancelMutation.isPending}
                            className="rounded-xl px-2.5 py-1 text-xs text-rose-400 hover:bg-rose-500/20 transition"
                          >
                            Cancel
                          </button>
                        ) : null}
                      </div>
                    </td>
                  </tr>
                );
              })}

              {transfers.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-5 py-12 text-center text-slate-400">
                    {statusFilter ? "No transfers match this status." : "No stock transfers yet."}
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      ) : null}

      {cancelTarget && <CancelTransferDialog transfer={cancelTarget} pending={cancelMutation.isPending}
        error={cancelMutation.error?.message} onClose={() => setCancelTarget(null)}
        onConfirm={reason => cancelMutation.mutate({ id: cancelTarget._id, reason })} />}

      {/* New Transfer Modal */}
      {showCreateModal ? (
        <CreateTransferModal
          onClose={() => setShowCreateModal(false)}
          onCreated={() => queryClient.invalidateQueries({ queryKey: ["stock-transfers"] })}
        />
      ) : null}

      {/* Dispatch Logistics Modal */}
      {selectedTransferForShip ? (
        <ShipDispatchModal
          transfer={selectedTransferForShip}
          error={shipMutation.error?.message}
          isPending={shipMutation.isPending}
          onClose={() => setSelectedTransferForShip(null)}
          onConfirm={(dispatchData) =>
            shipMutation.mutate({ id: selectedTransferForShip._id, data: dispatchData })
          }
        />
      ) : null}

      {/* Verified Receive & Shortage Modal */}
      {selectedTransferForReceive ? (
        <StockTransferReceiveModal
          transfer={selectedTransferForReceive as any}
          error={receiveMutation.error?.message}
          isLoading={receiveMutation.isPending}
          onClose={() => setSelectedTransferForReceive(null)}
          onConfirm={(payload) =>
            receiveMutation.mutate({
              id: selectedTransferForReceive._id,
              payload,
            })
          }
        />
      ) : null}
    </div>
  );
}

function CreateTransferModal({ onClose, onCreated }: { onClose: () => void; onCreated: () => void }) {
  const queryClient = useQueryClient();
  const [fromWarehouse, setFromWarehouse] = useState("");
  const [toWarehouse, setToWarehouse] = useState("");
  const [items, setItems] = useState<{ productId: string; quantity: number; lotId?: string }[]>([
    { productId: "", quantity: 1, lotId: "" }
  ]);

  const { data: lotSummaryData } = useQuery({
    queryKey: ["transfer-source-lots", fromWarehouse],
    queryFn: () =>
      apiFetch<{
        lots?: Array<{
          _id: string;
          lotNumber: string;
          expiryDate?: string;
          remainingQty: number;
          productId?: { _id: string } | string;
        }>;
      }>(`/pharmacy/batches?warehouseId=${encodeURIComponent(fromWarehouse)}`).catch(() => ({ lots: [] })),
    enabled: Boolean(fromWarehouse),
  });
  const sourceLots = lotSummaryData?.lots || [];
  const [notes, setNotes] = useState("");
  const [error, setError] = useState<string | null>(null);

  const { data: warehouses = [] } = useQuery<WarehouseRef[]>({
    queryKey: ["warehouses"],
    queryFn: () => apiFetch("/warehouses"),
  });

  const { data: products = [] } = useQuery<ProductOption[]>({
    queryKey: ["items"],
    queryFn: () => apiFetch("/items"),
  });

  const warehouseOptions = warehouses.map((wh) => ({
    value: wh._id,
    label: wh.name,
    subLabel: wh.code ? `Code: ${wh.code}` : undefined,
  }));

  const destWarehouseOptions = warehouses
    .filter((wh) => wh._id !== fromWarehouse)
    .map((wh) => ({
      value: wh._id,
      label: wh.name,
      subLabel: wh.code ? `Code: ${wh.code}` : undefined,
    }));

  const productOptions = products.map((p) => ({
    value: p._id,
    label: p.name,
    subLabel: p.sku ? `SKU: ${p.sku} · Stock: ${p.currentStock ?? 0} ${p.uom || "PCS"}` : `Stock: ${p.currentStock ?? 0} ${p.uom || "PCS"}`,
    badge: p.currentStock !== undefined && p.currentStock <= 0 ? "Out of Stock" : undefined,
  }));

  const mutation = useMutation({
    mutationFn: (data: object) => apiFetch("/stock-transfers", { method: "POST", body: JSON.stringify(data) }),
    onSuccess: () => {
      onCreated();
      onClose();
    },
    onError: (err) => setError(err instanceof Error ? err.message : "Failed to create transfer"),
  });

  function addItemRow() {
    setItems([...items, { productId: "", quantity: 1, lotId: "" }]);
  }

  function removeItemRow(index: number) {
    if (items.length <= 1) return;
    setItems(items.filter((_, i) => i !== index));
  }

  function updateItemRow(index: number, field: "productId" | "quantity" | "lotId", value: string | number) {
    const updated = [...items];
    if (field === "productId") {
      updated[index].productId = String(value);
      updated[index].lotId = "";
    } else if (field === "lotId") {
      updated[index].lotId = String(value);
    } else {
      updated[index].quantity = Math.max(1, Number(value));
    }
    setItems(updated);
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);

    if (!fromWarehouse || !toWarehouse) {
      setError("Please select both source and destination warehouses");
      return;
    }
    if (fromWarehouse === toWarehouse) {
      setError("Source and destination warehouses cannot be the same");
      return;
    }
    const validItems = items.filter((it) => it.productId && it.quantity > 0);
    if (validItems.length === 0) {
      setError("Please add at least one product with quantity > 0");
      return;
    }

    mutation.mutate({
      fromWarehouse,
      toWarehouse,
      items: validItems.map((it) => ({
        product: it.productId,
        quantity: it.quantity,
        ...(it.lotId ? { lotId: it.lotId } : {}),
      })),
      notes: notes.trim() || undefined,
    });
  }

  return (
    <Portal>
      <div className="fixed inset-0 z-[100] flex min-h-screen items-center justify-center overflow-y-auto bg-black/80 p-4 sm:p-6 backdrop-blur-md">
        <div className="my-auto w-full max-w-2xl max-h-[90vh] overflow-y-auto rounded-[2rem] border border-white/10 bg-slate-900 p-6 sm:p-8 shadow-2xl">
        <div className="flex items-center justify-between border-b border-white/10 pb-4">
          <div>
            <h3 className="text-xl font-bold text-white">Create Stock Transfer</h3>
            <p className="text-xs text-slate-400 mt-0.5">Move inventory between regional warehouses</p>
          </div>
          <button type="button" onClick={onClose} className="rounded-full p-2 text-slate-400 hover:bg-white/10 hover:text-white">
            ✕
          </button>
        </div>

        {error ? (
          <div className="mt-4 rounded-xl border border-rose-400/20 bg-rose-400/10 p-3 text-sm text-rose-200">
            {error}
          </div>
        ) : null}

        <form onSubmit={handleSubmit} className="mt-6 space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1">From Warehouse (Source) *</label>
              <SearchableSelect
                value={fromWarehouse}
                onChange={setFromWarehouse}
                options={warehouseOptions}
                placeholder="Search source warehouse by name or code..."
                onRefresh={() => queryClient.invalidateQueries({ queryKey: ["warehouses"] })}
                required
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1">To Warehouse (Destination) *</label>
              <SearchableSelect
                value={toWarehouse}
                onChange={setToWarehouse}
                options={destWarehouseOptions}
                placeholder="Search destination warehouse..."
                onRefresh={() => queryClient.invalidateQueries({ queryKey: ["warehouses"] })}
                required
              />
            </div>
          </div>

          <div className="space-y-3 pt-2">
            <div className="flex items-center justify-between">
              <label className="text-xs font-semibold uppercase tracking-wider text-slate-400">Transfer Items</label>
              <button
                type="button"
                onClick={addItemRow}
                className="text-xs font-semibold text-amber-400 hover:text-amber-300 transition"
              >
                + Add Another Product
              </button>
            </div>

            {items.map((row, idx) => {
              const matchingLots = sourceLots.filter((l) => {
                const pid = typeof l.productId === "object" ? l.productId?._id : l.productId;
                return String(pid) === String(row.productId) && l.remainingQty > 0;
              });
              return (
                <div key={idx} className="space-y-1.5">
                  <div className="flex items-center gap-2">
                    <div className="flex-1 min-w-0">
                      <SearchableSelect
                        value={row.productId}
                        onChange={(val) => updateItemRow(idx, "productId", val)}
                        options={productOptions}
                        placeholder="Search product by initial letter or SKU..."
                        onRefresh={() => queryClient.invalidateQueries({ queryKey: ["items"] })}
                        required
                      />
                    </div>

                    <input
                      required
                      type="number"
                      min="1"
                      value={row.quantity}
                      onChange={(e) => updateItemRow(idx, "quantity", e.target.value)}
                      placeholder="Qty"
                      className="w-24 rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-sm text-white outline-none focus:border-amber-400"
                    />

                    {items.length > 1 ? (
                      <button
                        type="button"
                        onClick={() => removeItemRow(idx)}
                        className="rounded-xl p-2 text-slate-500 hover:bg-rose-500/20 hover:text-rose-300 transition"
                      >
                        ✕
                      </button>
                    ) : null}
                  </div>
                  {matchingLots.length > 0 && (
                    <select
                      value={row.lotId || ""}
                      onChange={(e) => updateItemRow(idx, "lotId", e.target.value)}
                      className="w-full rounded-xl border border-white/10 bg-slate-950 px-3 py-1.5 text-xs text-slate-300"
                    >
                      <option value="">Optional: Auto / Non-lot warehouse transfer</option>
                      {matchingLots.map((l) => (
                        <option key={l._id} value={l._id}>
                          Batch {l.lotNumber} ({l.remainingQty} units avail{l.expiryDate ? ` · Exp ${new Date(l.expiryDate).toISOString().slice(0, 10)}` : ""})
                        </option>
                      ))}
                    </select>
                  )}
                </div>
              );
            })}
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-300 mb-1">Transfer Notes / Reason</label>
            <textarea
              rows={2}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="e.g. Rebalancing regional stock for Q3 sales surge"
              className="w-full rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-sm text-white outline-none focus:border-amber-400"
            />
          </div>

          <div className="mt-6 flex items-center justify-end gap-3 pt-4 border-t border-white/10">
            <button
              type="button"
              onClick={onClose}
              className="rounded-xl px-4 py-2 text-sm text-slate-400 hover:text-white"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={mutation.isPending}
              className="rounded-xl bg-amber-400 px-6 py-2 text-sm font-semibold text-slate-950 hover:bg-amber-300 disabled:opacity-50"
            >
              {mutation.isPending ? "Submitting…" : "Create Transfer Request"}
            </button>
          </div>
        </form>
      </div>
    </div>
    </Portal>
  );
}

function CancelTransferDialog({ transfer, pending, error, onClose, onConfirm }: {
  transfer: StockTransfer;
  pending: boolean;
  error?: string;
  onClose: () => void;
  onConfirm: (reason: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [reason, setReason] = useState("");
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  return (
    <dialog ref={dialog} aria-labelledby="cancel-transfer-title" onCancel={event => {
      event.preventDefault();
      if (!pending) onClose();
    }} className="m-auto w-[min(28rem,92vw)] rounded-xl border border-white/15 bg-slate-900 p-5 text-white backdrop:bg-black/70">
      <h2 id="cancel-transfer-title" className="text-lg font-semibold">Cancel {transfer.transferNumber}?</h2>
      {transfer.status === "IN_TRANSIT" && <p className="mt-2 text-sm text-slate-300">
        Cancelling credits the dispatched stock back to {transfer.fromWarehouse?.name || "the source warehouse"}.
      </p>}
      <form className="mt-4 space-y-4" onSubmit={event => {
        event.preventDefault();
        if (!pending && reason.trim()) onConfirm(reason.trim());
      }}>
        <label className="block text-sm">Cancellation reason
          <textarea required autoFocus disabled={pending} value={reason} onChange={event => setReason(event.target.value)}
            className="mt-1 block w-full rounded-lg border border-white/20 bg-slate-950 p-2" />
        </label>
        {error && <p role="alert" className="text-sm text-rose-300">{error}</p>}
        <div className="flex justify-end gap-4">
          <button type="button" disabled={pending} onClick={onClose}>Keep transfer</button>
          <button disabled={pending || !reason.trim()} className="rounded-lg bg-rose-700 px-3 py-2 disabled:opacity-50">
            {pending ? "Cancelling…" : "Cancel transfer"}
          </button>
        </div>
      </form>
    </dialog>
  );
}

function ShipDispatchModal({
  transfer,
  error,
  isPending,
  onClose,
  onConfirm,
}: {
  transfer: StockTransfer;
  error?: string;
  isPending: boolean;
  onClose: () => void;
  onConfirm: (data: { transporterId?: string; trackingNumber?: string; estimatedArrival?: string }) => void;
}) {
  const [transporterId, setTransporterId] = useState("");
  const [parcelWeight, setParcelWeight] = useState("");
  const [trackingNumber, setTrackingNumber] = useState("");
  const [estimatedArrival, setEstimatedArrival] = useState("");

  const { data: transporters = [] } = useQuery<{ _id: string; name: string; code: string }[]>({
    queryKey: ["transporters"],
    queryFn: () => apiFetch("/transporters"),
  });

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    onConfirm({
      transporterId: transporterId || undefined,
      trackingNumber: trackingNumber.trim() || undefined,
      estimatedArrival: estimatedArrival || undefined,
    });
  }

  return (
    <Portal>
      <div className="fixed inset-0 z-[100] flex min-h-screen items-center justify-center overflow-y-auto bg-black/80 p-4 sm:p-6 backdrop-blur-md">
        <div className="my-auto w-full max-w-lg rounded-[2rem] border border-white/10 bg-slate-900 p-6 sm:p-8 shadow-2xl">
        <div className="flex items-center justify-between border-b border-white/10 pb-4">
          <div>
            <h3 className="text-xl font-bold text-white">Dispatch Transfer</h3>
            <p className="text-xs text-slate-400 mt-0.5">
              Assign logistics carrier and tracking details for {transfer.transferNumber}
            </p>
          </div>
          <button
            type="button"
            disabled={isPending}
            onClick={onClose}
            className="rounded-full p-2 text-slate-400 hover:bg-white/10 hover:text-white"
          >
            ✕
          </button>
        </div>

        {error && <p role="alert" className="mt-4 text-sm text-rose-300">{error}</p>}
        <form onSubmit={handleSubmit} className="mt-6 space-y-4">
          <div className="rounded-xl border border-white/5 bg-slate-950/50 p-3 text-xs text-slate-300">
            <span className="text-slate-400">Route:</span>{" "}
            <span className="font-semibold text-white">{transfer.fromWarehouse?.name}</span> →{" "}
            <span className="font-semibold text-white">{transfer.toWarehouse?.name}</span>
          </div>

          {transfer.fromWarehouse?.address?.zipCode && transfer.toWarehouse?.address?.zipCode && <>
            <label className="block text-xs text-slate-300">Measured parcel weight (kg)
              <input type="number" min="0.01" step="any" value={parcelWeight} onChange={e => setParcelWeight(e.target.value)}
                className="mt-1 block w-full rounded-lg bg-slate-950 p-2" />
            </label>
            {Number(parcelWeight) > 0 && <CarrierRateComparator
              fromPincode={transfer.fromWarehouse.address.zipCode} toPincode={transfer.toWarehouse.address.zipCode}
              weightKg={Number(parcelWeight)} onSelectCarrier={carrier => {
                const eta = new Date(Date.now() + carrier.expectedDays * 86400000);
                setEstimatedArrival(eta.toISOString().slice(0, 10));
              }} />}
          </>}

          <div>
            <label className="block text-xs font-medium text-slate-300 mb-1">Shipping Partner / Transporter</label>
            <SearchableSelect
              value={transporterId}
              onChange={setTransporterId}
              options={transporters.map((t) => ({
                value: t._id,
                label: t.name,
                subLabel: t.code ? `Carrier code: ${t.code}` : undefined,
              }))}
              placeholder="Search carrier by name or code..."
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-300 mb-1">AWB / Tracking Number</label>
            <input
              value={trackingNumber}
              onChange={(e) => setTrackingNumber(e.target.value.toUpperCase())}
              placeholder="e.g. DL987654321IN"
              className="w-full rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-sm font-mono text-white outline-none focus:border-amber-400"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-300 mb-1">Estimated Arrival Date</label>
            <input
              type="date"
              value={estimatedArrival}
              onChange={(e) => setEstimatedArrival(e.target.value)}
              className="w-full rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-sm text-white outline-none focus:border-amber-400"
            />
          </div>

          <div className="mt-6 flex items-center justify-end gap-3 pt-4 border-t border-white/10">
            <button
              type="button"
              disabled={isPending}
            onClick={onClose}
              className="rounded-xl px-4 py-2 text-sm text-slate-400 hover:text-white"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isPending}
              className="rounded-xl bg-amber-400 px-6 py-2 text-sm font-semibold text-slate-950 hover:bg-amber-300 disabled:opacity-50"
            >
              {isPending ? "Dispatching…" : "Confirm dispatch"}
            </button>
          </div>
        </form>
      </div>
    </div>
    </Portal>
  );
}

