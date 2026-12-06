"use client";

/**
 * Hidden administrator sign-in. Not linked from public UI.
 * Security is enforced server-side (role separation, proxy /admin gate,
 * admin-login origin check, rate limits, JWT). This route is only a separate entry point.
 */

import React, { Suspense, useState } from "react";
import { useRouter } from "next/navigation";
import { useAuth } from "@/lib/auth/context";
import {
  AuthBackground,
  AuthButton,
  AuthCard,
  AuthInput,
  BrandLogo,
  ErrorBox,
  IconEye,
  IconLock,
  IconUser,
  ArrowRight,
} from "../login/page";

function AdminLoginForm() {
  const router = useRouter();
  const { refresh } = useAuth();
  const [admin, setAdmin] = useState({ username: "", password: "", accessKey: "" });
  const [showPw, setShowPw] = useState(false);
  const [showKey, setShowKey] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  async function signIn() {
    setError("");
    if (!admin.username.trim() || !admin.password) {
      setError("Enter both your username and password.");
      return;
    }
    setLoading(true);
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: admin.username.trim(),
          password: admin.password,
          rememberMe: false,
          expectedRole: "admin",
          adminAccessKey: admin.accessKey,
        }),
        credentials: "include",
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? "Sign-in failed.");
        return;
      }
      await refresh();
      router.push(data.redirectTo ?? "/admin");
    } catch {
      setError("Network error. Please try again.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <AuthBackground>
      <div className="mx-auto max-w-lg">
        <BrandLogo />
        <AuthCard className="bk-card--warning">
          <p className="bk-eyebrow mb-2">ADMIN CONSOLE</p>
          <h1 className="text-2xl font-black text-[var(--bk-ink)]">Administrator sign in</h1>
          <p className="mt-1 text-xs text-[var(--bk-muted)]">
            Authorized administrators only. Activity is logged.
          </p>

          <form
            className="mt-6 flex flex-col gap-4"
            onSubmit={(e) => {
              e.preventDefault();
              void signIn();
            }}
          >
            {error && <ErrorBox message={error} />}

            <AuthInput
              placeholder="Admin username"
              value={admin.username}
              onChange={(v) => setAdmin((p) => ({ ...p, username: v }))}
              icon={<IconUser />}
              disabled={loading}
              autoComplete="username"
            />
            <AuthInput
              type={showPw ? "text" : "password"}
              placeholder="Admin password"
              value={admin.password}
              onChange={(v) => setAdmin((p) => ({ ...p, password: v }))}
              icon={<IconLock />}
              right={
                <button type="button" aria-label="Toggle password visibility" onClick={() => setShowPw((v) => !v)}>
                  <IconEye open={showPw} />
                </button>
              }
              disabled={loading}
              autoComplete="current-password"
            />
            <AuthInput
              type={showKey ? "text" : "password"}
              placeholder="Admin access key"
              value={admin.accessKey}
              onChange={(v) => setAdmin((p) => ({ ...p, accessKey: v }))}
              icon={<IconLock />}
              right={
                <button type="button" aria-label="Toggle access key visibility" onClick={() => setShowKey((v) => !v)}>
                  <IconEye open={showKey} />
                </button>
              }
              disabled={loading}
              autoComplete="off"
            />

            <AuthButton type="submit" loading={loading} variant="secondary">
              <span>Open admin console</span>
              <ArrowRight />
            </AuthButton>
          </form>

          <p className="mt-5 text-center text-xs text-[var(--bk-muted)]">
            Regular accounts are rejected by the server.
          </p>
        </AuthCard>
      </div>
    </AuthBackground>
  );
}

export default function AdminLoginPage() {
  return (
    <Suspense fallback={null}>
      <AdminLoginForm />
    </Suspense>
  );
}
