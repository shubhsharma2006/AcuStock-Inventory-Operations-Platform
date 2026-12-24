"use client";

import { useState } from "react";
import type { Role } from "@/lib/acustock";
import { useMyModules } from "@/hooks/use-module-permission";
import { ModuleGuard } from "@/components/ModuleGuard";
import { ProductsView } from "@/components/feature-shells";
import { MedicineCataloguePanel } from "./MedicineCataloguePanel";

export function ProductsAdaptiveHost({ role }: { role: Role }) {
  const { businessProfile } = useMyModules();
  const isPharmacy =
    businessProfile === "PHARMACY_RETAIL" ||
    businessProfile === "PHARMA_WHOLESALE" ||
    businessProfile === "PHARMACY_HYBRID";

  const [useStandardView, setUseStandardView] = useState(false);

  return (
    <ModuleGuard moduleId="products">
      {isPharmacy && !useStandardView ? (
        <div className="space-y-4">
          <div className="flex justify-end">
            <button
              type="button"
              onClick={() => setUseStandardView(true)}
              className="rounded-lg border border-white/10 bg-slate-900/60 px-3 py-1.5 text-xs text-slate-300 hover:bg-white/5"
            >
              Switch to Standard Inventory Catalogue
            </button>
          </div>
          <MedicineCataloguePanel />
        </div>
      ) : (
        <div className="space-y-4">
          {isPharmacy && (
            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => setUseStandardView(false)}
                className="rounded-lg border border-amber-400/30 bg-amber-400/10 px-3 py-1.5 text-xs font-semibold text-amber-300"
              >
                Switch to Medicine Catalogue
              </button>
            </div>
          )}
          <ProductsView role={role} />
        </div>
      )}
    </ModuleGuard>
  );
}
