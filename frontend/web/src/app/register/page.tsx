"use client";

import { useState, useMemo, useRef, FormEvent, FocusEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { apiFetch } from "@/lib/api";

function generateSlug(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .substring(0, 40);
}

type BusinessProfile =
  | "GENERAL_INVENTORY"
  | "PHARMACY_RETAIL"
  | "PHARMA_WHOLESALE"
  | "PHARMACY_HYBRID";

const BUSINESS_PROFILES: Array<{
  id: BusinessProfile;
  title: string;
  desc: string;
}> = [
  {
    id: "GENERAL_INVENTORY",
    title: "General Inventory",
    desc: "Products, warehouses, manufacturing, serials & logistics",
  },
  {
    id: "PHARMACY_RETAIL",
    title: "Pharmacy Retail",
    desc: "Counter billing, medicine catalogue, batch/expiry & H1 register",
  },
  {
    id: "PHARMA_WHOLESALE",
    title: "Pharma Wholesale",
    desc: "Trade orders, buyer accounts, batch picking & credit sales",
  },
  {
    id: "PHARMACY_HYBRID",
    title: "Pharmacy Retail + Wholesale",
    desc: "Counter billing & trade orders sharing live batch stock",
  },
];

const INPUT_CLASS =
  "mwg-input w-full min-h-[48px] rounded-xl border border-white/10 bg-slate-950/70 px-3.5 py-2.5 text-base sm:text-sm text-white placeholder:text-slate-600 outline-none focus-visible:border-amber-400/70 focus-visible:ring-2 focus-visible:ring-amber-400/40 transition";

export default function RegisterTenantPage() {
  const router = useRouter();
  const formRef = useRef<HTMLFormElement>(null);

  // Form State
  const [workspaceName, setWorkspaceName] = useState("");
  const [businessProfile, setBusinessProfile] = useState<BusinessProfile>("GENERAL_INVENTORY");
  const [industry, setIndustry] = useState("Manufacturing & Assembly");
  const [adminName, setAdminName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [currency, setCurrency] = useState("INR");
  const [agreeTerms, setAgreeTerms] = useState(true);

  // Accessibility & Post-Interaction Validation State
  const [fieldErrors, setFieldErrors] = useState<Record<string, boolean>>({});
  const [liveAnnouncement, setLiveAnnouncement] = useState("");

  // Status & Error
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [successPayload, setSuccessPayload] = useState<{
    workspaceName: string;
    slug: string;
    adminEmail: string;
  } | null>(null);

  // Dynamic Workspace Slug
  const slug = useMemo(() => {
    return generateSlug(workspaceName) || "your-workspace";
  }, [workspaceName]);

  // Password strength score (0 to 4) aligned with backend passwordValidator.js
  const passwordStrength = useMemo(() => {
    if (!password) return 0;
    let score = 0;
    if (password.length >= 8) score += 1;
    if (/[A-Z]/.test(password)) score += 1;
    if (/[a-z]/.test(password)) score += 1;
    if (/\d/.test(password)) score += 1;
    return score;
  }, [password]);

  function syncFieldValidity(
    el: HTMLInputElement | HTMLSelectElement,
    announce = false
  ) {
    const supportsUserInvalid =
      typeof CSS !== "undefined" && CSS.supports("selector(:user-invalid)");
    const isValid = el.validity.valid;

    if (!supportsUserInvalid) {
      el.classList.toggle("user-invalid-fallback", !isValid);
      el.classList.toggle("user-valid-fallback", isValid);
    }

    setFieldErrors((prev) => {
      if (prev[el.id] === !isValid) return prev;
      return { ...prev, [el.id]: !isValid };
    });

    if (announce && !isValid && el.dataset.errorText) {
      setLiveAnnouncement(el.dataset.errorText);
    } else if (isValid) {
      setLiveAnnouncement("");
    }
  }

  function handleBlur(e: FocusEvent<HTMLInputElement | HTMLSelectElement>) {
    if (e.target.value !== "" || e.target.hasAttribute("aria-invalid")) {
      syncFieldValidity(e.target, true);
    }
  }

  function handleInputSync(el: HTMLInputElement) {
    if (fieldErrors[el.id]) {
      syncFieldValidity(el, false);
    }
  }

  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;

    if (!form.checkValidity()) {
      const controls = Array.from(
        form.querySelectorAll<HTMLInputElement | HTMLSelectElement>("input, select")
      );
      let firstInvalid: HTMLInputElement | HTMLSelectElement | null = null;
      for (const control of controls) {
        if (!control.validity.valid) {
          syncFieldValidity(control, false);
          if (!firstInvalid) firstInvalid = control;
        }
      }
      if (firstInvalid) {
        firstInvalid.focus();
      }
      setError("Please review the highlighted fields before continuing.");
      return;
    }

    if (!agreeTerms) {
      setError("Please accept the Terms of Service & Privacy Policy to continue.");
      return;
    }

    setLoading(true);
    setError(null);

    try {
      const response = await apiFetch<{
        success: boolean;
        message: string;
        tenant: { name: string; slug: string };
        admin: { email: string };
      }>("/auth/register-tenant", {
        method: "POST",
        body: JSON.stringify({
          workspaceName: workspaceName.trim(),
          adminName: adminName.trim(),
          email: email.trim().toLowerCase(),
          password,
          industry: businessProfile === "GENERAL_INVENTORY" ? industry : "Healthcare & Pharma",
          businessProfile,
          currency,
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Kolkata",
        }),
      });

      if (response.success) {
        setSuccessPayload({
          workspaceName: response.tenant.name,
          slug: response.tenant.slug,
          adminEmail: response.admin.email,
        });

        // Smooth redirect to admin dashboard
        setTimeout(() => {
          router.push("/dashboard/admin");
          router.refresh();
        }, 1800);
      }
    } catch (err: any) {
      setError(err.message || "Failed to create organization workspace. Please try again.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="relative min-h-screen flex items-center justify-center bg-slate-950 p-4 sm:p-6 lg:p-8 overflow-hidden font-sans">
      {/* Dynamic Background Glows */}
      <div className="pointer-events-none absolute -top-40 left-1/2 -translate-x-1/2 h-96 w-[700px] rounded-full bg-gradient-to-tr from-amber-500/15 to-orange-500/10 blur-[130px]" />
      <div className="pointer-events-none absolute -bottom-40 right-10 h-96 w-96 rounded-full bg-gradient-to-br from-teal-500/10 to-emerald-500/10 blur-[120px]" />

      {/* Single polite live region for deferred field validation announcements */}
      <div aria-live="polite" className="visually-hidden">
        {liveAnnouncement}
      </div>

      <div className="relative z-10 w-full max-w-2xl">
        {/* Header Branding */}
        <div className="text-center mb-6">
          <Link href="/" className="inline-flex items-center gap-2.5 group">
            <div className="flex h-10 w-10 items-center justify-center rounded-2xl bg-gradient-to-br from-amber-300 to-orange-500 font-black text-slate-950 shadow-lg shadow-amber-500/20 group-hover:scale-105 transition-transform">
              A
            </div>
            <span className="text-2xl font-black tracking-tight text-white">
              Acu<span className="text-amber-400">Stock</span>
            </span>
          </Link>
          <div className="mt-3 inline-flex items-center gap-2 rounded-full border border-amber-400/20 bg-amber-400/10 px-3 py-0.5 text-xs font-semibold text-amber-300 uppercase tracking-wider">
            <span>🚀 14-Day Enterprise Free Trial</span>
          </div>
          <h1 id="register-heading" className="mt-2 text-2xl sm:text-3xl font-bold tracking-tight text-white">
            Create Your SaaS Organization
          </h1>
          <p className="mt-1 text-sm text-slate-400">
            Provision a dedicated multi-tenant workspace with isolated data, automated ledger, and role-based policies.
          </p>
        </div>

        {/* Card Container */}
        <div className="rounded-3xl border border-white/10 bg-slate-900/60 p-6 sm:p-8 backdrop-blur-2xl shadow-2xl space-y-6">
          {successPayload ? (
            <div role="status" className="py-12 text-center space-y-4 animate-scale-up">
              <div className="inline-flex h-20 w-20 items-center justify-center rounded-full bg-emerald-400/10 border border-emerald-400/30 text-emerald-400 text-4xl shadow-xl">
                ✨
              </div>
              <h2 className="text-2xl font-black text-white">Workspace Provisioned!</h2>
              <p className="text-sm text-slate-300 max-w-md mx-auto leading-relaxed">
                Welcome, <strong className="text-amber-300">{successPayload.workspaceName}</strong>. Your isolated workspace (
                <span className="font-mono text-emerald-400">https://{successPayload.slug}.acustock.com</span>) is initialized.
              </p>
              <div className="flex items-center justify-center gap-2 text-xs font-semibold text-slate-400 pt-4">
                <div className="h-2 w-2 rounded-full bg-emerald-400 animate-ping" />
                Redirecting you to the Admin Dashboard…
              </div>
            </div>
          ) : (
            <form
              ref={formRef}
              onSubmit={handleSubmit}
              method="POST"
              aria-labelledby="register-heading"
              noValidate
              className="space-y-5"
            >
              {error && (
                <div
                  role="alert"
                  className="rounded-2xl border border-rose-400/30 bg-rose-400/10 p-4 text-xs font-medium text-rose-200 flex items-start gap-2"
                >
                  <span role="img" aria-label="Error" className="text-base leading-none">
                    ⚠️
                  </span>
                  <span>{error}</span>
                </div>
              )}

              {/* Section 1: Workspace Details */}
              <fieldset className="space-y-4">
                <legend className="w-full text-xs font-bold uppercase tracking-wider text-amber-300 border-b border-white/10 pb-2">
                  1. Organization &amp; Workspace
                </legend>

                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div className="mwg-field">
                    <label htmlFor="workspace-name" className="block text-xs font-medium text-slate-300 mb-1.5">
                      Company / Organization Name <span className="text-amber-400" aria-hidden="true">*</span>
                    </label>
                    <input
                      id="workspace-name"
                      name="organization"
                      type="text"
                      required
                      autoComplete="organization"
                      enterKeyHint="next"
                      placeholder="e.g. Apex Industrial Supplies"
                      value={workspaceName}
                      onChange={(e) => {
                        setWorkspaceName(e.target.value);
                        handleInputSync(e.target);
                      }}
                      onBlur={handleBlur}
                      aria-invalid={fieldErrors["workspace-name"] ? "true" : "false"}
                      aria-describedby={fieldErrors["workspace-name"] ? "workspace-name-error" : undefined}
                      data-error-text="Please enter your company or organization name."
                      className={INPUT_CLASS}
                    />
                    <div id="workspace-name-error" className="mwg-error-msg items-center gap-1.5 mt-1.5 text-xs text-rose-300">
                      <span role="img" aria-label="Error">⚠️</span>
                      <span>Enter your company or organization name.</span>
                    </div>
                  </div>

                  <div>
                    <label htmlFor="industry" className="block text-xs font-medium text-slate-300 mb-1.5">
                      Primary Industry
                    </label>
                    <select
                      id="industry"
                      name="industry"
                      value={industry}
                      onChange={(e) => setIndustry(e.target.value)}
                      className={INPUT_CLASS}
                    >
                      <option value="Manufacturing & Assembly">Manufacturing &amp; Assembly</option>
                      <option value="Retail & Consumer Goods">Retail &amp; Consumer Goods</option>
                      <option value="Logistics & Warehousing">Logistics &amp; Warehousing</option>
                      <option value="Electronics & Hardware">Electronics &amp; Hardware</option>
                      <option value="Healthcare & Pharma">Healthcare &amp; Pharma</option>
                      <option value="E-Commerce & D2C">E-Commerce &amp; D2C</option>
                      <option value="Automotive & Spare Parts">Automotive &amp; Spare Parts</option>
                      <option value="Other">Other</option>
                    </select>
                  </div>
                </div>

                {/* Business Profile Selector */}
                <fieldset>
                  <legend className="block text-xs font-medium text-slate-300 mb-2">
                    Business Profile (Configures Your Workspace Modules){" "}
                    <span className="text-amber-400" aria-hidden="true">*</span>
                  </legend>
                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                    {BUSINESS_PROFILES.map((profile) => {
                      const active = businessProfile === profile.id;
                      const radioId = `profile-${profile.id.toLowerCase()}`;
                      return (
                        <label
                          key={profile.id}
                          htmlFor={radioId}
                          className={`cursor-pointer rounded-xl border p-3 text-left transition min-h-[48px] focus-within:ring-2 focus-within:ring-amber-400/60 ${
                            active
                              ? "border-amber-400 bg-amber-400/10 ring-1 ring-amber-400/40"
                              : "border-white/10 bg-slate-950/60 hover:border-white/25"
                          }`}
                        >
                          <input
                            id={radioId}
                            type="radio"
                            name="businessProfile"
                            value={profile.id}
                            checked={active}
                            onChange={() => setBusinessProfile(profile.id)}
                            className="visually-hidden"
                          />
                          <div className="text-xs font-bold text-white">{profile.title}</div>
                          <div className="mt-0.5 text-[11px] text-slate-400 leading-snug">{profile.desc}</div>
                        </label>
                      );
                    })}
                  </div>
                </fieldset>

                {/* Subdomain URL Preview */}
                <div className="rounded-xl border border-white/5 bg-slate-950/50 p-3 flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="text-slate-400">Workspace Subdomain URL:</span>
                  <span className="font-mono font-semibold text-emerald-400">
                    https://{slug}.acustock.com
                  </span>
                </div>
              </fieldset>

              {/* Section 2: Administrator Credentials */}
              <fieldset className="space-y-4 pt-2">
                <legend className="w-full text-xs font-bold uppercase tracking-wider text-amber-300 border-b border-white/10 pb-2">
                  2. Primary Administrator Account
                </legend>

                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div className="mwg-field">
                    <label htmlFor="admin-name" className="block text-xs font-medium text-slate-300 mb-1.5">
                      Admin Full Name <span className="text-amber-400" aria-hidden="true">*</span>
                    </label>
                    <input
                      id="admin-name"
                      name="name"
                      type="text"
                      required
                      autoComplete="name"
                      enterKeyHint="next"
                      placeholder="e.g. Sarah Jenkins"
                      value={adminName}
                      onChange={(e) => {
                        setAdminName(e.target.value);
                        handleInputSync(e.target);
                      }}
                      onBlur={handleBlur}
                      aria-invalid={fieldErrors["admin-name"] ? "true" : "false"}
                      aria-describedby={fieldErrors["admin-name"] ? "admin-name-error" : undefined}
                      data-error-text="Please enter the administrator's full name."
                      className={INPUT_CLASS}
                    />
                    <div id="admin-name-error" className="mwg-error-msg items-center gap-1.5 mt-1.5 text-xs text-rose-300">
                      <span role="img" aria-label="Error">⚠️</span>
                      <span>Enter the administrator&apos;s full name.</span>
                    </div>
                  </div>

                  <div className="mwg-field">
                    <label htmlFor="email" className="block text-xs font-medium text-slate-300 mb-1">
                      Work Email <span className="text-amber-400" aria-hidden="true">*</span>
                    </label>
                    <span id="email-hint" className="block text-[11px] text-slate-400 mb-1.5">
                      Format: you@company.com
                    </span>
                    <input
                      id="email"
                      name="email"
                      type="email"
                      required
                      autoComplete="username"
                      spellCheck={false}
                      autoCapitalize="none"
                      autoCorrect="off"
                      enterKeyHint="next"
                      placeholder="sarah@company.com"
                      value={email}
                      onChange={(e) => {
                        setEmail(e.target.value);
                        handleInputSync(e.target);
                      }}
                      onBlur={handleBlur}
                      aria-invalid={fieldErrors["email"] ? "true" : "false"}
                      aria-describedby={
                        fieldErrors["email"] ? "email-hint email-error" : "email-hint"
                      }
                      data-error-text="Enter an email address in the format you@company.com."
                      className={INPUT_CLASS}
                    />
                    <div id="email-error" className="mwg-error-msg items-center gap-1.5 mt-1.5 text-xs text-rose-300">
                      <span role="img" aria-label="Error">⚠️</span>
                      <span>Enter an email address in the format you@company.com.</span>
                    </div>
                  </div>
                </div>

                <div className="mwg-field">
                  <div className="flex items-center justify-between mb-1">
                    <label htmlFor="new-password" className="block text-xs font-medium text-slate-300">
                      Master Password <span className="text-amber-400" aria-hidden="true">*</span>
                    </label>
                    <span className="text-[10px] text-slate-400">8–128 characters</span>
                  </div>

                  {/* Password rules placed above input so mobile keyboards/autofill do not obscure them */}
                  <ul
                    id="password-rules"
                    className="mwg-rules-list flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-slate-400 mb-2"
                  >
                    <li>• 8+ characters</li>
                    <li>• 1 uppercase letter</li>
                    <li>• 1 lowercase letter</li>
                    <li>• 1 number</li>
                  </ul>

                  <div className="relative">
                    <input
                      id="new-password"
                      name="new-password"
                      type={showPassword ? "text" : "password"}
                      required
                      autoComplete="new-password"
                      minLength={8}
                      maxLength={128}
                      pattern="(?=.*\d)(?=.*[a-z])(?=.*[A-Z]).{8,128}"
                      enterKeyHint="done"
                      placeholder="••••••••••••"
                      value={password}
                      onChange={(e) => {
                        setPassword(e.target.value);
                        handleInputSync(e.target);
                      }}
                      onBlur={handleBlur}
                      aria-invalid={fieldErrors["new-password"] ? "true" : "false"}
                      aria-describedby={
                        fieldErrors["new-password"]
                          ? "password-rules password-error"
                          : "password-rules"
                      }
                      data-error-text="Password must be at least 8 characters with uppercase, lowercase, and a number."
                      className={`${INPUT_CLASS} pr-16`}
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword((prev) => !prev)}
                      aria-pressed={showPassword}
                      aria-label={showPassword ? "Hide password" : "Show password"}
                      aria-describedby="password-toggle-warning"
                      className="absolute right-2 top-1/2 -translate-y-1/2 min-h-[36px] rounded-lg px-2.5 text-xs font-semibold text-slate-300 hover:bg-white/10 hover:text-white focus-visible:outline-2 focus-visible:outline-amber-400 transition"
                    >
                      {showPassword ? "Hide" : "Show"}
                    </button>
                    <span id="password-toggle-warning" className="visually-hidden">
                      Warning: this will display your password on the screen.
                    </span>
                  </div>

                  <div id="password-error" className="mwg-error-msg items-center gap-1.5 mt-1.5 text-xs text-rose-300">
                    <span role="img" aria-label="Error">⚠️</span>
                    <span>Password must be at least 8 characters with 1 uppercase letter, 1 lowercase letter, and 1 number.</span>
                  </div>

                  {/* Password Strength Meter */}
                  {password.length > 0 && (
                    <div className="mt-2 flex items-center gap-2" aria-hidden="true">
                      <div className="flex h-1.5 flex-1 gap-1">
                        {[1, 2, 3, 4].map((step) => (
                          <div
                            key={step}
                            className={`h-full flex-1 rounded-full transition-all ${
                              step <= passwordStrength
                                ? passwordStrength <= 2
                                  ? "bg-amber-400"
                                  : "bg-emerald-400"
                                : "bg-slate-800"
                            }`}
                          />
                        ))}
                      </div>
                      <span className="text-[10px] font-semibold text-slate-400">
                        {passwordStrength <= 1
                          ? "Weak"
                          : passwordStrength <= 2
                          ? "Fair"
                          : passwordStrength === 3
                          ? "Good"
                          : "Strong"}
                      </span>
                    </div>
                  )}
                </div>
              </fieldset>

              {/* Section 3: Localization & Trial Package */}
              <fieldset className="space-y-4 pt-2">
                <legend className="w-full text-xs font-bold uppercase tracking-wider text-amber-300 border-b border-white/10 pb-2">
                  3. Trial Package &amp; Currency
                </legend>

                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div>
                    <label htmlFor="currency" className="block text-xs font-medium text-slate-300 mb-1.5">
                      Billing Currency
                    </label>
                    <select
                      id="currency"
                      name="currency"
                      value={currency}
                      onChange={(e) => setCurrency(e.target.value)}
                      className={INPUT_CLASS}
                    >
                      <option value="INR">₹ INR — Indian Rupee (UPI / Domestic)</option>
                      <option value="USD">$ USD — US Dollar (Global / Stripe)</option>
                    </select>
                  </div>

                  <div className="rounded-xl border border-amber-400/20 bg-amber-400/5 p-3 text-xs text-amber-200/90 leading-relaxed">
                    🎁 <strong>Trial Inclusions:</strong> 15 Team Seats, 500 Product SKUs, Full Stock Ledger &amp; Audit capabilities without credit card upfront.
                  </div>
                </div>
              </fieldset>

              {/* Terms Checkbox */}
              <div className="flex items-start gap-2.5 pt-2 text-xs text-slate-400">
                <input
                  type="checkbox"
                  id="agree-terms"
                  name="agreeTerms"
                  checked={agreeTerms}
                  onChange={(e) => setAgreeTerms(e.target.checked)}
                  className="mwg-accent-control mt-0.5 h-4 w-4 rounded border-white/20 bg-slate-950 focus-visible:ring-2 focus-visible:ring-amber-400/50"
                />
                <label htmlFor="agree-terms" className="cursor-pointer leading-relaxed">
                  I agree to the <span className="text-white hover:underline">Terms of Service</span>,{" "}
                  <span className="text-white hover:underline">Privacy Policy</span>, and strict multi-tenant data governance.
                </label>
              </div>

              {/* Submit Button */}
              <button
                type="submit"
                disabled={loading}
                className="w-full min-h-[48px] rounded-2xl bg-gradient-to-r from-amber-300 to-orange-500 py-3.5 text-xs font-black uppercase tracking-wider text-slate-950 hover:from-amber-200 hover:to-orange-400 disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-300 transition shadow-xl shadow-amber-500/20"
              >
                {loading ? "Provisioning Isolated Workspace…" : "Launch Workspace & Start Trial →"}
              </button>
            </form>
          )}

          {/* Footer Link */}
          <div className="border-t border-white/10 pt-4 text-center text-xs text-slate-400">
            Already have an organization workspace?{" "}
            <Link href="/login" className="font-semibold text-amber-400 hover:text-amber-300 transition">
              Sign in here
            </Link>
          </div>
        </div>
      </div>
    </div>
  );
}
