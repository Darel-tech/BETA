"use client";

import React, { useState, Suspense } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useAuth } from "@/lib/auth/context";

// ── Shared Auth Layout ────────────────────────────────────────────────────────

function AuthBackground({ children }: { children: React.ReactNode }) {
  return (
    <main className="bk-app flex min-h-screen items-center justify-center p-4">
      {children}
    </main>
  );
}

function AuthCard({ children }: { children: React.ReactNode }) {
  return (
    <div
      className="bk-card bk-frame bk-card--brand relative w-full max-w-sm"
      style={{ padding: "32px 28px" }}
    >
      {children}
    </div>
  );
}

function BrandLogo() {
  return (
    <div className="mb-6 flex flex-col items-center text-center">
      <div className="bk-frame grid h-20 w-20 place-items-center bg-white p-1">
        <img
          src="/beta-mark.png"
          alt="BETA"
          width={80}
          height={80}
          className="h-full w-full object-contain"
        />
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
}) {
  return (
    <div>
      <div style={{ position: "relative" }}>
        {icon && (
          <span
            style={{
              position: "absolute",
              left: 14,
              top: "50%",
              transform: "translateY(-50%)",
              color: "var(--bk-muted)",
              display: "flex",
              pointerEvents: "none",
            }}
          >
            {icon}
          </span>
        )}
        <input
          id={id}
          type={type}
          placeholder={placeholder}
          value={value}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
          className="bk-input"
          style={{
            paddingLeft: icon ? 42 : undefined,
            paddingRight: right ? 44 : undefined,
            fontSize: 14,
            ...(error ? { borderColor: "var(--bk-risk)", background: "var(--bk-risk-soft)" } : {}),
          }}
        />
        {right && (
          <span
            style={{
              position: "absolute",
              right: 14,
              top: "50%",
              transform: "translateY(-50%)",
              color: "var(--bk-muted)",
              display: "flex",
              cursor: "pointer",
            }}
          >
            {right}
          </span>
        )}
      </div>
      {error && (
        <p
          style={{
            fontSize: 11,
            fontWeight: 700,
            color: "var(--bk-risk-text)",
            marginTop: 6,
          }}
        >
          {error}
        </p>
      )}
    </div>
  );
}

export function AuthButton({
  children,
  onClick,
  type = "button",
  loading = false,
  disabled = false,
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
      className="bk-btn bk-press w-full"
      style={{ padding: "0.85rem 1.1rem" }}
    >
      {loading ? (
        <>
          <svg
            className="animate-spin"
            width="14"
            height="14"
            fill="none"
            viewBox="0 0 24 24"
            aria-hidden="true"
          >
            <circle
              className="opacity-25"
              cx="12"
              cy="12"
              r="10"
              stroke="currentColor"
              strokeWidth="4"
            />
            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
          </svg>
          Please wait…
        </>
      ) : (
        children
      )}
    </button>
  );
}

// ── Icons ─────────────────────────────────────────────────────────────────────

function IconUser() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <path strokeLinecap="round" strokeLinejoin="round" d="M20 21v-2a4 4 0 00-4-4H8a4 4 0 00-4 4v2" />
      <circle cx="12" cy="7" r="4" />
    </svg>
  );
}

function IconLock() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
      <path strokeLinecap="round" strokeLinejoin="round" d="M7 11V7a5 5 0 0110 0v4" />
    </svg>
  );
}

function IconEye({ open }: { open: boolean }) {
  return open ? (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <path strokeLinecap="round" strokeLinejoin="round" d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  ) : (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <path strokeLinecap="round" strokeLinejoin="round" d="M17.94 17.94A10.07 10.07 0 0112 20c-7 0-11-8-11-8a18.45 18.45 0 015.06-5.94M9.9 4.24A9.12 9.12 0 0112 4c7 0 11 8 11 8a18.5 18.5 0 01-2.16 3.19m-6.72-1.07a3 3 0 11-4.24-4.24" />
      <line x1="1" y1="1" x2="23" y2="23" />
    </svg>
  );
}

function ArrowRight() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
      <path strokeLinecap="round" strokeLinejoin="round" d="M5 12h14M12 5l7 7-7 7" />
    </svg>
  );
}

function ErrorBox({ message }: { message: string }) {
  return (
    <div
      className="bk-panel bk-panel--risk"
      style={{ padding: "10px 14px", fontSize: 13, fontWeight: 600 }}
    >
      {message}
    </div>
  );
}

// ── LOGIN PAGE ────────────────────────────────────────────────────────────────

function LoginForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { refresh } = useAuth();
  // Admin sign-in lives on a separate, unlinked route and is enforced
  // server-side. Never let a crafted public-login redirect target /admin.
  const requestedRedirect = searchParams?.get("redirect") ?? null;
  const redirectTo =
    requestedRedirect?.startsWith("/") && !requestedRedirect.startsWith("/admin")
      ? requestedRedirect
      : null;

  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [showPw, setShowPw] = useState(false);
  const [rememberMe, setRememberMe] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    if (!username.trim() || !password) {
      setError("Please enter your username and password.");
      return;
    }
    setLoading(true);
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: username.trim(), password, rememberMe }),
        credentials: "include",
      });
      const data = await res.json();

      if (!res.ok) {
        if (data.code === "EMAIL_NOT_VERIFIED") {
          router.push(`/auth/verify-email?userId=${data.userId}&resend=1`);
          return;
        }
        setError(data.error ?? "Login failed.");
        return;
      }

      await refresh();
      router.push(redirectTo ?? data.redirectTo ?? "/chat");
    } catch {
      setError("Network error. Please try again.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <AuthBackground>
      <AuthCard>
        <BrandLogo />

        <p className="bk-eyebrow" style={{ textAlign: "center", marginBottom: 8 }}>
          AI Hallucination Firewall
        </p>
        <h1
          style={{
            fontSize: 26,
            fontWeight: 900,
            letterSpacing: "-0.02em",
            color: "var(--bk-ink)",
            textAlign: "center",
            margin: "0 0 6px",
          }}
        >
          Welcome Back
        </h1>
        <p
          style={{
            fontSize: 13,
            color: "var(--bk-muted)",
            textAlign: "center",
            marginBottom: 24,
          }}
        >
          Sign in to continue
        </p>

        <form onSubmit={handleSubmit} style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          {error && <ErrorBox message={error} />}

          <AuthInput
            placeholder="Username or Email"
            value={username}
            onChange={setUsername}
            icon={<IconUser />}
            disabled={loading}
          />

          <AuthInput
            type={showPw ? "text" : "password"}
            placeholder="Password"
            value={password}
            onChange={setPassword}
            icon={<IconLock />}
            right={
              <span onClick={() => setShowPw((p) => !p)}>
                <IconEye open={showPw} />
              </span>
            }
            disabled={loading}
          />

          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
            }}
          >
            <label
              style={{
                display: "flex",
                alignItems: "center",
                gap: 8,
                fontSize: 12,
                fontWeight: 600,
                color: "var(--bk-muted)",
                cursor: "pointer",
                userSelect: "none",
              }}
            >
              <input
                type="checkbox"
                checked={rememberMe}
                onChange={(e) => setRememberMe(e.target.checked)}
                style={{
                  width: 15,
                  height: 15,
                  accentColor: "var(--bk-brand)",
                }}
              />
              Remember Me
            </label>
            <Link
              href="/auth/forgot-password"
              style={{
                fontSize: 12,
                fontWeight: 700,
                color: "var(--bk-brand-text)",
                textDecoration: "none",
              }}
            >
              Forgot Password?
            </Link>
          </div>

          <div style={{ marginTop: 4 }}>
            <AuthButton type="submit" loading={loading}>
              <span>Login</span>
              <ArrowRight />
            </AuthButton>
          </div>
        </form>

        <p
          style={{
            textAlign: "center",
            fontSize: 13,
            color: "var(--bk-muted)",
            marginTop: 20,
            paddingTop: 16,
            borderTop: "3px solid var(--bk-line)",
          }}
        >
          Don&apos;t have an account?{" "}
          <Link
            href="/auth/signup"
            style={{ color: "var(--bk-brand-text)", fontWeight: 800, textDecoration: "none" }}
          >
            Sign Up
          </Link>
        </p>
      </AuthCard>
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

// ── Re-exports for other auth pages ──────────────────────────────────────────
export { AuthBackground, AuthCard, BrandLogo, IconUser, IconLock, IconEye, ArrowRight, ErrorBox };
