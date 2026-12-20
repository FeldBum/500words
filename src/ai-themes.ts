import { THEMES, isTheme } from "./themes";

// The one place 500words uses AI, and only when a writer asks: Claude reads a
// finished piece and picks which of our fixed themes fit it, so the writer can
// find publications. It never writes, rewrites, completes or critiques text,
// and nothing it returns goes into the writing.

export const AI_MODEL = process.env.AI_MODEL || "claude-haiku-5-5";
export const AI_DAILY_LIMIT = 25;
const MAX_WORDS_SENT = 6000;

export function aiEnabled() {
  return !!process.env.ANTHROPIC_API_KEY;
}

export class AiError extends Error {}

export async function suggestThemes(text: string, fetcher: typeof fetch = fetch): Promise<{ key: string; why: string }[]> {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) throw new AiError("AI suggestions aren't switched on for this site.");
  const words = text.split(/\s+/);
  const piece = words.length > MAX_WORDS_SENT ? words.slice(0, MAX_WORDS_SENT).join(" ") + "\n[…]" : text;
  const themeList = Object.entries(THEMES).map(([k, t]) => `- ${k}: ${t.about}`).join("\n");
  const system = [
    "You help a writer find literary magazines that might publish a piece they have already finished.",
    "Read the piece and choose which themes from the given list it substantially engages with, so the writer can find themed publications.",
    "Never rewrite, continue, summarize at length, grade or critique the writing. Do not quote it.",
    'Reply with JSON only, in this shape: {"themes":[{"key":"<theme key>","why":"<one short plain sentence>"}]}.',
    "Use only keys from the list. Choose at most 5, strongest first. Choose none if nothing fits clearly.",
  ].join(" ");
  const user = `Themes:\n${themeList}\n\nThe piece:\n<piece>\n${piece}\n</piece>`;
  let res: Response;
  try {
    res = await fetcher("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: AI_MODEL, max_tokens: 500, system, messages: [{ role: "user", content: user }] }),
      signal: AbortSignal.timeout(45_000),
    });
  } catch {
    throw new AiError("The AI didn't answer. Try again in a minute, or tag the piece yourself.");
  }
  if (!res.ok) {
    console.error("anthropic", res.status, (await res.text().catch(() => "")).slice(0, 300));
    throw new AiError("The AI couldn't read this piece just now. Try again later, or tag it yourself.");
  }
  const data: any = await res.json().catch(() => ({}));
  const out = (data.content || []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("");
  const m = out.match(/\{[\s\S]*\}/);
  if (!m) return [];
  let parsed: any;
  try { parsed = JSON.parse(m[0]); } catch { return []; }
  const seen = new Set<string>();
  return (Array.isArray(parsed.themes) ? parsed.themes : [])
    .filter((t: any) => t && isTheme(t.key) && !seen.has(t.key) && (seen.add(t.key), true))
    .slice(0, 5)
    .map((t: any) => ({ key: t.key, why: String(t.why || "").slice(0, 200) }));
}
