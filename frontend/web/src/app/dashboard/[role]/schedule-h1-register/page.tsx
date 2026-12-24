"use client";

import { useQuery } from "@tanstack/react-query";
import { apiFetch } from "@/lib/api";
import { ModuleGuard } from "@/components/ModuleGuard";

interface H1Entry {
  _id: string;
  invoiceNumber: string;
  patientName: string;
  doctorName: string;
  prescriptionRef?: string;
  medicineName: string;
  batchNumber: string;
  quantityDispensed: number;
  dispensedAt: string;
}

export default function ScheduleH1RegisterPage() {
  const { data, isLoading } = useQuery({
    queryKey: ["schedule-h1-register"],
    queryFn: () =>
      apiFetch<{ success: boolean; entries: H1Entry[] }>("/pharmacy/schedule-h1-register"),
  });

  const entries = data?.entries || [];

  return (
    <ModuleGuard moduleId="schedule-h1-register">
      <div className="space-y-6">
        <div>
          <h1 className="text-2xl font-bold text-white">Schedule H1 Register</h1>
          <p className="text-sm text-slate-400">
            Statutory dispensing log capturing patient, prescribing doctor, batch number, and dispensed quantity.
          </p>
        </div>

        <div className="overflow-x-auto rounded-2xl border border-white/10 bg-slate-900/60">
          <table className="w-full text-left text-xs text-slate-300">
            <thead className="border-b border-white/10 bg-slate-950/60 text-[11px] uppercase text-slate-400">
              <tr>
                <th className="px-4 py-3">Date</th>
                <th className="px-4 py-3">Invoice</th>
                <th className="px-4 py-3">Medicine</th>
                <th className="px-4 py-3">Batch</th>
                <th className="px-4 py-3">Qty</th>
                <th className="px-4 py-3">Patient</th>
                <th className="px-4 py-3">Prescriber</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/5">
              {isLoading ? (
                <tr>
                  <td colSpan={7} className="px-4 py-6 text-center text-slate-400">
                    Loading register...
                  </td>
                </tr>
              ) : entries.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-4 py-6 text-center text-slate-400">
                    No Schedule H1 dispensings recorded yet.
                  </td>
                </tr>
              ) : (
                entries.map((entry) => (
                  <tr key={entry._id} className="hover:bg-white/[0.02]">
                    <td className="px-4 py-3">{new Date(entry.dispensedAt).toLocaleString()}</td>
                    <td className="px-4 py-3 font-mono text-amber-300">{entry.invoiceNumber}</td>
                    <td className="px-4 py-3 font-semibold text-white">{entry.medicineName}</td>
                    <td className="px-4 py-3 font-mono">{entry.batchNumber}</td>
                    <td className="px-4 py-3 font-bold text-white">{entry.quantityDispensed}</td>
                    <td className="px-4 py-3">{entry.patientName}</td>
                    <td className="px-4 py-3">{entry.doctorName}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </ModuleGuard>
  );
}
