"use client";

import Link from "next/link";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { apiFetch } from "@/lib/api";
import { RoiCalculatorWidget } from "@/components/intelligence/RoiCalculatorWidget";

interface PublicPlan {
  id: string;
  name: string;
  description: string;
  price: { INR: number; USD: number };
  annualPrice?: { INR: number; USD: number };
  limits: {
    maxUsers: number;
    maxItems: number;
    maxWarehouses?: number;
    maxStorage: number;
  };
  allowedProfiles?: string[];
  features: string[];
}

export default function PricingPage() {
  const [currency, setCurrency] = useState<"INR" | "USD">("INR");
  const [billingCycle, setBillingCycle] = useState<"MONTHLY" | "ANNUAL">("MONTHLY");

  const { data, isLoading } = useQuery<{ success: boolean; plans: PublicPlan[] }>({
    queryKey: ["public-plans"],
    queryFn: () => apiFetch<{ success: boolean; plans: PublicPlan[] }>("/billing/plans"),
  });

  const plans = data?.plans || [];

  return (
    <main className="min-h-screen bg-[#101625] text-slate-100">
      <header className="mx-auto flex max-w-7xl items-center justify-between border-b border-white/10 px-6 py-5">
        <Link href="/" className="text-xl font-bold tracking-tight text-white">
          AcuStock
        </Link>
        <nav className="flex items-center gap-6 text-sm">
          <Link href="/" className="text-slate-300 hover:text-white">Overview</Link>
          <Link href="/login" className="text-slate-300 hover:text-white">Sign in</Link>
          <Link
            href="/register"
            className="rounded-full bg-[#ffb580] px-4 py-2 font-semibold text-slate-950 hover:brightness-105"
          >
            Start 14-day Pro Trial
          </Link>
        </nav>
      </header>

      <section className="mx-auto max-w-7xl px-6 py-14">
        <div className="mx-auto max-w-3xl text-center">
          <p className="text-xs font-semibold uppercase tracking-[0.18em] text-[#ffb885]">
            POS + Inventory + Pharma SaaS Pricing
          </p>
          <h1 className="mt-3 text-4xl font-bold tracking-tight text-white sm:text-5xl">
            One platform for retail counters, pharmacies, and multi-branch distributors.
          </h1>
          <p className="mt-4 text-base text-slate-300">
            Every workspace begins with a free 14-day Pharma &amp; Multi-Branch Pro trial. No card required.
          </p>

          <div className="mt-8 flex flex-wrap items-center justify-center gap-4">
            <div className="inline-flex rounded-xl border border-white/15 bg-slate-900/70 p-1 text-xs">
              <button
                type="button"
                onClick={() => setCurrency("INR")}
                className={`rounded-lg px-3.5 py-1.5 font-semibold ${
                  currency === "INR" ? "bg-[#ffb580] text-slate-950" : "text-slate-300"
                }`}
              >
                INR (₹)
              </button>
              <button
                type="button"
                onClick={() => setCurrency("USD")}
                className={`rounded-lg px-3.5 py-1.5 font-semibold ${
                  currency === "USD" ? "bg-[#ffb580] text-slate-950" : "text-slate-300"
                }`}
              >
                USD ($)
              </button>
            </div>

            <div className="inline-flex rounded-xl border border-white/15 bg-slate-900/70 p-1 text-xs">
              <button
                type="button"
                onClick={() => setBillingCycle("MONTHLY")}
                className={`rounded-lg px-3.5 py-1.5 font-semibold ${
                  billingCycle === "MONTHLY" ? "bg-white text-slate-950" : "text-slate-300"
                }`}
              >
                Monthly
              </button>
              <button
                type="button"
                onClick={() => setBillingCycle("ANNUAL")}
                className={`rounded-lg px-3.5 py-1.5 font-semibold ${
                  billingCycle === "ANNUAL" ? "bg-white text-slate-950" : "text-slate-300"
                }`}
              >
                Annual (2 months free)
              </button>
            </div>
          </div>
        </div>

        {isLoading ? (
          <div className="mt-12 grid grid-cols-1 gap-6 md:grid-cols-4">
            {[1, 2, 3, 4].map((i) => (
              <div key={i} className="h-96 animate-pulse rounded-3xl border border-white/10 bg-slate-900/50" />
            ))}
          </div>
        ) : (
          <div className="mt-12 grid grid-cols-1 gap-6 md:grid-cols-2 xl:grid-cols-4">
            {plans.map((plan) => {
              const isFeatured = plan.id === "professional";
              const rawPrice =
                billingCycle === "ANNUAL" && plan.annualPrice
                  ? plan.annualPrice[currency]
                  : plan.price[currency];
              const priceLabel =
                currency === "INR" ? `₹${rawPrice.toLocaleString("en-IN")}` : `$${rawPrice}`;

              return (
                <div
                  key={plan.id}
                  className={`relative flex flex-col justify-between rounded-3xl border p-6 ${
                    isFeatured
                      ? "border-[#ffb580]/60 bg-slate-900 shadow-2xl shadow-orange-500/10"
                      : "border-white/10 bg-slate-900/50"
                  }`}
                >
                  {isFeatured && (
                    <span className="absolute -top-3 left-1/2 -translate-x-1/2 rounded-full bg-[#ffb580] px-3 py-0.5 text-[11px] font-bold uppercase text-slate-950">
                      Most Popular
                    </span>
                  )}

                  <div>
                    <h2 className="text-lg font-bold text-white">{plan.name}</h2>
                    <p className="mt-1.5 text-xs text-slate-400">{plan.description}</p>
                    <div className="mt-5 flex items-baseline gap-1 border-b border-white/10 pb-5">
                      <span className="text-3xl font-black text-white">{priceLabel}</span>
                      <span className="text-xs text-slate-400">
                        / {billingCycle === "ANNUAL" ? "year" : "month"}
                      </span>
                    </div>

                    <ul className="mt-5 space-y-2.5 text-xs text-slate-300">
                      {plan.features.map((f) => (
                        <li key={f} className="flex items-start gap-2">
                          <span className="text-[#ffb885]">✓</span>
                          <span>{f}</span>
                        </li>
                      ))}
                    </ul>
                  </div>

                  <Link
                    href={`/register?plan=${plan.id}`}
                    className={`mt-7 block w-full rounded-xl py-2.5 text-center text-xs font-bold transition ${
                      isFeatured
                        ? "bg-[#ffb580] text-slate-950 hover:brightness-105"
                        : "border border-white/15 bg-white/5 text-white hover:bg-white/10"
                    }`}
                  >
                    {plan.id === "free" ? "Start Free Sandbox" : "Start 14-Day Free Trial"}
                  </Link>
                </div>
              );
            })}
          </div>
        )}

        <div className="mt-14">
          <RoiCalculatorWidget />
        </div>
      </section>
    </main>
  );
}
