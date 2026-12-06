import bcrypt from "bcryptjs";
import sqlite3 from "sqlite3";
import path from "path";
import { fileURLToPath } from "url";
import fs from "fs";
import { randomBytes } from "crypto";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, "..");

const DB_PATH = process.env.DB_PATH ?? path.join(root, "beta_auth.db");
const SCHEMA_PATH = path.join(root, "lib/db/schema.sql");
const CREDENTIAL_PATH = process.env.ADMIN_CREDENTIAL_PATH ??
  path.join(root, ".admin-credential.local.json");
const RESET = process.argv.includes("--reset");

const ADMIN_USERNAME = (process.env.ADMIN_USERNAME ?? "admin").trim().toLowerCase();
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL ?? "admin@beta.app").trim().toLowerCase();

function passwordFromEnvironment() {
  const value = process.env.ADMIN_PASSWORD;
  if (!value) return null;
  if (value.length < 12 || /[<>]|your-|set-in-runtime/i.test(value)) {
    throw new Error("ADMIN_PASSWORD must be at least 12 characters and cannot be a placeholder.");
  }
  return value;
}

function newPassword() {
  // High-entropy, single-use value. Never printed to stdout or logs.
  return randomBytes(24).toString("base64url");
}

function saveCredential(password) {
  const payload = {
    username: ADMIN_USERNAME,
    email: ADMIN_EMAIL,
    password,
    database: DB_PATH,
    created_at: new Date().toISOString(),
  };
  fs.writeFileSync(CREDENTIAL_PATH, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
}

const db = new sqlite3.Database(DB_PATH, (err) => {
  if (err) {
    console.error("Database connection error:", err.message);
    process.exit(1);
  }
});

db.serialize(() => {
  db.exec(fs.readFileSync(SCHEMA_PATH, "utf8"), (schemaErr) => {
    if (schemaErr) {
      console.error("Schema error:", schemaErr.message);
      process.exit(1);
    }

    db.get(
      "SELECT id, role FROM users WHERE username = ? COLLATE NOCASE OR email = ? COLLATE NOCASE",
      [ADMIN_USERNAME, ADMIN_EMAIL],
      async (getErr, existing) => {
        if (getErr) {
          console.error("Admin lookup failed:", getErr.message);
          process.exit(1);
        }

        if (existing && !RESET) {
          console.log(`Admin already exists. Credential file: ${CREDENTIAL_PATH}`);
          if (!fs.existsSync(CREDENTIAL_PATH)) {
            console.log("Password cannot be recovered; run: npm run seed:admin:reset");
          }
          db.close();
          return;
        }

        try {
          const password = passwordFromEnvironment() ?? newPassword();
          const hash = await bcrypt.hash(password, 12);
          const statement = existing
            ? `UPDATE users
               SET password_hash = ?, role = 'admin', email_verified = 1, is_active = 1
               WHERE id = ?`
            : `INSERT INTO users (username, email, password_hash, role, email_verified, is_active)
               VALUES (?, ?, ?, 'admin', 1, 1)`;
          const params = existing ? [hash, existing.id] : [ADMIN_USERNAME, ADMIN_EMAIL, hash];

          db.run(statement, params, (writeErr) => {
            if (writeErr) {
              console.error("Admin write failed:", writeErr.message);
              process.exit(1);
            }
            try {
              saveCredential(password);
            } catch (fileErr) {
              console.error("Could not save credential file:", fileErr.message);
              process.exit(1);
            }
            console.log(`Admin ${RESET ? "password reset" : "created"}. Credential file: ${CREDENTIAL_PATH}`);
            db.close();
          });
        } catch (error) {
          console.error(error instanceof Error ? error.message : "Admin setup failed.");
          process.exit(1);
        }
      }
    );
  });
});
