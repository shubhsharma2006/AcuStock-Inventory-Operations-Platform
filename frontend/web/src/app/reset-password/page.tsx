"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { apiFetch } from "@/lib/api";

export default function ChangeRequiredPassword() {
  const router = useRouter();
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError("");
    try {
      await apiFetch("/auth/change-password", {
        method: "POST", body: JSON.stringify({ newPassword: password })
      });
      router.replace("/login");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Password change failed");
      setSaving(false);
    }
  }

  return (
    <main className="mx-auto max-w-md px-6 py-16">
      <h1 className="text-2xl font-semibold">Change your password</h1>
      <form onSubmit={submit} className="mt-6 grid gap-4">
        <label htmlFor="new-password">New password</label>
        <input id="new-password" className="rounded border p-2" type="password"
          autoComplete="new-password" required value={password} onChange={e => setPassword(e.target.value)} />
        {error && <p role="alert">{error}</p>}
        <button disabled={saving} className="rounded bg-blue-700 p-2 text-white">Save password</button>
      </form>
    </main>
  );
}
