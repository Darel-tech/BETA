"use client";

import React, { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useAuth } from "@/lib/auth/context";

interface User {
  id: number;
  username: string;
  email: string;
  role: "user" | "admin";
  email_verified: number;
  is_active: number;
  created_at: string;
}

interface SystemLog {
  id: number;
  level: "info" | "warn" | "error" | "security";
  category: string;
  message: string;
  username?: string;
  ip_address?: string;
  created_at: string;
}

interface QueryLog {
  id: number;
  username?: string;
  question: string;
  source_model: string;
  verdict: "trustworthy" | "uncertain" | "needs_correction";
  confidence: number | null;
  evidence_count: number;
  latency_ms: number | null;
  was_corrected: number;
  corrected_answer?: string | null;
  created_at: string;
}

interface RateLimitConfig {
  action: string;
  max_attempts: number;
  window_seconds: number;
  description?: string;
}

interface ActiveBlock {
  key: string;
  action: string;
  attempts: number;
  window_start: string;
  reset_at: string;
}

type TabType = "users" | "telemetry" | "queries" | "ratelimits" | "logs";

interface OverviewMetrics {
  totalQueries: number;
  hallucinations: number;
  totalLogs: number;
  securityAlerts: number;
  tokenCalls?: number;
  inputTokens?: number;
  outputTokens?: number;
}

export default function AdminPanel() {
  const { user, loading, logout } = useAuth();
  const router = useRouter();

  const [activeTab, setActiveTab] = useState<TabType>("users");
  const [users, setUsers] = useState<User[]>([]);
  const [logs, setLogs] = useState<SystemLog[]>([]);
  const [queries, setQueries] = useState<QueryLog[]>([]);
  const [rateConfigs, setRateConfigs] = useState<RateLimitConfig[]>([]);
  const [activeBlocks, setActiveBlocks] = useState<ActiveBlock[]>([]);
  const [overviewMetrics, setOverviewMetrics] = useState<OverviewMetrics | null>(null);
  const [tokenByModel, setTokenByModel] = useState<Array<{ model: string; calls: number; input_tokens: number; output_tokens: number }>>([]);

  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [updating, setUpdating] = useState<number | null>(null);

  // Edit modal for rate limits
  const [editingConfig, setEditingConfig] = useState<RateLimitConfig | null>(null);

  useEffect(() => {
    if (!loading) {
      if (!user) { router.push("/auth/login"); return; }
      if (user.role !== "admin") { router.push("/"); return; }
      loadTabData(activeTab);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user, loading, activeTab]);

  async function loadTabData(tab: TabType) {
    setError("");
    try {
      if (tab === "users") {
        const res = await fetch("/api/admin/users", { credentials: "include" });
        const d = await res.json();
        setUsers(d.users || []);
      } else if (tab === "telemetry") {
        const res = await fetch("/api/admin/telemetry?type=overview", { credentials: "include" });
        const d = await res.json();
        setOverviewMetrics(d.metrics);
        setTokenByModel(d.tokenByModel || []);
        setQueries(d.recentQueries || []);
        setLogs(d.recentLogs || []);
      } else if (tab === "queries") {
        const res = await fetch("/api/admin/telemetry?type=queries", { credentials: "include" });
        const d = await res.json();
        setQueries(d.queries || []);
      } else if (tab === "ratelimits") {
        const res = await fetch("/api/admin/telemetry?type=ratelimits", { credentials: "include" });
        const d = await res.json();
        setRateConfigs(d.configs || []);
        setActiveBlocks(d.activeBlocks || []);
      } else if (tab === "logs") {
        const res = await fetch("/api/admin/telemetry?type=logs", { credentials: "include" });
        const d = await res.json();
        setLogs(d.logs || []);
      }
    } catch {
      setError("Failed to load data.");
    }
  }

  async function toggleActive(userId: number, current: number) {
    setUpdating(userId);
    try {
      const res = await fetch("/api/admin/users", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId, field: "is_active", value: current ? 0 : 1 }),
        credentials: "include",
      });
      if (res.ok) loadTabData("users");
    } finally {
      setUpdating(null);
    }
  }

  async function toggleRole(userId: number, currentRole: string) {
    setUpdating(userId);
    try {
      const res = await fetch("/api/admin/users", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId, field: "role", value: currentRole === "admin" ? "user" : "admin" }),
        credentials: "include",
      });
      if (res.ok) loadTabData("users");
    } finally {
      setUpdating(null);
    }
  }

  async function handleSaveRateConfig(e: React.FormEvent) {
    e.preventDefault();
    if (!editingConfig) return;
    try {
      const res = await fetch("/api/admin/telemetry", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(editingConfig),
        credentials: "include",
      });
      if (res.ok) {
        setSuccess(`Rate limit config for ${editingConfig.action} updated.`);
        setEditingConfig(null);
        loadTabData("ratelimits");
        setTimeout(() => setSuccess(""), 4000);
      }
    } catch {
      setError("Failed to update rate limit.");
    }
  }

  async function handleUnblock(key: string, action: string) {
    try {
      const res = await fetch(`/api/admin/telemetry?key=${encodeURIComponent(key)}&action=${action}`, {
        method: "DELETE",
        credentials: "include",
      });
      if (res.ok) {
        setSuccess(`Key ${key} unblocked.`);
        loadTabData("ratelimits");
        setTimeout(() => setSuccess(""), 3000);
      }
    } catch {
      setError("Failed to unblock key.");
    }
  }

  if (loading) {
    return (
      <div style={{ minHeight: "100vh", background: "var(--bk-bg)", display: "flex", alignItems: "center", justifyContent: "center" }}>
        <div style={{ color: "var(--bk-muted)", fontSize: 14 }}>Authenticating…</div>
      </div>
    );
  }

  return (
    <div style={{ minHeight: "100vh", background: "var(--bk-bg)", color: "var(--bk-ink)" }}>
      {/* Top Navbar */}
      <nav
        style={{
          position: "sticky", top: 0, zIndex: 50,
          background: "var(--bk-paper)",
          backdropFilter: "blur(16px)",
          borderBottom: "1px solid var(--bk-line)",
          display: "flex", alignItems: "center", justifyContent: "space-between",
          padding: "12px 28px",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
          <div
            style={{
              width: 34, height: 34, borderRadius: 10,
              background: "var(--bk-brand)",
              display: "flex", alignItems: "center", justifyContent: "center",
            }}
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2.5">
              <path strokeLinecap="round" strokeLinejoin="round" d="M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z" />
            </svg>
          </div>
          <div>
            <span style={{ fontWeight: 800, fontSize: 16, color: "var(--bk-ink)" }}>BETA Command Center</span>
            <span style={{ fontSize: 11, color: "var(--bk-brand-text)", marginLeft: 8, fontWeight: 700 }}>Admin Portal</span>
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 16 }}>
          <span style={{ fontSize: 13, color: "var(--bk-muted)" }}>
            Admin: <strong style={{ color: "var(--bk-ink)" }}>{user?.username}</strong>
          </span>
          <button
            onClick={logout}
            style={{
              padding: "7px 18px", borderRadius: 999,
              background: "var(--bk-risk-soft)",
              border: "1px solid var(--bk-risk)",
              color: "var(--bk-risk-text)", fontSize: 13, fontWeight: 600,
              cursor: "pointer",
            }}
          >
            Sign Out
          </button>
        </div>
      </nav>

      <div style={{ maxWidth: 1200, margin: "0 auto", padding: "28px 20px" }}>
        {/* Navigation Tabs */}
        <div style={{ display: "flex", gap: 10, borderBottom: "1px solid var(--bk-line)", paddingBottom: 14, marginBottom: 24, overflowX: "auto" }}>
          {[
            { id: "users", label: "👥 User Accounts" },
            { id: "telemetry", label: "📊 System Overview" },
            { id: "queries", label: "🛡️ Hallucination & Query Logs" },
            { id: "ratelimits", label: "⏱️ Rate Limit Controls" },
            { id: "logs", label: "📜 System Audit Logs" },
          ].map((tab) => (
            <button
              key={tab.id}
              onClick={() => setActiveTab(tab.id as TabType)}
              style={{
                padding: "8px 18px",
                borderRadius: 999,
                fontSize: 13,
                fontWeight: 600,
                border: "none",
                cursor: "pointer",
                background: activeTab === tab.id ? "var(--bk-brand)" : "rgba(255,255,255,0.7)",
                color: activeTab === tab.id ? "#fff" : "var(--bk-muted)",
                boxShadow: activeTab === tab.id ? "0 4px 12px var(--bk-brand)" : "none",
                transition: "all 0.2s",
              }}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {success && (
          <div style={{ background: "var(--bk-success-soft)", border: "1px solid var(--bk-success)", color: "var(--bk-success-text)", padding: "10px 16px", borderRadius: 12, marginBottom: 16, fontSize: 13 }}>
            ✓ {success}
          </div>
        )}
        {error && (
          <div style={{ background: "var(--bk-risk-soft)", border: "1px solid var(--bk-risk)", color: "var(--bk-risk-text)", padding: "10px 16px", borderRadius: 12, marginBottom: 16, fontSize: 13 }}>
            ⚠️ {error}
          </div>
        )}

        {/* ── TAB 1: USERS ── */}
        {activeTab === "users" && (
          <div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 16, marginBottom: 24 }}>
              {[
                { label: "Total Users", val: users.length, col: "var(--bk-brand-text)" },
                { label: "Admins", val: users.filter(u => u.role === "admin").length, col: "var(--bk-warning-text)" },
                { label: "Active", val: users.filter(u => u.is_active).length, col: "var(--bk-success-text)" },
                { label: "Verified Emails", val: users.filter(u => u.email_verified).length, col: "#2F6BFF" },
              ].map((m) => (
                <div key={m.label} style={{ background: "var(--bk-paper)", padding: 18, borderRadius: 16, border: "1px solid var(--bk-line)" }}>
                  <div style={{ fontSize: 11, fontWeight: 700, color: "var(--bk-muted)", textTransform: "uppercase" }}>{m.label}</div>
                  <div style={{ fontSize: 28, fontWeight: 800, color: m.col, marginTop: 4 }}>{m.val}</div>
                </div>
              ))}
            </div>

            <div style={{ background: "var(--bk-paper)", borderRadius: 20, border: "1px solid var(--bk-line)", overflow: "hidden" }}>
              <div style={{ padding: "18px 24px", borderBottom: "1px solid var(--bk-line)", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <h2 style={{ fontSize: 15, fontWeight: 700 }}>Registered Users</h2>
                <button onClick={() => loadTabData("users")} style={{ padding: "6px 14px", borderRadius: 999, background: "var(--bk-brand-soft)", border: "1px solid var(--bk-brand)", color: "var(--bk-brand-text)", fontSize: 12, fontWeight: 600, cursor: "pointer" }}>Refresh</button>
              </div>

              <div style={{ overflowX: "auto" }}>
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
                  <thead>
                    <tr style={{ borderBottom: "1px solid var(--bk-line)" }}>
                      {["ID", "Username", "Email", "Role", "Verified", "Status", "Joined", "Actions"].map(h => (
                        <th key={h} style={{ padding: "12px 18px", textAlign: "left", fontSize: 11, color: "var(--bk-muted)", textTransform: "uppercase" }}>{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {users.map(u => (
                      <tr key={u.id} style={{ borderBottom: "1px solid var(--bk-line)", background: !u.is_active ? "var(--bk-risk-soft)" : "transparent" }}>
                        <td style={{ padding: "12px 18px", color: "var(--bk-muted)" }}>{u.id}</td>
                        <td style={{ padding: "12px 18px", fontWeight: 700 }}>{u.username}</td>
                        <td style={{ padding: "12px 18px", color: "var(--bk-muted)" }}>{u.email}</td>
                        <td style={{ padding: "12px 18px" }}>
                          <span style={{ padding: "3px 10px", borderRadius: 999, fontSize: 11, fontWeight: 700, background: u.role === "admin" ? "var(--bk-warning-soft)" : "var(--bk-brand-soft)", color: u.role === "admin" ? "var(--bk-warning-text)" : "var(--bk-brand-text)" }}>{u.role}</span>
                        </td>
                        <td style={{ padding: "12px 18px" }}>
                          <span style={{ color: u.email_verified ? "var(--bk-success-text)" : "var(--bk-risk-text)", fontWeight: 600 }}>{u.email_verified ? "✓ Verified" : "✗ Pending"}</span>
                        </td>
                        <td style={{ padding: "12px 18px" }}>
                          <span style={{ padding: "3px 10px", borderRadius: 999, fontSize: 11, fontWeight: 600, background: u.is_active ? "var(--bk-success-soft)" : "var(--bk-risk-soft)", color: u.is_active ? "var(--bk-success-text)" : "var(--bk-risk-text)" }}>{u.is_active ? "Active" : "Suspended"}</span>
                        </td>
                        <td style={{ padding: "12px 18px", color: "var(--bk-muted)", fontSize: 12 }}>{new Date(u.created_at).toLocaleDateString()}</td>
                        <td style={{ padding: "12px 18px" }}>
                          {String(u.id) !== user?.id ? (
                            <div style={{ display: "flex", gap: 6 }}>
                              <button onClick={() => toggleActive(u.id, u.is_active)} disabled={updating === u.id} style={{ padding: "4px 10px", borderRadius: 999, fontSize: 11, fontWeight: 600, cursor: "pointer", background: u.is_active ? "var(--bk-risk-soft)" : "var(--bk-success-soft)", color: u.is_active ? "var(--bk-risk-text)" : "var(--bk-success-text)", border: "1px solid rgba(0,0,0,0.1)" }}>
                                {u.is_active ? "Suspend" : "Activate"}
                              </button>
                              <button onClick={() => toggleRole(u.id, u.role)} disabled={updating === u.id} style={{ padding: "4px 10px", borderRadius: 999, fontSize: 11, fontWeight: 600, cursor: "pointer", background: "var(--bk-brand-soft)", color: "var(--bk-brand-text)", border: "1px solid var(--bk-brand)" }}>
                                {u.role === "admin" ? "Demote" : "Promote"}
                              </button>
                            </div>
                          ) : (
                            <span style={{ fontSize: 11, color: "var(--bk-muted)" }}>Current Session</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}

        {/* ── TAB 2: OVERVIEW ── */}
        {activeTab === "telemetry" && overviewMetrics && (
          <div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 16, marginBottom: 24 }}>
              {[
                { label: "Total Inspected Queries", val: overviewMetrics.totalQueries, col: "var(--bk-brand-text)" },
                { label: "Hallucinations Flagged", val: overviewMetrics.hallucinations, col: "var(--bk-risk-text)" },
                { label: "Security & Error Events", val: overviewMetrics.securityAlerts, col: "var(--bk-warning-text)" },
                { label: "Total Audit Logs", val: overviewMetrics.totalLogs, col: "var(--bk-success-text)" },
                { label: "Generation Calls", val: overviewMetrics.tokenCalls ?? 0, col: "var(--bk-insight-text)" },
                { label: "Input Tokens", val: overviewMetrics.inputTokens ?? 0, col: "var(--bk-evidence-text)" },
                { label: "Output Tokens", val: overviewMetrics.outputTokens ?? 0, col: "var(--bk-evidence-text)" },
              ].map((m) => (
                <div key={m.label} style={{ background: "var(--bk-paper)", padding: 20, borderRadius: 16, border: "1px solid var(--bk-line)" }}>
                  <div style={{ fontSize: 11, fontWeight: 700, color: "var(--bk-muted)", textTransform: "uppercase" }}>{m.label}</div>
                  <div style={{ fontSize: 32, fontWeight: 800, color: m.col, marginTop: 6 }}>{m.val}</div>
                </div>
              ))}
            </div>

            <div style={{ background: "var(--bk-paper)", borderRadius: 16, border: "3px solid var(--bk-line)", padding: 20, marginBottom: 24 }}>
              <h3 style={{ fontSize: 14, fontWeight: 900, textTransform: "uppercase", letterSpacing: "0.06em", marginBottom: 12 }}>
                Token usage by model
              </h3>
              {tokenByModel.length ? (
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(190px, 1fr))", gap: 12 }}>
                  {tokenByModel.map((row) => (
                    <div key={row.model} style={{ border: "2px solid var(--bk-line)", padding: 12 }}>
                      <div style={{ fontSize: 12, fontWeight: 800 }}>{row.model}</div>
                      <div style={{ fontSize: 11, color: "var(--bk-muted)", marginTop: 4 }}>
                        {row.calls} call{row.calls === 1 ? "" : "s"}
                      </div>
                      <div style={{ fontSize: 12, marginTop: 8 }}>In {row.input_tokens.toLocaleString()} · Out {row.output_tokens.toLocaleString()}</div>
                    </div>
                  ))}
                </div>
              ) : (
                <p style={{ fontSize: 12, color: "var(--bk-muted)", margin: 0 }}>
                  No generation calls recorded yet. Tokens appear after a real chat answer is produced.
                </p>
              )}
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 20 }}>
              {/* Recent Queries */}
              <div style={{ background: "var(--bk-paper)", borderRadius: 20, padding: 20, border: "1px solid var(--bk-line)" }}>
                <h3 style={{ fontSize: 14, fontWeight: 700, marginBottom: 14 }}>Latest Firewall Queries</h3>
                <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  {queries.slice(0, 5).map((q) => (
                    <div key={q.id} style={{ padding: 12, borderRadius: 12, background: "rgba(0,0,0,0.02)", border: "1px solid var(--bk-line)" }}>
                      <div style={{ fontSize: 12, fontWeight: 600 }}>{q.question}</div>
                      <div style={{ display: "flex", justifyContent: "space-between", marginTop: 4, fontSize: 11, color: "var(--bk-muted)" }}>
                        <span>Model: {q.source_model}</span>
                        <span style={{ color: q.verdict === "trustworthy" ? "var(--bk-success-text)" : "var(--bk-risk-text)", fontWeight: 700 }}>{q.verdict}</span>
                      </div>
                    </div>
                  ))}
                  {queries.length === 0 && <div style={{ fontSize: 12, color: "var(--bk-muted)" }}>No queries logged yet.</div>}
                </div>
              </div>

              {/* Recent Logs */}
              <div style={{ background: "var(--bk-paper)", borderRadius: 20, padding: 20, border: "1px solid var(--bk-line)" }}>
                <h3 style={{ fontSize: 14, fontWeight: 700, marginBottom: 14 }}>Recent Security & System Logs</h3>
                <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  {logs.slice(0, 5).map((l) => (
                    <div key={l.id} style={{ padding: 12, borderRadius: 12, background: "rgba(0,0,0,0.02)", border: "1px solid var(--bk-line)" }}>
                      <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11, fontWeight: 700, color: l.level === "security" || l.level === "error" ? "var(--bk-risk-text)" : "var(--bk-brand-text)" }}>
                        <span>{l.category.toUpperCase()} [{l.level.toUpperCase()}]</span>
                        <span style={{ color: "var(--bk-muted)" }}>{new Date(l.created_at).toLocaleTimeString()}</span>
                      </div>
                      <div style={{ fontSize: 12, marginTop: 4 }}>{l.message}</div>
                    </div>
                  ))}
                  {logs.length === 0 && <div style={{ fontSize: 12, color: "var(--bk-muted)" }}>No system logs yet.</div>}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* ── TAB 3: QUERIES & HALLUCINATIONS ── */}
        {activeTab === "queries" && (
          <div style={{ background: "var(--bk-paper)", borderRadius: 20, border: "1px solid var(--bk-line)", overflow: "hidden" }}>
            <div style={{ padding: "18px 24px", borderBottom: "1px solid var(--bk-line)", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <div>
                <h2 style={{ fontSize: 15, fontWeight: 700 }}>Hallucination & Query Monitoring Log</h2>
                <p style={{ fontSize: 12, color: "var(--bk-muted)", margin: "2px 0 0" }}>Records all prompts inspected by the hallucination firewall across Gemma, ChatGPT, and Claude.</p>
              </div>
              <button onClick={() => loadTabData("queries")} style={{ padding: "6px 14px", borderRadius: 999, background: "var(--bk-brand-soft)", border: "1px solid var(--bk-brand)", color: "var(--bk-brand-text)", fontSize: 12, fontWeight: 600, cursor: "pointer" }}>Refresh</button>
            </div>

            <div style={{ overflowX: "auto" }}>
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
                <thead>
                  <tr style={{ borderBottom: "1px solid var(--bk-line)" }}>
                    {["ID", "User", "Prompt / Question", "Model", "Verdict", "Confidence", "Latency", "Corrected?", "Timestamp"].map(h => (
                      <th key={h} style={{ padding: "12px 18px", textAlign: "left", fontSize: 11, color: "var(--bk-muted)", textTransform: "uppercase" }}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {queries.map((q) => (
                    <tr key={q.id} style={{ borderBottom: "1px solid var(--bk-line)", background: q.verdict === "needs_correction" ? "var(--bk-risk-soft)" : "transparent" }}>
                      <td style={{ padding: "12px 18px", color: "var(--bk-muted)" }}>{q.id}</td>
                      <td style={{ padding: "12px 18px", fontWeight: 600 }}>{q.username ?? "Anonymous"}</td>
                      <td style={{ padding: "12px 18px", maxWidth: 280 }}>
                        <div style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{q.question}</div>
                      </td>
                      <td style={{ padding: "12px 18px", color: "var(--bk-muted)" }}>{q.source_model}</td>
                      <td style={{ padding: "12px 18px" }}>
                        <span style={{
                          padding: "3px 10px", borderRadius: 999, fontSize: 11, fontWeight: 700,
                          background: q.verdict === "trustworthy" ? "var(--bk-success-soft)" : q.verdict === "uncertain" ? "var(--bk-warning-soft)" : "var(--bk-risk-soft)",
                          color: q.verdict === "trustworthy" ? "var(--bk-success-text)" : q.verdict === "uncertain" ? "var(--bk-warning-text)" : "var(--bk-risk-text)",
                        }}>
                          {q.verdict}
                        </span>
                      </td>
                      <td style={{ padding: "12px 18px" }}>{q.confidence ? `${(q.confidence * 100).toFixed(0)}%` : "—"}</td>
                      <td style={{ padding: "12px 18px", color: "var(--bk-muted)" }}>{q.latency_ms ? `${q.latency_ms}ms` : "—"}</td>
                      <td style={{ padding: "12px 18px" }}>
                        {q.was_corrected ? <span style={{ color: "var(--bk-success-text)", fontWeight: 700 }}>✓ Yes</span> : <span style={{ color: "var(--bk-muted)" }}>No</span>}
                      </td>
                      <td style={{ padding: "12px 18px", color: "var(--bk-muted)", fontSize: 11 }}>
                        {new Date(q.created_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}
                      </td>
                    </tr>
                  ))}
                  {queries.length === 0 && (
                    <tr>
                      <td colSpan={9} style={{ padding: 32, textAlign: "center", color: "var(--bk-muted)" }}>No queries logged yet. Try querying in /chat or /compare!</td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* ── TAB 4: RATE LIMITS ── */}
        {activeTab === "ratelimits" && (
          <div>
            {/* Configs Table */}
            <div style={{ background: "var(--bk-paper)", borderRadius: 20, border: "1px solid var(--bk-line)", overflow: "hidden", marginBottom: 24 }}>
              <div style={{ padding: "18px 24px", borderBottom: "1px solid var(--bk-line)" }}>
                <h2 style={{ fontSize: 15, fontWeight: 700 }}>Rate Limit Policies & Rules</h2>
                <p style={{ fontSize: 12, color: "var(--bk-muted)", margin: "2px 0 0" }}>
                  Product APIs use a token bucket: the number of requests allowed per window. Changes apply immediately.
                </p>
              </div>

              <div style={{ overflowX: "auto" }}>
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
                  <thead>
                    <tr style={{ borderBottom: "1px solid var(--bk-line)" }}>
                      {["Action / Endpoint", "Description", "Max Attempts", "Window", "Action"].map(h => (
                        <th key={h} style={{ padding: "12px 18px", textAlign: "left", fontSize: 11, color: "var(--bk-muted)", textTransform: "uppercase" }}>{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {rateConfigs.map(c => (
                      <tr key={c.action} style={{ borderBottom: "1px solid var(--bk-line)" }}>
                        <td style={{ padding: "14px 18px", fontWeight: 700, color: "var(--bk-brand-text)" }}>{c.action}</td>
                        <td style={{ padding: "14px 18px", color: "var(--bk-muted)" }}>{c.description}</td>
                        <td style={{ padding: "14px 18px", fontWeight: 700 }}>{c.max_attempts} attempts</td>
                        <td style={{ padding: "14px 18px", color: "var(--bk-muted)" }}>{c.window_seconds}s ({Math.round(c.window_seconds / 60)} mins)</td>
                        <td style={{ padding: "14px 18px" }}>
                          <button
                            onClick={() => setEditingConfig(c)}
                            style={{ padding: "5px 12px", borderRadius: 999, background: "var(--bk-brand-soft)", color: "var(--bk-brand-text)", border: "1px solid var(--bk-brand)", fontSize: 11, fontWeight: 600, cursor: "pointer" }}
                          >
                            Edit Rule
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Active IP blocks */}
            <div style={{ background: "var(--bk-paper)", borderRadius: 20, border: "1px solid var(--bk-line)", overflow: "hidden" }}>
              <div style={{ padding: "18px 24px", borderBottom: "1px solid var(--bk-line)" }}>
                <h2 style={{ fontSize: 15, fontWeight: 700 }}>Currently Throttled / Blocked Clients</h2>
                <p style={{ fontSize: 12, color: "var(--bk-muted)", margin: "2px 0 0" }}>IP addresses or accounts currently hitting rate limits and being rejected by the server.</p>
              </div>

              <div style={{ overflowX: "auto" }}>
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
                  <thead>
                    <tr style={{ borderBottom: "1px solid var(--bk-line)" }}>
                      {["Identifier / IP", "Endpoint", "Attempts", "Reset At", "Manage"].map((h) => (
                        <th key={h} style={{ padding: "12px 18px", textAlign: "left", fontSize: 11, color: "var(--bk-muted)", textTransform: "uppercase" }}>{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {activeBlocks.map((b) => (
                      <tr key={b.key + b.action} style={{ borderBottom: "1px solid var(--bk-line)", background: "var(--bk-risk-soft)" }}>
                        <td style={{ padding: "12px 18px", fontWeight: 600 }}>{b.key}</td>
                        <td style={{ padding: "12px 18px", color: "var(--bk-brand-text)" }}>{b.action}</td>
                        <td style={{ padding: "12px 18px", color: "var(--bk-risk-text)", fontWeight: 700 }}>{b.attempts}</td>
                        <td style={{ padding: "12px 18px", color: "var(--bk-muted)" }}>{b.reset_at}</td>
                        <td style={{ padding: "12px 18px" }}>
                          <button
                            onClick={() => handleUnblock(b.key, b.action)}
                            style={{ padding: "4px 10px", borderRadius: 999, background: "var(--bk-success-soft)", color: "var(--bk-success-text)", border: "1px solid var(--bk-success)", fontSize: 11, fontWeight: 600, cursor: "pointer" }}
                          >
                            Unblock IP
                          </button>
                        </td>
                      </tr>
                    ))}
                    {activeBlocks.length === 0 && (
                      <tr>
                        <td colSpan={5} style={{ padding: 28, textAlign: "center", color: "var(--bk-success-text)", fontWeight: 600 }}>✓ No IP addresses or users are currently blocked.</td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}

        {/* ── TAB 5: AUDIT LOGS ── */}
        {activeTab === "logs" && (
          <div style={{ background: "var(--bk-paper)", borderRadius: 20, border: "1px solid var(--bk-line)", overflow: "hidden" }}>
            <div style={{ padding: "18px 24px", borderBottom: "1px solid var(--bk-line)", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <div>
                <h2 style={{ fontSize: 15, fontWeight: 700 }}>System Security & Activity Audit Trail</h2>
                <p style={{ fontSize: 12, color: "var(--bk-muted)", margin: "2px 0 0" }}>Immutable log of logins, logouts, privilege elevations, and security triggers.</p>
              </div>
              <button onClick={() => loadTabData("logs")} style={{ padding: "6px 14px", borderRadius: 999, background: "var(--bk-brand-soft)", border: "1px solid var(--bk-brand)", color: "var(--bk-brand-text)", fontSize: 12, fontWeight: 600, cursor: "pointer" }}>Refresh</button>
            </div>

            <div style={{ overflowX: "auto" }}>
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
                <thead>
                  <tr style={{ borderBottom: "1px solid var(--bk-line)" }}>
                    {["ID", "Level", "Category", "Event Details", "User", "IP Address", "Timestamp"].map(h => (
                      <th key={h} style={{ padding: "12px 18px", textAlign: "left", fontSize: 11, color: "var(--bk-muted)", textTransform: "uppercase" }}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {logs.map((l) => (
                    <tr key={l.id} style={{ borderBottom: "1px solid var(--bk-line)" }}>
                      <td style={{ padding: "12px 18px", color: "var(--bk-muted)" }}>{l.id}</td>
                      <td style={{ padding: "12px 18px" }}>
                        <span style={{
                          padding: "3px 8px", borderRadius: 6, fontSize: 10, fontWeight: 800,
                          background: l.level === "security" || l.level === "error" ? "var(--bk-risk-soft)" : l.level === "warn" ? "var(--bk-warning-soft)" : "var(--bk-brand-soft)",
                          color: l.level === "security" || l.level === "error" ? "var(--bk-risk-text)" : l.level === "warn" ? "var(--bk-warning-text)" : "var(--bk-brand-text)",
                        }}>
                          {l.level.toUpperCase()}
                        </span>
                      </td>
                      <td style={{ padding: "12px 18px", fontWeight: 600, color: "var(--bk-muted)" }}>{l.category}</td>
                      <td style={{ padding: "12px 18px" }}>{l.message}</td>
                      <td style={{ padding: "12px 18px", color: "var(--bk-muted)" }}>{l.username ?? "System"}</td>
                      <td style={{ padding: "12px 18px", color: "var(--bk-muted)", fontSize: 12 }}>{l.ip_address ?? "Local"}</td>
                      <td style={{ padding: "12px 18px", color: "var(--bk-muted)", fontSize: 11 }}>
                        {new Date(l.created_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}
                      </td>
                    </tr>
                  ))}
                  {logs.length === 0 && (
                    <tr>
                      <td colSpan={7} style={{ padding: 28, textAlign: "center", color: "var(--bk-muted)" }}>No audit records found.</td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>

      {/* Edit Rate Limit Modal */}
      {editingConfig && (
        <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.5)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 100 }}>
          <div style={{ background: "#fff", padding: 28, borderRadius: 20, width: "100%", maxWidth: 420, boxShadow: "0 20px 40px rgba(0,0,0,0.2)" }}>
            <h3 style={{ fontSize: 16, fontWeight: 800, margin: "0 0 6px" }}>Edit Rate Limit: {editingConfig.action}</h3>
            <p style={{ fontSize: 12, color: "var(--bk-muted)", margin: "0 0 18px" }}>Adjust limits applied to all incoming client traffic.</p>

            <form onSubmit={handleSaveRateConfig} style={{ display: "flex", flexDirection: "column", gap: 14 }}>
              <div>
                <label style={{ fontSize: 12, fontWeight: 600, display: "block", marginBottom: 4 }}>Requests per window (bucket capacity)</label>
                <input
                  type="number"
                  min="1"
                  max="1000"
                  value={editingConfig.max_attempts}
                  onChange={(e) => setEditingConfig({ ...editingConfig, max_attempts: Number(e.target.value) })}
                  style={{ width: "100%", padding: "10px 14px", borderRadius: 10, border: "1px solid var(--bk-line)", fontSize: 14 }}
                />
              </div>

              <div>
                <label style={{ fontSize: 12, fontWeight: 600, display: "block", marginBottom: 4 }}>Window Duration (in seconds)</label>
                <input
                  type="number"
                  min="10"
                  max="86400"
                  value={editingConfig.window_seconds}
                  onChange={(e) => setEditingConfig({ ...editingConfig, window_seconds: Number(e.target.value) })}
                  style={{ width: "100%", padding: "10px 14px", borderRadius: 10, border: "1px solid var(--bk-line)", fontSize: 14 }}
                />
                <span style={{ fontSize: 11, color: "var(--bk-muted)", marginTop: 2, display: "block" }}>
                  ≈ {Math.round(editingConfig.window_seconds / 60)} minute(s)
                </span>
              </div>

              <div style={{ display: "flex", gap: 10, marginTop: 10 }}>
                <button
                  type="submit"
                  style={{ flex: 1, padding: "10px", borderRadius: 999, background: "var(--bk-brand)", color: "#fff", border: "none", fontWeight: 700, cursor: "pointer" }}
                >
                  Save Settings
                </button>
                <button
                  type="button"
                  onClick={() => setEditingConfig(null)}
                  style={{ padding: "10px 18px", borderRadius: 999, background: "rgba(0,0,0,0.06)", border: "none", fontWeight: 600, cursor: "pointer" }}
                >
                  Cancel
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
