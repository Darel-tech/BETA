/**
 * Credential-presence helpers.
 *
 * Example files contain visible placeholders. They must never be mistaken for
 * configured credentials: doing so would make the status page report "ready"
 * while real provider calls fail. These helpers only inspect values in memory;
 * they never return, print, or log credential contents.
 */

const PLACEHOLDER_VALUES = new Set([
  "",
  "changeme",
  "change-me",
  "placeholder",
  "sample",
  "test",
  "<set-in-runtime>",
  "your-api-key-here",
  "your-key-here",
  "test-internal-key-12345",
]);

function normalized(value: string): string {
  return value.trim().toLowerCase().replace(/^['"]|['"]$/g, "");
}

export function hasConfiguredCredential(name: string): boolean {
  return Boolean(configuredCredential(name));
}

/** Return a usable credential value, or an empty string. Never log the result. */
export function configuredCredential(name: string): string {
  const value = process.env[name] ?? "";
  const candidate = normalized(value);
  if (PLACEHOLDER_VALUES.has(candidate)) return "";
  if (/^(your-|replace[-_]?me|placeholder|set-in-runtime|<set)/.test(candidate)) return "";
  return value.trim();
}
