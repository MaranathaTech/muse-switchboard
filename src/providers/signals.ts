/** unsupported = this account or region cannot use the model at all (not a temporary limit). */
export type FailureKind = "quota" | "auth" | "unsupported" | "error";

const QUOTA =
  /\b429\b|too many requests|rate[ _-]?limit|resource[ _-]?exhausted|quota|usage limit|limit reached|hit your (usage )?limit|insufficient (credits|balance|quota)|out of credits|credit balance/i;
const UNSUPPORTED =
  /not available in your (country|region)|\bmodel\b.*\bnot (available|supported)\b|does not exist or you do not have access/i;
const AUTH =
  /\b401\b|unauthori[sz]ed|not logged in|not signed in|please (log|sign) ?in|login required|authenticat(e|ion) (required|failed)|invalid (api key|credentials)|run \/login|set an auth method|no auth type|configure an auth type/i;

/** Classify why a provider CLI failed. Only call this for runs that already failed. */
export function classifyFailure(output: string): FailureKind {
  if (UNSUPPORTED.test(output)) return "unsupported";
  if (QUOTA.test(output)) return "quota";
  if (AUTH.test(output)) return "auth";
  return "error";
}

const UNIT_MS: Record<string, number> = { s: 1_000, m: 60_000, h: 3_600_000 };

function unitMs(unit: string): number {
  return UNIT_MS[unit[0].toLowerCase()];
}

/** Extract how long to wait before retrying, from hints such as "retry after 30s" or "resets at 3pm". */
export function parseRetryAfterMs(output: string, now: Date = new Date()): number | undefined {
  const header = /retry-after:\s*(\d+)/i.exec(output);
  if (header) return Number(header[1]) * 1000;

  const relative =
    /(?:retry|try again|resets?|available)\s+(?:after|in)\s+(\d+(?:\.\d+)?)\s*(s|sec|secs|seconds?|m|min|mins|minutes?|h|hr|hrs|hours?)\b/i.exec(
      output,
    );
  if (relative) return Math.round(Number(relative[1]) * unitMs(relative[2]));

  const clock = /resets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i.exec(output);
  if (clock && (clock[2] || clock[3])) {
    let hour = Number(clock[1]);
    const minute = Number(clock[2] ?? 0);
    const meridiem = clock[3]?.toLowerCase();
    if (meridiem === "pm" && hour < 12) hour += 12;
    if (meridiem === "am" && hour === 12) hour = 0;
    if (hour > 23 || minute > 59) return undefined;
    const target = new Date(now);
    target.setHours(hour, minute, 0, 0);
    if (target.getTime() <= now.getTime()) target.setDate(target.getDate() + 1);
    return target.getTime() - now.getTime();
  }
  return undefined;
}
