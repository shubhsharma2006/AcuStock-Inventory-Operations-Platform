"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { useSession } from "@/hooks/use-session";

export default function BillingRedirectPage() {
  const router = useRouter();
  const { user, loading } = useSession();

  useEffect(() => {
    if (loading) return;
    if (user?.role) {
      const slug = user.role === "SUPER_ADMIN" ? "super-admin" : user.role.toLowerCase();
      router.replace(`/dashboard/${slug}/billing`);
    } else {
      router.replace("/pricing");
    }
  }, [user, loading, router]);

  return (
    <div className="flex min-h-screen items-center justify-center bg-slate-950 text-sm text-slate-400">
      Redirecting to AcuStock Billing...
    </div>
  );
}
