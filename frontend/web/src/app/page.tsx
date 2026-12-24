"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import WarehouseDiorama from "@/components/WarehouseDiorama";
import s from "./workflow.module.css";

const stages = [
  ["Receive", "Receiving dock", "Match supplier CSVs, free bonus strips, and batches to purchase orders."],
  ["Scan", "Barcode & FEFO gate", "Capture batch barcodes, block expired stock, and enforce Schedule H1."],
  ["Store", "Multi-branch bins", "Track sealed boxes, strips, and loose tablets across branches."],
  ["Dispatch", "Counter POS & B2B", "Issue 80mm thermal POS receipts or drug-licence verified GST trade bills."],
];

const VERTICAL_TRACKS = [
  {
    id: "pos",
    label: "Retail POS & Shops",
    headline: "Fast counter checkout with till shifts & thermal receipts",
    bullets: [
      "Barcode quick-scan cart with CASH / UPI / CARD / SPLIT tender",
      "CashShift open/close till reconciliation & variance approval",
      "80mm thermal receipts & atomic GST component return rounding",
    ],
    ctaProfile: "GENERAL_INVENTORY",
  },
  {
    id: "pharmacy",
    label: "Pharmacy Retail & Hybrid",
    headline: "FEFO batch compliance, split-pack billing & Schedule H1",
    bullets: [
      "Sell sealed strips or loose tablets without ever repacking loose units",
      "Mandatory patient/doctor Schedule H1 register & pharmacist return gate",
      "Supplier CSV invoice AP import with free-strip cost & shortage tracking",
    ],
    ctaProfile: "PHARMACY_RETAIL",
  },
  {
    id: "wholesale",
    label: "Pharma Wholesale & Chains",
    headline: "Drug-licence verified B2B trade orders & multi-branch stock",
    bullets: [
      "Automatic expired Drug Licence & buyer credit limit enforcement",
      "Buyer-specific, tier, and quantity-slab ex-GST wholesale pricing",
      "Lot-aware Central-to-Branch transfers preserving boxes, strips & expiry",
    ],
    ctaProfile: "PHARMA_WHOLESALE",
  },
] as const;

export default function HomePage() {
  const [stage, setStage] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [reduced, setReduced] = useState(false);
  const [activeTrack, setActiveTrack] = useState<string>("pharmacy");
  const progress = useRef(0);
  const meter = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const pref = matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => {
      setReduced(pref.matches);
      setPlaying(!pref.matches);
    };
    update();
    pref.addEventListener("change", update);
    return () => pref.removeEventListener("change", update);
  }, []);

  useEffect(() => {
    if (!playing) return;
    let last = 0,
      frame = 0;
    function tick(now: number) {
      if (last) progress.current += Math.min(now - last, 100) / 6200;
      last = now;
      if (progress.current >= 1) {
        progress.current = 0;
        setStage((i) => (i + 1) % stages.length);
      }
      meter.current?.style.setProperty("--elapsed", String(progress.current));
      frame = requestAnimationFrame(tick);
    }
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing]);

  function select(i: number) {
    progress.current = 0.8;
    setStage(i);
    setPlaying(false);
    meter.current?.style.setProperty("--elapsed", ".8");
  }

  const track = VERTICAL_TRACKS.find((t) => t.id === activeTrack) || VERTICAL_TRACKS[1];

  return (
    <main className={s.page}>
      <header className={s.nav}>
        <Link href="/" className={s.brand}>
          <span aria-hidden="true" className={s.mark}>
            <i />
            <i />
            <i />
          </span>
          AcuStock
        </Link>
        <nav>
          <Link href="/pricing">Pricing</Link>
          <Link href="/login">Sign in</Link>
          <Link className={s.navButton} href="/register">
            Start 14-day trial ↗
          </Link>
        </nav>
      </header>

      <section className={s.hero}>
        <div className={s.intro}>
          <p className={s.kicker}>
            <i />
            POS • Inventory • Pharma ERP
          </p>
          <h1>
            Inventory <br />
            in <em>motion.</em>
          </h1>
          <p className={s.lede}>
            One multi-tenant SaaS for retail POS counters, compliant pharmacies, and multi-branch wholesale distributors.
          </p>
          <Link className={s.primary} href="/register">
            Start 14-day Pro trial <b aria-hidden="true">↗</b>
          </Link>
        </div>
        <figure className={s.figure}>
          <WarehouseDiorama stage={stage} progress={progress} playing={playing} reduced={reduced} />
          <figcaption>
            <div>
              <span className={s.index}>0{stage + 1} / 04</span>
              <strong>{stages[stage][1]}</strong>
            </div>
            <button onClick={() => setPlaying((v) => !v)} aria-label={playing ? "Pause walkthrough" : "Play walkthrough"}>
              {playing ? "Ⅱ" : "▶"}
            </button>
          </figcaption>
        </figure>
      </section>

      <section className={s.flow} aria-label="Warehouse workflow">
        <div className={s.steps}>
          {stages.map(([name, , desc], i) => (
            <button key={name} aria-pressed={stage === i} onClick={() => select(i)}>
              <span className={s.stepNumber}>0{i + 1}</span>
              <strong>{name}</strong>
              <span className={s.desc}>{desc}</span>
            </button>
          ))}
        </div>
        <span ref={meter} className={s.meter} aria-hidden="true" />
      </section>

      <section className="mx-auto max-w-6xl px-6 py-16">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-white/10 pb-6">
          <div>
            <p className="text-xs font-semibold uppercase tracking-[0.16em] text-[#ffb885]">
              Built for your business model
            </p>
            <h2 className="mt-1 text-2xl font-bold text-white">Adaptive POS, Pharmacy &amp; Wholesale Workspaces</h2>
          </div>
          <div className="flex flex-wrap gap-2">
            {VERTICAL_TRACKS.map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => setActiveTrack(t.id)}
                className={`rounded-full px-4 py-1.5 text-xs font-semibold transition ${
                  activeTrack === t.id
                    ? "bg-[#ffb580] text-slate-950"
                    : "border border-white/15 text-slate-300 hover:border-white/30"
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>
        </div>

        <div className="mt-8 grid grid-cols-1 gap-8 rounded-3xl border border-white/10 bg-[#0d1322] p-8 md:grid-cols-12">
          <div className="md:col-span-7 space-y-4">
            <h3 className="text-xl font-bold text-white">{track.headline}</h3>
            <ul className="space-y-2.5 text-sm text-slate-300">
              {track.bullets.map((b) => (
                <li key={b} className="flex items-start gap-2.5">
                  <span className="text-[#ffb885]">✓</span>
                  <span>{b}</span>
                </li>
              ))}
            </ul>
            <div className="pt-2 flex flex-wrap gap-3">
              <Link
                href={`/register?profile=${track.ctaProfile}`}
                className="rounded-xl bg-[#ffb580] px-5 py-2.5 text-xs font-bold text-slate-950 hover:brightness-105"
              >
                Launch {track.label} Trial →
              </Link>
              <Link
                href="/pricing"
                className="rounded-xl border border-white/15 px-5 py-2.5 text-xs font-semibold text-white hover:bg-white/5"
              >
                Compare Plans (from ₹999/mo)
              </Link>
            </div>
          </div>

          <div className="md:col-span-5 grid grid-cols-2 gap-3 text-xs">
            <div className="rounded-2xl border border-white/10 bg-slate-900/60 p-4">
              <div className="text-slate-400">Compliance</div>
              <div className="mt-1 font-bold text-white">Schedule H1 &amp; DL Gates</div>
            </div>
            <div className="rounded-2xl border border-white/10 bg-slate-900/60 p-4">
              <div className="text-slate-400">Accounting</div>
              <div className="mt-1 font-bold text-white">Integer-Paise GST &amp; GL</div>
            </div>
            <div className="rounded-2xl border border-white/10 bg-slate-900/60 p-4">
              <div className="text-slate-400">Inventory</div>
              <div className="mt-1 font-bold text-white">5-Bucket FEFO Lots</div>
            </div>
            <div className="rounded-2xl border border-white/10 bg-slate-900/60 p-4">
              <div className="text-slate-400">Billing Gateways</div>
              <div className="mt-1 font-bold text-white">Razorpay UPI &amp; Stripe</div>
            </div>
          </div>
        </div>
      </section>
    </main>
  );
}
