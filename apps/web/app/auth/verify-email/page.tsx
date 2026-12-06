"use client";

import React, { useState, useEffect, Suspense } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import {
  AuthBackground,
  AuthCard,
  BrandLogo,
  AuthButton,
  ErrorBox,
} from "@/app/auth/login/page";
import Link from "next/link";

function VerifyEmailContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const userId = Number(searchParams?.get("userId") ?? "0");
  const autoResend = searchParams?.get("resend") === "1";

  const [otp, setOtp] = useState(["", "", "", "", "", ""]);
  const [loading, setLoading] = useState(false);
  const [resending, setResending] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [countdown, setCountdown] = useState(0);

  // Auto-resend if coming from login with unverified email
  useEffect(() => {
    if (autoResend && userId) {
      handleResend();
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (countdown > 0) {
      const t = setTimeout(() => setCountdown((c) => c - 1), 1000);
      return () => clearTimeout(t);
    }
  }, [countdown]);

  function handleOtpChange(idx: number, val: string) {
    const digit = val.replace(/\D/, "").slice(-1);
    const next = [...otp];
    next[idx] = digit;
    setOtp(next);
    if (digit && idx < 5) {
      document.getElementById(`otp-${idx + 1}`)?.focus();
    }
  }

  function handleOtpKeyDown(idx: number, e: React.KeyboardEvent) {
    if (e.key === "Backspace" && !otp[idx] && idx > 0) {
      document.getElementById(`otp-${idx - 1}`)?.focus();
    }
  }

  function handleOtpPaste(e: React.ClipboardEvent) {
    const text = e.clipboardData.getData("text").replace(/\D/g, "").slice(0, 6);
    if (text.length) {
      setOtp(text.padEnd(6, "").split("").slice(0, 6));
      document.getElementById(`otp-${Math.min(text.length - 1, 5)}`)?.focus();
      e.preventDefault();
    }
  }

  async function handleVerify(e: React.FormEvent) {
    e.preventDefault();
    const code = otp.join("");
    if (code.length !== 6) {
      setError("Please enter all 6 digits.");
      return;
    }
    setError("");
    setLoading(true);
    try {
      const res = await fetch("/api/auth/verify-email", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId, otp: code }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? "Verification failed.");
        return;
      }
      setSuccess("Email verified! Redirecting to sign in…");
      setTimeout(() => router.push("/auth/login?verified=1"), 2000);
    } catch {
      setError("Network error. Please try again.");
    } finally {
      setLoading(false);
    }
  }

  async function handleResend() {
    if (countdown > 0 || resending) return;
    setResending(true);
    setError("");
    try {
      const res = await fetch("/api/auth/verify-email", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? "Failed to resend.");
        return;
      }
      setSuccess("New code sent! Check your email.");
      setCountdown(60);
    } catch {
      setError("Network error. Please try again.");
    } finally {
      setResending(false);
    }
  }

  return (
    <AuthBackground>
      <AuthCard>
        <BrandLogo />

        <div style={{ textAlign: "center", marginBottom: 24 }}>
          <h1 style={{ fontSize: 24, fontWeight: 900, letterSpacing: "-0.02em", color: "var(--bk-ink)", margin: "0 0 6px" }}>
            Verify your email
          </h1>
          <p style={{ fontSize: 13, color: "var(--bk-muted)", lineHeight: 1.5 }}>
            We sent a 6-digit code to your email address.<br />
            Enter it below — it expires in 15 minutes.
          </p>
        </div>

        {success ? (
          <div
            style={{
              background: "var(--bk-success-soft)",
              border: "3px solid var(--bk-line)",
              borderRadius: 0,
              boxShadow: "4px 4px 0 var(--bk-shadow)",
              padding: "16px",
              textAlign: "center",
              color: "var(--bk-success)",
              fontWeight: 600,
              fontSize: 14,
            }}
          >
            ✓ {success}
          </div>
        ) : (
          <form onSubmit={handleVerify} style={{ display: "flex", flexDirection: "column", gap: 20 }}>
            {error && <ErrorBox message={error} />}

            {/* OTP input boxes */}
            <div
              style={{ display: "flex", gap: 8, justifyContent: "center" }}
              onPaste={handleOtpPaste}
            >
              {otp.map((digit, idx) => (
                <input
                  key={idx}
                  id={`otp-${idx}`}
                  type="text"
                  inputMode="numeric"
                  maxLength={1}
                  value={digit}
                  onChange={(e) => handleOtpChange(idx, e.target.value)}
                  onKeyDown={(e) => handleOtpKeyDown(idx, e)}
                  disabled={loading}
                  style={{
                    width: 44,
                    height: 52,
                    textAlign: "center",
                    fontSize: 22,
                    fontWeight: 900,
                    color: "var(--bk-ink)",
                    background: digit ? "var(--bk-brand-soft)" : "var(--bk-paper)",
                    border: "3px solid var(--bk-line)",
                    borderColor: digit ? "var(--bk-brand)" : "var(--bk-line)",
                    borderRadius: 0,
                    outline: "none",
                    boxShadow: "4px 4px 0 var(--bk-shadow)",
                    transition: "transform 140ms ease, box-shadow 140ms ease",
                    caretColor: "var(--bk-brand)",
                  }}
                />
              ))}
            </div>

            <AuthButton type="submit" loading={loading}>
              Verify Email
            </AuthButton>

            <div style={{ textAlign: "center" }}>
              <button
                type="button"
                onClick={handleResend}
                disabled={countdown > 0 || resending}
                style={{
                  background: "none",
                  border: "none",
                  cursor: countdown > 0 ? "default" : "pointer",
                  fontSize: 13,
                  color: countdown > 0 ? "var(--bk-muted)" : "var(--bk-brand-text)",
                  fontWeight: 500,
                }}
              >
                {resending
                  ? "Sending…"
                  : countdown > 0
                  ? `Resend code in ${countdown}s`
                  : "Resend code"}
              </button>
            </div>
          </form>
        )}

        <p
          style={{
            textAlign: "center",
            fontSize: 12,
            color: "var(--bk-muted)",
            marginTop: 20,
          }}
        >
          <Link href="/auth/login" style={{ color: "var(--bk-brand-text)", textDecoration: "none" }}>
            ← Back to Sign In
          </Link>
        </p>
      </AuthCard>
    </AuthBackground>
  );
}

export default function VerifyEmailPage() {
  return (
    <Suspense fallback={null}>
      <VerifyEmailContent />
    </Suspense>
  );
}
