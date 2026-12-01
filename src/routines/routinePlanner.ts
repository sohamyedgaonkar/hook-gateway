import { CronExpressionParser } from "cron-parser";

export type RoutinePlan =
  | { ok: true; cron: string; task: string; description: string }
  | { ok: false; reason: string };

const DAYS: Record<string, number> = { sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6 };

export function isValidTimezone(tz: string): boolean {
  try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return true; } catch { return false; }
}

export function isValidCron(expr: string, tz = "UTC"): boolean {
  if (!isValidTimezone(tz)) return false;
  // The daemon's scheduler parses exactly five numeric fields; reject anything it could not run.
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5 || !fields.every((f) => /^[0-9*,/-]+$/.test(f))) return false;
  try { CronExpressionParser.parse(expr, { tz }); return true; } catch { return false; }
}

function parseTime(s: string): { h: number; m: number } | null {
  const t = /\bat\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i.exec(s) ?? /\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i.exec(s);
  if (!t) return null;
  let h = Number(t[1]);
  const m = t[2] ? Number(t[2]) : 0;
  const ap = t[3]?.toLowerCase();
  if (ap === "pm" && h < 12) h += 12;
  if (ap === "am" && h === 12) h = 0;
  return h > 23 || m > 59 ? null : { h, m };
}

/** Deterministic natural-language → {cron, task}. Anything it cannot place with confidence is refused. */
export function planRoutine(text: string): RoutinePlan {
  const input = text.trim().replace(/\s+/g, " ");
  if (!input) return { ok: false, reason: "Describe what to run and when." };
  const sched = /\bevery\s+(?:\d{1,3}\s*(?:minute|min|hour|hr)s?|weekday|day|morning|evening|night|sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b(?:\s+(?:at\s+)?\d{1,2}(?::\d{2})?\s*(?:am|pm)?)?/i.exec(input);
  if (!sched) return { ok: false, reason: "Include a recurring schedule such as 'every day at 9am'." };
  const when = sched[0];
  const task = (input.slice(0, sched.index) + " " + input.slice(sched.index + when.length))
    .replace(/\s+/g, " ").replace(/\s+([,.;])/g, "$1").replace(/,(\s*,)+/g, ",")
    .replace(/^[\s,]*(please[\s,]+)?(to\s+)?/i, "").replace(/[,.\s]+$/, "").trim();
  if (!task) return { ok: false, reason: "Say what the routine should do." };

  const every = /every\s+(\d{1,3})\s*(minute|min|hour|hr)s?\b/i.exec(when);
  if (every) {
    const n = Number(every[1]);
    const mins = /^h/i.test(every[2]) ? false : true;
    if (n < 1 || (mins && (n < 5 || n > 59)) || (!mins && n > 23)) return { ok: false, reason: "Interval must be 5-59 minutes or 1-23 hours." };
    return { ok: true, task, cron: mins ? `*/${n} * * * *` : `0 */${n} * * *`, description: `every ${n} ${mins ? "minutes" : "hours"}` };
  }
  const time = parseTime(when);
  if (!time) return { ok: false, reason: "Include a time such as 'at 9am'." };
  const base = `${time.m} ${time.h}`;
  const hhmm = `${String(time.h).padStart(2, "0")}:${String(time.m).padStart(2, "0")}`;
  if (/every\s+weekday/i.test(when)) return { ok: true, task, cron: `${base} * * 1-5`, description: `weekdays at ${hhmm}` };
  if (/every\s+(day|morning|evening|night)\b/i.test(when)) return { ok: true, task, cron: `${base} * * *`, description: `daily at ${hhmm}` };
  const day = /every\s+(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/i.exec(when);
  if (day) return { ok: true, task, cron: `${base} * * ${DAYS[day[1].toLowerCase()]}`, description: `${day[1]} at ${hhmm}` };
  return { ok: false, reason: "Unsupported schedule. Try 'every day', 'every weekday', 'every monday' or 'every 30 minutes'." };
}
