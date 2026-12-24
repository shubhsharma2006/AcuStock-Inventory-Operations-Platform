"use client";

import type { ReactNode } from "react";
import Link from "next/link";
import { useMyModules } from "@/hooks/use-module-permission";
import { useSession } from "@/hooks/use-session";

interface ModuleGuardProps {
  moduleId: string;
  children: ReactNode;
}

/**
 * Fail-closed route guard enforcing Tenant Business-Profile entitlements + RBAC.
 * Prevents direct URL access to modules outside the active business profile.
 */
export function ModuleGuard({ moduleId, children }: ModuleGuardProps) {
  const { user } = useSession();
  const { isLoading, isModuleHidden, profileLabel } = useMyModules();

  if (isLoading) {
    return (
      <div className="flex min-h-[40vh] items-center justify-center text-sm text-slate-400">
        Verifying workspace entitlements...
      </div>
    );
  }

  if (isModuleHidden(moduleId)) {
    const roleSlug = (user?.role || "admin").toLowerCase();
    return (
      <div className="mx-auto max-w-lg rounded-2xl border border-amber-500/20 bg-slate-900/70 p-8 text-center shadow-xl">
        <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-full bg-amber-500/10 text-xl text-amber-400">
          🔒
        </div>
        <h2 className="text-lg font-bold text-white">Module Not Enabled for {profileLabel}</h2>
        <p className="mt-2 text-sm text-slate-400">
          This workspace is configured for <span className="font-semibold text-amber-300">{profileLabel}</span>.
          The <code className="rounded bg-slate-800 px-1.5 py-0.5 text-xs text-slate-200">{moduleId}</code> module is not active in this business profile.
        </p>
        <Link
          href={`/dashboard/${roleSlug}`}
          className="mt-6 inline-flex items-center rounded-xl bg-amber-400 px-4 py-2 text-xs font-bold text-slate-950 hover:bg-amber-300 transition"
        >
          Back to Workspace Dashboard
        </Link>
      </div>
    );
  }

  return <>{children}</>;
}
