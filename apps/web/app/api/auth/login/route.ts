import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { dbGet } from "@/lib/db";
import {
  verifyPassword,
  signAccessToken,
  generateRefreshToken,
  saveRefreshToken,
  checkRateLimit,
} from "@/lib/auth/utils";
import { setAuthCookies, getClientIp } from "@/lib/auth/middleware";
import { logSystemEvent } from "@/lib/audit";

function safeEqual(a: string, b: string): boolean {
  const aa = Buffer.from(a);
  const bb = Buffer.from(b);
  if (aa.length !== bb.length) return false;
  return crypto.timingSafeEqual(aa, bb);
}

function adminAccessConfigured(): { key: string; allowedIps: string[] } {
  const rawKey = (process.env.ADMIN_ACCESS_KEY ?? "").trim();
  const key =
    !rawKey || rawKey === "<set-in-runtime>" || rawKey.toLowerCase() === "changeme"
      ? ""
      : rawKey;
  const ips = (process.env.ADMIN_ALLOWED_IPS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return { key, allowedIps: ips };
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const ip = getClientIp(req);
  const rl = await checkRateLimit(ip, "login");
  if (!rl.allowed) {
    await logSystemEvent({
      level: "security",
      category: "rate_limit",
      message: `Rate limit exceeded on login for IP ${ip}`,
      ipAddress: ip,
    });
    return NextResponse.json(
      { error: `Too many login attempts. Try again in ${rl.resetInSeconds}s.` },
      { status: 429 }
    );
  }

  let body: {
    username?: string;
    password?: string;
    rememberMe?: boolean;
    expectedRole?: string;
    adminAccessKey?: string;
  };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const { username, password, rememberMe = false, expectedRole, adminAccessKey } = body;

  if (!username || !password) {
    return NextResponse.json({ error: "Username and password are required." }, { status: 400 });
  }

  // Admin sign-in hardening (server-enforced, fail-closed).
  // - ADMIN_ACCESS_KEY: REQUIRED for admin sign-in (possession gate). Prevents
  //   URL/password-only bypass even if credentials leak.
  // - ADMIN_ALLOWED_IPS: optional comma-separated IP allowlist (extra layer).
  // Both checks run before password verification result is revealed.
  if (expectedRole === "admin") {
    const { key, allowedIps } = adminAccessConfigured();
    const keyConfigured = key.length > 0;
    const keyOk =
      keyConfigured &&
      typeof adminAccessKey === "string" &&
      adminAccessKey.length > 0 &&
      safeEqual(adminAccessKey, key);
    const ipAllowed = allowedIps.length === 0 || allowedIps.includes(ip);

    if (!keyConfigured) {
      await logSystemEvent({
        level: "security",
        category: "auth",
        message: `Blocked admin sign-in: ADMIN_ACCESS_KEY not configured (IP ${ip})`,
        ipAddress: ip,
      });
      return NextResponse.json(
        { error: "Admin sign-in is not configured. Set ADMIN_ACCESS_KEY on the server." },
        { status: 403 }
      );
    }

    if (!ipAllowed || !keyOk) {
      await logSystemEvent({
        level: "security",
        category: "auth",
        message: `Blocked admin sign-in attempt (access gate) from IP ${ip}`,
        ipAddress: ip,
      });
      // Generic error to avoid leaking which factor failed.
      return NextResponse.json({ error: "Sign-in failed." }, { status: 403 });
    }
  }

  const user = await dbGet<{
    id: number;
    username: string;
    email: string;
    password_hash: string;
    role: "user" | "admin";
    email_verified: number;
    is_active: number;
  }>(
    `SELECT id, username, email, password_hash, role, email_verified, is_active
     FROM users
     WHERE username = ? COLLATE NOCASE OR email = ? COLLATE NOCASE
     LIMIT 1`,
    [username, username]
  );

  const dummyHash = "$2b$12$invalidhashfortimingnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnn";
  const passwordOk = await verifyPassword(password, user?.password_hash ?? dummyHash);

  if (!user || !passwordOk) {
    await logSystemEvent({
      level: "warn",
      category: "auth",
      message: `Failed login attempt for identifier "${username}" from IP ${ip}`,
      ipAddress: ip,
    });
    return NextResponse.json(
      { error: "Incorrect username or password." },
      { status: 401 }
    );
  }

  if (!user.is_active) {
    return NextResponse.json(
      { error: "This account has been suspended. Contact support." },
      { status: 403 }
    );
  }

  // The two sign-in forms are strictly separated: a normal account can never
  // authenticate through the admin form, and admin accounts use their own form.
  if (expectedRole === "admin" && user.role !== "admin") {
    return NextResponse.json({ error: "Administrator access required." }, { status: 403 });
  }
  if (expectedRole === "user" && user.role === "admin") {
    return NextResponse.json({ error: "Use the administrator sign-in for this account." }, { status: 403 });
  }

  // Defense-in-depth: block admin credential submission when it clearly comes
  // from the public user login page. Not the sole control (role + JWT gate /admin
  // + requireAdmin() on admin APIs). Missing Referer is allowed for privacy.
  const referer = req.headers.get("referer") ?? "";
  let refererPath = "";
  try {
    refererPath = referer ? new URL(referer).pathname : "";
  } catch {
    refererPath = "";
  }
  if (expectedRole === "admin" && refererPath === "/auth/login") {
    return NextResponse.json({ error: "Sign-in failed." }, { status: 403 });
  }

  if (!user.email_verified) {
    return NextResponse.json(
      {
        error: "Please verify your email before signing in.",
        code: "EMAIL_NOT_VERIFIED",
        userId: user.id,
      },
      { status: 403 }
    );
  }

  const accessToken = await signAccessToken({
    sub: String(user.id),
    username: user.username,
    email: user.email,
    role: user.role,
  });

  const refreshToken = generateRefreshToken();
  await saveRefreshToken(user.id, refreshToken, rememberMe);

  await logSystemEvent({
    level: "info",
    category: "auth",
    message: `User "${user.username}" (${user.role}) logged in successfully from IP ${ip}`,
    userId: user.id,
    ipAddress: ip,
  });

  const redirectTo = user.role === "admin" ? "/admin" : "/";

  const res = NextResponse.json({
    message: "Login successful.",
    role: user.role,
    redirectTo,
    user: { id: user.id, username: user.username, email: user.email, role: user.role },
  });

  setAuthCookies(res, accessToken, refreshToken, rememberMe);
  return res;
}
