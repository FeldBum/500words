// Shared word counter. The browser uses an identical copy in public/app.js,
// so the live meter and the server always agree.
const WORD = /[\p{L}\p{N}][\p{L}\p{N}\p{M}'’\-]*/gu;

export function countWords(text: string): number {
  if (!text) return 0;
  const m = text.match(WORD);
  return m ? m.length : 0;
}

export const DAILY_GOAL = 500;

export function dayIn(tz: string, at: Date = new Date()): string {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
  } catch {
    return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
  }
}

export function validTimezone(tz: unknown): tz is string {
  if (typeof tz !== "string" || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

// "2026-11-24" -> "2026-11-23"
export function prevDay(day: string): string {
  const d = new Date(day + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

// goalFor(day) gives the goal that applied on a given day (goals can change;
// past days keep the goal they had).
export function streaks(byDay: Map<string, number>, today: string, goalFor: number | ((day: string) => number) = DAILY_GOAL) {
  const g = typeof goalFor === "number" ? () => goalFor : goalFor;
  const met = (d: string) => (byDay.get(d) ?? 0) >= g(d);
  // Current streak: today counts if met; if today isn't met yet the streak
  // from yesterday is still alive.
  let current = 0;
  let d = met(today) ? today : prevDay(today);
  while (met(d)) {
    current++;
    d = prevDay(d);
  }
  const metDays = [...byDay.keys()].filter(met).sort();
  let longest = 0, run = 0, last = "";
  for (const day of metDays) {
    run = last && prevDay(day) === last ? run + 1 : 1;
    if (run > longest) longest = run;
    last = day;
  }
  return { current, longest, daysMet: metDays.length };
}

export const MIN_GOAL = 100;
export const MAX_GOAL = 5000;

// Build a lookup from a user's goal history (rows of {day, goal}).
export function goalLookup(rows: { day: string; goal: number }[], fallback = DAILY_GOAL) {
  const sorted = rows.slice().sort((a, b) => (a.day < b.day ? -1 : 1));
  return (day: string) => {
    let g = fallback;
    for (const r of sorted) {
      if (r.day <= day) g = r.goal;
      else break;
    }
    // Days before the first recorded change keep the original 500.
    return g;
  };
}
