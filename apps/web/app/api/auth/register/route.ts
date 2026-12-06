import { NextRequest, NextResponse } from "next/server";
import { dbGet, dbRun } from "@/lib/db";
import { hashPassword, checkRateLimit } from "@/lib/auth/utils";
import { getClientIp } from "@/lib/auth/middleware";
import { logSystemEvent } from "@/lib/audit";

const USERNAME_RE = /^[a-zA-Z0-9_.]{3,30}$/;
const PASSWORD_MIN = 8;

export async function POST(req: NextRequest): Promise<NextResponse> {
  const ip = getClientIp(req);
  const rl = await checkRateLimit(ip, "otp_send");
  if (!rl.allowed) {
    return NextResponse.json(
      { error: `Too many requests. Try again in ${rl.resetInSeconds}s.` },
      { status: 429 }
    );
  }

  let body: { username?: string; email?: string; password?: string; confirmPassword?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const { username, email, password, confirmPassword } = body;

  if (!username || !USERNAME_RE.test(username)) {
    return NextResponse.json(
      { error: "Username must be 3–30 characters: letters, numbers, _ or . only." },
      { status: 400 }
    );
  }
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return NextResponse.json({ error: "Invalid email address." }, { status: 400 });
  }
  if (!password || password.length < PASSWORD_MIN) {
    return NextResponse.json(
      { error: `Password must be at least ${PASSWORD_MIN} characters.` },
      { status: 400 }
    );
  }
  if (password !== confirmPassword) {
    return NextResponse.json({ error: "Passwords do not match." }, { status: 400 });
  }

  const existingUser = await dbGet("SELECT id FROM users WHERE username = ? COLLATE NOCASE", [username]);
  if (existingUser) {
    return NextResponse.json({ error: "Username is already taken." }, { status: 409 });
  }

  const existingEmail = await dbGet("SELECT id FROM users WHERE email = ? COLLATE NOCASE", [email]);
  if (existingEmail) {
    return NextResponse.json(
      { error: "An account with this email already exists." },
      { status: 409 }
    );
  }

  const passwordHash = await hashPassword(password);
  const result = await dbRun(
    // Sign-up is self-service and immediate: no SMTP server is required for a
    // user to start using the product. Administrators are seeded separately.
    `INSERT INTO users (username, email, password_hash, role, email_verified)
     VALUES (?, ?, ?, 'user', 1)`,
    [username.toLowerCase(), email.toLowerCase(), passwordHash]
  );

  const userId = result.lastID;

  await logSystemEvent({
    level: "info",
    category: "auth",
    message: `New account registered: "${username}" (${email}) from IP ${ip}`,
    userId,
    ipAddress: ip,
  });

  return NextResponse.json(
    { message: "Account created. You can sign in now.", userId },
    { status: 201 }
  );
}
