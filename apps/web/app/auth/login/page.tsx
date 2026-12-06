"use client";

/**
 * Public entry screen for BETA (users only).
 * Admin sign-in lives on a separate, unlinked route and is also enforced
 * server-side (role separation + proxy /admin gate + admin-login origin check).
 */

import React, { Suspense, useState } from "react";
import Image from "next/image";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useAuth } from "@/lib/auth/context";

const cx = (...parts: Array<string | false | null | undefined>) =>
  parts.filter(Boolean).join(" ");

// ── Shared auth layout (also used by sign-up / password / verification) ────────

export function AuthBackground({ children }: { children: React.ReactNode }) {
  return (
    <main className="bk-app flex min-h-screen items-center justify-center px-4 py-10">
      <div className="w-full max-w-5xl">{children}</div>
    </main>
  );
}

export function AuthCard({
  children,
  className,
}: {
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={cx("bk-card bk-frame bk-press p-6 sm:p-8", className)}>
      {children}
    </div>
  );
}

export function BrandLogo() {
  return (
    <div className="mb-7 flex flex-col items-center gap-3 text-center">
      <div className="bk-frame--thin flex h-14 w-14 items-center justify-center bg-[var(--bk-brand-soft)] p-1">
        <Image src="/beta-mark.png" alt="" width={44} height={44} aria-hidden="true" />
      </div>
      <div>
        <p className="bk-label">BETA · AI HALLUCINATION FIREWALL</p>
        <p className="mt-1 text-xs text-[var(--bk-muted)]">
          Generate an answer, then verify every claim.
        </p>
      </div>
    </div>
  );
}

export function AuthInput({
  id,
  type = "text",
  placeholder,
  value,
  onChange,
  icon,
  right,
  error,
  disabled,
  autoComplete,
}: {
  id?: string;
  type?: string;
  placeholder?: string;
  value: string;
  onChange: (v: string) => void;
  icon?: React.ReactNode;
  right?: React.ReactNode;
  error?: string;
  disabled?: boolean;
  autoComplete?: string;
}) {
  return (
    <div>
      <div className="relative">
        {icon && (
          <span className="absolute left-3 top-1/2 flex -translate-y-1/2 text-[var(--bk-muted)]">
            {icon}
          </span>
        )}
        <input
          id={id}
          type={type}
          placeholder={placeholder}
          value={value}
          disabled={disabled}
          autoComplete={autoComplete}
          onChange={(e) => onChange(e.target.value)}
          aria-invalid={Boolean(error)}
          className={cx("bk-input w-full", Boolean(icon) && "pl-10", Boolean(icon || right) && "pr-10")}
          style={error ? { borderColor: "var(--bk-risk-text)" } : undefined}
        />
        {right && (
          <span className="absolute right-3 top-1/2 flex -translate-y-1/2 cursor-pointer text-[var(--bk-muted)]">
            {right}
          </span>
        )}
      </div>
      {error && <p className="mt-1 text-[11px] font-bold text-[var(--bk-risk-text)]">{error}</p>}
    </div>
  );
}

export function AuthButton({
  children,
  onClick,
  type = "button",
  loading = false,
  disabled = false,
  variant = "primary",
}: {
  children: React.ReactNode;
  onClick?: () => void;
  type?: "button" | "submit";
  loading?: boolean;
  disabled?: boolean;
  variant?: "primary" | "secondary";
}) {
  return (
    <button
      type={type}
      onClick={onClick}
      disabled={disabled || loading}
      className={cx(
        "bk-btn bk-press w-full justify-center",
        variant === "secondary" && "bk-btn--paper"
      )}
    >
      {loading ? "Please wait…" : children}
    </button>
  );
}

// ── Icons ─────────────────────────────────────────────────────────────────────

export function IconUser() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
      <path strokeLinecap="round" strokeLinejoin="round" d="M20 21v-2a4 4 0 00-4-4H8a4 4 0 00-4 4v2" />
      <circle cx="12" cy="7" r="4" />
    </svg>
  );
}

export function IconLock() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
      <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
      <path strokeLinecap="round" strokeLinejoin="round" d="M7 11V7a5 5 0 0110 0v4" />
    </svg>
  );
}

export function IconEye({ open }: { open: boolean }) {
  if (open) {
    return (
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
        <path strokeLinecap="round" strokeLinejoin="round" d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
        <circle cx="12" cy="12" r="3" />
      </svg>
    );
  }
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
      <path strokeLinecap="round" strokeLinejoin="round" d="M3 3l18 18M10.6 10.6a3 3 0 004.24 4.24M9.9 4.24A9.1 9.1 0 0112 4c7 0 11 8 11 8a18.5 18.5 0 01-2.16 3.19M6.1 6.1A18.5 18.5 0 001 12s4 8 11 8a18.4 18.4 0 005.06-5.94" />
    </svg>
  );
}

export function ArrowRight() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
      <path strokeLinecap="round" strokeLinejoin="round" d="M5 12h14M12 5l7 7-7 7" />
    </svg>
  );
}

export function ErrorBox({ message }: { message: string }) {
  return (
    <div
      role="alert"
      className="bk-panel bk-panel--risk text-xs font-bold"
    >
      {message}
    </div>
  );
}

// ── Login screen ─────────────────────────────────────────────────────────────

function LoginForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { refresh } = useAuth();
  const requestedRedirect = searchParams?.get("redirect") ?? "";
  const justRegistered = searchParams?.get("registered") === "1";
  const safeRedirect =
    requestedRedirect.startsWith("/") && !requestedRedirect.startsWith("/admin")
      ? requestedRedirect
      : "";

  const [user, setUser] = useState({ username: "", password: "" });
  const [showUserPw, setShowUserPw] = useState(false);
  const [rememberMe, setRememberMe] = useState(false);
  const [userLoading, setUserLoading] = useState(false);
  const [userError, setUserError] = useState("");

  async function signIn() {
    setUserError("");
    if (!user.username.trim() || !user.password) {
      setUserError("Enter both your username and password.");
      return;
    }
    setUserLoading(true);
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: user.username.trim(),
          password: user.password,
          rememberMe,
          expectedRole: "user",
        }),
        credentials: "include",
      });
      const data = await res.json();
      if (!res.ok) {
        setUserError(data.error ?? "Sign-in failed.");
        return;
      }
      await refresh();
      router.push(data.redirectTo ?? (safeRedirect || "/"));
    } catch {
      setUserError("Network error. Please try again.");
    } finally {
      setUserLoading(false);
    }
  }

  return (
    <AuthBackground>
      <div className="mx-auto max-w-lg">
        <BrandLogo />

        {justRegistered && (
          <div className="bk-panel bk-panel--success mb-5 text-xs font-bold">
            Account created. Sign in below to start using BETA.
          </div>
        )}

        <AuthCard>
          <p className="bk-eyebrow mb-2">USER ACCESS</p>
          <h1 className="text-2xl font-black text-[var(--bk-ink)]">Welcome back</h1>
          <p className="mt-1 text-xs text-[var(--bk-muted)]">
            Sign in to ask questions and verify answers. New here? Create an account.
          </p>

          <form
            className="mt-6 flex flex-col gap-4"
            onSubmit={(e) => {
              e.preventDefault();
              void signIn();
            }}
          >
            {userError && <ErrorBox message={userError} />}

            <AuthInput
              placeholder="Username or email"
              value={user.username}
              onChange={(v) => setUser((p) => ({ ...p, username: v }))}
              icon={<IconUser />}
              disabled={userLoading}
              autoComplete="username"
            />
            <AuthInput
              type={showUserPw ? "text" : "password"}
              placeholder="Password"
              value={user.password}
              onChange={(v) => setUser((p) => ({ ...p, password: v }))}
              icon={<IconLock />}
              right={
                <button type="button" aria-label="Toggle password visibility" onClick={() => setShowUserPw((v) => !v)}>
                  <IconEye open={showUserPw} />
                </button>
              }
              disabled={userLoading}
              autoComplete="current-password"
            />

            <div className="flex items-center justify-between text-xs">
              <label className="flex cursor-pointer items-center gap-2 text-[var(--bk-muted)]">
                <input
                  type="checkbox"
                  checked={rememberMe}
                  onChange={(e) => setRememberMe(e.target.checked)}
                  className="h-4 w-4 accent-[var(--bk-brand)]"
                />
                Remember me
              </label>
              <Link href="/auth/forgot-password" className="font-bold text-[var(--bk-brand-text)] hover:underline">
                Forgot password?
              </Link>
            </div>

            <AuthButton type="submit" loading={userLoading}>
              <span>Sign in</span>
              <ArrowRight />
            </AuthButton>
          </form>

          <p className="mt-5 text-center text-xs text-[var(--bk-muted)]">
            No account?{" "}
            <Link href="/auth/signup" className="font-black text-[var(--bk-brand-text)] hover:underline">
              Create one
            </Link>
          </p>
        </AuthCard>

        <p className="mt-6 text-center text-[11px] text-[var(--bk-muted)]">
          After sign-in you land on the home page. Chat, Dashboard, Status and Compare are in the top navigation.
        </p>
      </div>
    </AuthBackground>
  );
}

export default function LoginPage() {
  return (
    <Suspense fallback={null}>
      <LoginForm />
    </Suspense>
  );
}
