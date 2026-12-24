"use client";

import { useState } from "react";

export function RoiCalculatorWidget() {
  const [inventoryValue, setInventoryValue] = useState(1000000); // ₹10,00,000
  const [monthlyLossPct, setMonthlyLossPct] = useState(3);
  const [recoveryPct, setRecoveryPct] = useState(50);

  const monthlyLoss = Math.round((inventoryValue * monthlyLossPct) / 100);
  const monthlySavings = Math.round((monthlyLoss * recoveryPct) / 100);
  const subscription = 2499;
  const netMonthly = monthlySavings - subscription;
  const netAnnual = netMonthly * 12;

  return (
    <div className="rounded-3xl border border-[#ffb580]/30 bg-slate-900/70 p-6 sm:p-8">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-white/10 pb-5">
        <div>
          <span className="text-xs font-bold uppercase tracking-wider text-[#ffb885]">
            Customer ROI Calculator
          </span>
          <h3 className="mt-1 text-2xl font-bold text-white">
            Calculate How Much Loss AcuStock Can Prevent
          </h3>
        </div>
        <div className="rounded-2xl border border-emerald-400/30 bg-emerald-500/10 px-4 py-2 text-right">
          <div className="text-[11px] text-emerald-300">Estimated Net Annual Benefit</div>
          <div className="text-2xl font-black text-emerald-400">
            ₹{netAnnual.toLocaleString("en-IN")}
          </div>
        </div>
      </div>

      <div className="mt-6 grid grid-cols-1 gap-6 md:grid-cols-2">
        <div className="space-y-4 text-xs">
          <div>
            <div className="flex justify-between text-slate-300">
              <span>Average Inventory Value</span>
              <strong className="text-white">₹{inventoryValue.toLocaleString("en-IN")}</strong>
            </div>
            <input
              type="range"
              min={200000}
              max={10000000}
              step={100000}
              value={inventoryValue}
              onChange={(e) => setInventoryValue(Number(e.target.value))}
              className="mt-2 w-full accent-[#ffb580]"
            />
          </div>
          <div>
            <div className="flex justify-between text-slate-300">
              <span>Estimated Monthly Expiry / Dead-Stock / Leakage Loss</span>
              <strong className="text-white">{monthlyLossPct}%</strong>
            </div>
            <input
              type="range"
              min={1}
              max={8}
              step={0.5}
              value={monthlyLossPct}
              onChange={(e) => setMonthlyLossPct(Number(e.target.value))}
              className="mt-2 w-full accent-[#ffb580]"
            />
          </div>
          <div>
            <div className="flex justify-between text-slate-300">
              <span>Share Prevented / Recovered via Action Engine</span>
              <strong className="text-white">{recoveryPct}%</strong>
            </div>
            <input
              type="range"
              min={20}
              max={80}
              step={5}
              value={recoveryPct}
              onChange={(e) => setRecoveryPct(Number(e.target.value))}
              className="mt-2 w-full accent-[#ffb580]"
            />
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3 text-xs">
          <div className="rounded-2xl border border-white/10 bg-slate-950/60 p-4">
            <div className="text-slate-400">Potential Monthly Savings</div>
            <div className="mt-1 text-xl font-bold text-emerald-400">
              ₹{monthlySavings.toLocaleString("en-IN")}
            </div>
          </div>
          <div className="rounded-2xl border border-white/10 bg-slate-950/60 p-4">
            <div className="text-slate-400">Pro Subscription</div>
            <div className="mt-1 text-xl font-bold text-white">₹2,499/mo</div>
          </div>
          <div className="col-span-2 rounded-2xl border border-emerald-400/20 bg-emerald-950/20 p-4">
            <div className="text-slate-300">Estimated Net Monthly Gain (After Subscription)</div>
            <div className="mt-1 text-2xl font-black text-emerald-300">
              ₹{netMonthly.toLocaleString("en-IN")} / month
            </div>
          </div>
        </div>
      </div>

      <p className="mt-4 text-[11px] text-slate-400">
        Illustrative savings model. Actual loss rates and recoverable amounts depend on your live batch expiry, supplier return terms, and operational adoption.
      </p>
    </div>
  );
}
