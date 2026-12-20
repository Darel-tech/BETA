/**
 * Pure text helpers: question routing and markdown stripping.
 * Port of beta_accuracy.textclean with deterministic non-checkable patterns.
 */

// Questions about the conversation/assistant itself, greetings, thanks.
const CONVERSATIONAL = [
  /\b(my|the) (last|previous|first) (question|message|prompt)\b/i,
  /\bwhat (did|was) (i|we) (just )?(ask|say|said|talk)/i,
  /^\s*(hi|hello|hey|thanks|thank you|ok|okay|cool|great)(\s+(there|a lot|so much))?\b[\s!.?]*$/i,
  /\bwho (are|made|created|built) you\b/i,
  /\bwhat can you do\b/i,
  /\bhow are you\b/i,
];

/** Deterministic pre-router; null means let the judge's question_type decide. */
export function quickQuestionType(question: string): string | null {
  const q = (question ?? "").trim();
  return CONVERSATIONAL.some((rx) => rx.test(q)) ? "conversational" : null;
}

const TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const BOLD = /(\*\*|__)([\s\S]+?)\1/g;
// Only strip emphasis when the star is adjacent to non-space text, so
// "2 * 3 * 4 = 24" survives while "*italic*" is cleaned.
const ITALIC = /\*(?!\s)([\s\S]*?)(?<!\s)\*/g;
const CODE = /`([^`]*)`/g;
const HEADING = /^\s{0,3}#{1,6}\s+/gm;
const BULLET = /^\s*([-*+]|\d+[.)])\s+/gm;

/** Strip markdown so claim extraction sees clean prose, not syntax. */
export function plain(text: string): string {
  if (!text) return "";
  const lines: string[] = [];
  for (const line of text.replace(/\r/g, "").split("\n")) {
    if (TABLE_SEP.test(line) && line.includes("|")) continue;
    if ((line.match(/\|/g) ?? []).length >= 2) {
      const cells = line
        .trim()
        .replace(/^\|/, "")
        .replace(/\|$/, "")
        .split("|")
        .map((cell) => cell.trim())
        .filter(Boolean);
      lines.push(cells.join(": "));
      continue;
    }
    lines.push(line);
  }
  let out = lines.join("\n");
  out = out.replace(BOLD, "$2");
  out = out.replace(ITALIC, "$1");
  out = out.replace(CODE, "$1");
  out = out.replace(HEADING, "");
  out = out.replace(BULLET, "");
  return out.replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Normalise a model id so the same weights behind different providers compare
 * equal. Take the value from the actual API response, not a config alias.
 */
export function modelIdentity(model: string | null | undefined): string {
  if (model == null) return "";
  return String(model).toLowerCase().trim().split("/").slice(-1)[0] ?? "";
}
