"use client";

import { useEffect, useState } from "react";
import { apiFetch } from "@/lib/api";
import {
  OFFLINE_BILLS_EVENT,
  listOfflineBills,
  syncOfflineBillsWith,
  updateOfflineBill,
  type QueuedOfflineBill,
} from "@/lib/pos-offline-store";

type QueuedScan = {
  id: string;
  serial: string;
  productId: string;
  action: "IN" | "OUT";
  timestamp: string;
};

export function OfflineScannerCache() {
  const [isOnline, setIsOnline] = useState<boolean>(() =>
    typeof navigator === "undefined" ? true : navigator.onLine
  );
  const [queue, setQueue] = useState<QueuedScan[]>(() => {
    if (typeof window === "undefined") return [];
    const saved = localStorage.getItem("acustock-offline-queue");
    if (!saved) return [];
    try {
      return JSON.parse(saved) as QueuedScan[];
    } catch {
      return [];
    }
  });
  const [offlineBills, setOfflineBills] = useState<QueuedOfflineBill[]>([]);
  const [isSyncing, setIsSyncing] = useState(false);

  async function refreshOfflineBills() {
    setOfflineBills(await listOfflineBills());
  }

  useEffect(() => {
    void refreshOfflineBills();
    function handleOnline() {
      setIsOnline(true);
      void autoSyncQueue();
    }

    function handleOffline() {
      setIsOnline(false);
    }

    function handleBillsChanged() {
      void refreshOfflineBills();
    }

    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);
    window.addEventListener(OFFLINE_BILLS_EVENT, handleBillsChanged);

    return () => {
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
      window.removeEventListener(OFFLINE_BILLS_EVENT, handleBillsChanged);
    };
  }, []);

  async function autoSyncQueue() {
    const saved = localStorage.getItem("acustock-offline-queue");
    let items: QueuedScan[] = [];
    if (saved) {
      try {
        items = JSON.parse(saved);
      } catch {
        items = [];
      }
    }

    const pendingBills = await listOfflineBills();
    if (!items.length && !pendingBills.length) return;

    setIsSyncing(true);
    const remaining: QueuedScan[] = [];

    for (const item of items) {
      try {
        await apiFetch(`/stock/${item.action.toLowerCase()}`, {
          method: "POST",
          body: JSON.stringify({
            productId: item.productId,
            quantity: 1,
            serialNumbers: [item.serial],
          }),
        });
      } catch {
        remaining.push(item);
      }
    }

    setQueue(remaining);
    localStorage.setItem("acustock-offline-queue", JSON.stringify(remaining));

    const queuedBills = await listOfflineBills();
    if (queuedBills.length) {
      await syncOfflineBillsWith(
        queuedBills,
        (bill) =>
          apiFetch<{ invoice?: { invoiceNumber?: string } }>("/pharmacy/counter-bills", {
            method: "POST",
            headers: { "Idempotency-Key": bill.idempotencyKey },
            body: JSON.stringify(bill.payload),
          }),
        updateOfflineBill
      );
      await refreshOfflineBills();
    }
    setIsSyncing(false);
  }

  const pendingTotal = queue.length + offlineBills.length;
  const conflictCount = offlineBills.filter((b) => b.status === "CONFLICT").length;

  if (isOnline && pendingTotal === 0) return null;

  return (
    <div className="fixed bottom-4 right-4 z-50 flex items-center gap-3 rounded-2xl border border-white/10 bg-slate-900/90 p-4 shadow-2xl backdrop-blur-xl">
      <div className="flex items-center gap-2 text-xs">
        <span
          className={`h-2.5 w-2.5 rounded-full ${
            isOnline ? "bg-emerald-400 animate-pulse" : "bg-amber-400 animate-bounce"
          }`}
        />
        <span className="font-semibold text-white">
          {isOnline ? "Online — Sync Ready" : "Offline Mode (Low Wi-Fi)"}
        </span>
      </div>

      {pendingTotal > 0 && (
        <div className="flex items-center gap-2">
          <span className="rounded-full bg-amber-400/20 px-2.5 py-0.5 font-mono text-xs font-bold text-amber-200">
            {pendingTotal} Queued
          </span>
          {conflictCount > 0 && (
            <span className="rounded-full bg-rose-500/25 px-2 py-0.5 font-mono text-xs font-bold text-rose-200">
              {conflictCount} Needs Review
            </span>
          )}

          <button
            type="button"
            disabled={!isOnline || isSyncing}
            onClick={autoSyncQueue}
            className="rounded-lg bg-white px-3 py-1 text-xs font-bold text-slate-950 hover:bg-slate-200 disabled:opacity-50"
          >
            {isSyncing ? "Syncing..." : "Sync Now"}
          </button>
        </div>
      )}
    </div>
  );
}
