import { sql, migrate } from "./db";
import { countWords, dayIn, validTimezone, streaks, goalLookup, DAILY_GOAL, MIN_GOAL, MAX_GOAL } from "./words";
import { TYPES, isType, containerTitle, type ProjectType } from "./types";
import { join, normalize } from "node:path";
import { mailer, resetEmail } from "./mail";
import { buildDocx, safeFilename } from "./export-docx";
import { buildSubmissionDocx, DEFAULT_COVER_LETTER } from "./package-docx";
import { suggestThemes, aiEnabled, AiError, AI_DAILY_LIMIT } from "./ai-themes";
import { THEMES, isTheme, GENRES } from "./themes";
import { SEED_VENUES } from "./venues-seed";
import { toPlain } from "./format";
import { parseDocx, parseText, SCENE_BREAK, fetchGoogle, planImport, summarize, suggestType, validateBlocks, ImportError, type Plan } from "./importer";

// Swappable in tests.
export const deps = { fetch: (...a: Parameters<typeof fetch>) => fetch(...a) };

// ---------------------------------------------------------------------------
// 500words — a writing room. There is no AI anywhere in this app: no text
// generation, suggestions, rewriting or completion, on the server or in the
// browser. Every word stored here was written by the person who owns it.
// ---------------------------------------------------------------------------

const PORT = Number(process.env.PORT || 3000);
const PUBLIC_DIR = join(import.meta.dir, "..", "public");
const SESSION_DAYS = 90;
const COOKIE = "w5s";
const MAX_BODY_CHARS = 2_000_000;
const IS_PROD = process.env.NODE_ENV === "production";

class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}
const bad = (msg: string) => new HttpError(400, msg);
const notFound = () => new HttpError(404, "Not found");

// ---------- helpers ---------------------------------------------------------

function json(data: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

const SECURITY_HEADERS: Record<string, string> = {
  "content-security-policy":
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "same-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
  "x-frame-options": "DENY",
};

function withSecurity(res: Response) {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.headers.set(k, v);
  if (IS_PROD) res.headers.set("strict-transport-security", "max-age=31536000");
  return res;
}

async function sha256(s: string) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Buffer.from(buf).toString("hex");
}

function newToken() {
  const b = new Uint8Array(32);
  crypto.getRandomValues(b);
  return Buffer.from(b).toString("base64url");
}

function getCookie(req: Request, name: string) {
  const h = req.headers.get("cookie");
  if (!h) return null;
  for (const part of h.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return null;
}

function sessionCookie(token: string, maxAge: number) {
  return `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${IS_PROD ? "; Secure" : ""}`;
}

function clientIp(req: Request, server: any) {
  const fwd = req.headers.get("x-forwarded-for");
  if (fwd) return fwd.split(",")[0].trim();
  return server?.requestIP?.(req)?.address ?? "unknown";
}

// Simple in-memory limiter for sign-in and sign-up.
const attempts = new Map<string, { n: number; reset: number }>();
function limit(key: string, max: number, windowMs: number) {
  const now = Date.now();
  const a = attempts.get(key);
  if (!a || a.reset < now) {
    attempts.set(key, { n: 1, reset: now + windowMs });
    return;
  }
  a.n++;
  if (a.n > max) throw new HttpError(429, "Too many attempts. Please wait a few minutes and try again.");
}
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of attempts) if (v.reset < now) attempts.delete(k);
}, 60_000).unref?.();

async function body(req: Request): Promise<any> {
  const ct = req.headers.get("content-type") || "";
  if (!ct.includes("application/json")) throw bad("Expected JSON");
  try {
    return await req.json();
  } catch {
    throw bad("Invalid JSON");
  }
}

function str(v: unknown, max: number, field: string): string {
  if (v === undefined || v === null) return "";
  if (typeof v !== "string") throw bad(`${field} must be text`);
  if (v.length > max) throw bad(`${field} is too long`);
  return v;
}

const USERNAME_RE = /^[a-z0-9_]{3,24}$/;

function cleanEmail(v: unknown): string | null {
  const e = str(v, 254, "Email").trim();
  if (!e) return null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw bad("That email address doesn't look right.");
  return e;
}

function appUrl(req: Request) {
  if (process.env.APP_URL) return process.env.APP_URL.replace(/\/$/, "");
  const u = new URL(req.url);
  const host = req.headers.get("x-forwarded-host") || u.host;
  const proto = req.headers.get("x-forwarded-proto") || u.protocol.replace(":", "");
  return `${proto}://${host}`;
}

// ---------- auth ------------------------------------------------------------

interface User {
  id: number;
  username: string;
  display_name: string;
  is_public: boolean;
  timezone: string;
  email: string | null;
  goal: number;
}

async function currentUser(req: Request): Promise<User | null> {
  const token = getCookie(req, COOKIE);
  if (!token) return null;
  const h = await sha256(token);
  const rows = await sql`
    select u.id, u.username, u.display_name, u.is_public, u.timezone, u.email, u.goal
    from sessions s join users u on u.id = s.user_id
    where s.token = ${h} and s.expires_at > now()`;
  return (rows[0] as User) ?? null;
}

async function startSession(userId: number) {
  const token = newToken();
  const h = await sha256(token);
  await sql`insert into sessions (token, user_id, expires_at)
            values (${h}, ${userId}, now() + ${SESSION_DAYS + " days"}::interval)`;
  return sessionCookie(token, SESSION_DAYS * 86400);
}

function publicUser(u: User) {
  return { id: u.id, username: u.username, displayName: u.display_name, isPublic: u.is_public, timezone: u.timezone, email: u.email ?? null, goal: u.goal ?? DAILY_GOAL };
}

// ---------- word tracking ---------------------------------------------------

async function todayWords(userId: number, day: string, db = sql): Promise<number> {
  const r = await db`
    select coalesce(sum(greatest(0, current - baseline - pasted)), 0)::int as w
    from node_days where user_id = ${userId} and day = ${day}::date`;
  return r[0].w;
}

async function statsFor(user: { id: number; timezone: string }) {
  const today = dayIn(user.timezone);
  const rows = await sql`
    select day::text as day, sum(greatest(0, current - baseline - pasted))::int as words
    from node_days where user_id = ${user.id}
    group by day order by day`;
  const byDay = new Map<string, number>();
  let total = 0;
  for (const r of rows) {
    if (r.words > 0) byDay.set(r.day, r.words);
    total += r.words;
  }
  const goals = await sql`select day::text as day, goal from goal_history where user_id = ${user.id} order by day`;
  const goalFor = goalLookup(goals as any);
  const s = streaks(byDay, today, goalFor);
  return {
    goal: goalFor(today),
    today,
    todayWords: byDay.get(today) ?? 0,
    streak: s.current,
    longestStreak: s.longest,
    daysMet: s.daysMet,
    totalWords: total,
    daysWritten: byDay.size,
    history: [...byDay.entries()].map(([day, words]) => ({ day, words, goal: goalFor(day) })),
    // Goal changes, so charts can show each day against its own goal.
    goals: goals.map((g: any) => ({ day: g.day, goal: g.goal })),
  };
}

// When the app itself moves text between nodes (converting a project), the
// moved words were not written today, so shift the day's baseline with them.
async function shiftBaseline(db: any, userId: number, nodeId: number, day: string, delta: number) {
  if (!delta) return;
  await db`update node_days set baseline = baseline + ${delta}, current = current + ${delta}
           where user_id = ${userId} and node_id = ${nodeId} and day = ${day}::date`;
}

// ---------- ownership helpers ----------------------------------------------

async function ownProject(userId: number, projectId: number, db: any = sql) {
  const r = await db`select * from projects where id = ${projectId} and user_id = ${userId}`;
  if (!r.length) throw notFound();
  return r[0];
}

async function ownNode(userId: number, nodeId: number, db: any = sql, lock = false) {
  const r = lock
    ? await db`select n.*, p.type as project_type from nodes n join projects p on p.id = n.project_id
               where n.id = ${nodeId} and p.user_id = ${userId} for update of n`
    : await db`select n.*, p.type as project_type from nodes n join projects p on p.id = n.project_id
               where n.id = ${nodeId} and p.user_id = ${userId}`;
  if (!r.length) throw notFound();
  return r[0];
}

function toNode(n: any, withBody = false) {
  const o: any = {
    id: n.id,
    parentId: n.parent_id,
    kind: n.kind,
    title: n.title,
    summary: n.summary,
    words: n.words,
    position: n.position,
    updatedAt: n.updated_at,
  };
  if (withBody) o.body = n.body;
  return o;
}

async function nextPosition(db: any, projectId: number, parentId: number | null) {
  const r = parentId === null
    ? await db`select coalesce(max(position), 0) + 1 as p from nodes where project_id = ${projectId} and parent_id is null`
    : await db`select coalesce(max(position), 0) + 1 as p from nodes where project_id = ${projectId} and parent_id = ${parentId}`;
  return Number(r[0].p);
}

async function insertNode(db: any, projectId: number, parentId: number | null, kind: string, title: string, extra: { body?: string; summary?: string } = {}) {
  const position = await nextPosition(db, projectId, parentId);
  const b = extra.body ?? "";
  const r = await db`
    insert into nodes (project_id, parent_id, kind, title, summary, body, words, position)
    values (${projectId}, ${parentId}, ${kind}, ${title}, ${extra.summary ?? ""}, ${b}, ${countWords(b)}, ${position})
    returning *`;
  return r[0];
}

async function touchProject(db: any, projectId: number) {
  await db`update projects set updated_at = now() where id = ${projectId}`;
}

// Scenes/pages in reading order.
function orderedLeaves(nodes: any[]) {
  const byParent = new Map<number | null, any[]>();
  for (const n of nodes) {
    const k = n.parent_id ?? null;
    if (!byParent.has(k)) byParent.set(k, []);
    byParent.get(k)!.push(n);
  }
  for (const list of byParent.values()) list.sort((a, b) => a.position - b.position || a.id - b.id);
  const out: any[] = [];
  for (const top of byParent.get(null) ?? []) {
    if (top.kind === "scene" || top.kind === "page") out.push(top);
    else if (top.kind === "chapter" || top.kind === "act")
      for (const c of byParent.get(top.id) ?? []) if (c.kind === "scene" || c.kind === "page") out.push(c);
  }
  return out;
}

// ---------- project structure ----------------------------------------------

async function createProject(db: any, userId: number, type: ProjectType, title: string) {
  const r = await db`insert into projects (user_id, type, title) values (${userId}, ${type}, ${title}) returning *`;
  const p = r[0];
  const def = TYPES[type];
  if (def.single) {
    if (def.notes) await insertNode(db, p.id, null, "overview", "Notes");
    await insertNode(db, p.id, null, "page", "");
  } else {
    await insertNode(db, p.id, null, "overview", "Overview");
    if (def.container) {
      const c = await insertNode(db, p.id, null, def.container, containerTitle(def.container, 1));
      await insertNode(db, p.id, c.id, "scene", "Scene 1");
    } else {
      await insertNode(db, p.id, null, "scene", "Scene 1");
    }
  }
  return p;
}

async function convertProject(db: any, user: User, project: any, target: ProjectType, breaks = true) {
  if (project.type === target) return;
  const def = TYPES[target];
  const day = dayIn(user.timezone);
  const nodes = await db`select * from nodes where project_id = ${project.id}`;
  const leaves = orderedLeaves(nodes);
  const containers = nodes.filter((n: any) => n.kind === "chapter" || n.kind === "act")
    .sort((a: any, b: any) => a.position - b.position || a.id - b.id);

  if (def.single) {
    // Everything becomes one page. Scenes are joined in reading order.
    let page = leaves[0];
    if (!page) {
      page = await insertNode(db, project.id, null, "page", "");
    } else if (leaves.length > 1) {
      const joined = leaves.map((l: any) => l.body.trim()).filter(Boolean).join(breaks ? `\n\n${SCENE_BREAK}\n\n` : "\n\n");
      const w = countWords(joined);
      await shiftBaseline(db, user.id, page.id, day, w - page.words);
      await db`update nodes set body = ${joined}, words = ${w}, updated_at = now() where id = ${page.id}`;
      const others = leaves.slice(1).map((l: any) => l.id);
      await db`delete from nodes where id in ${db(others)}`;
    }
    await db`update nodes set kind = 'page', parent_id = null, title = '', position = 1 where id = ${page.id}`;
    if (def.notes && !nodes.some((n: any) => n.kind === "overview")) {
      await db`insert into nodes (project_id, parent_id, kind, title, position) values (${project.id}, null, 'overview', 'Notes', 0)`;
    }
    if (containers.length) await db`delete from nodes where id in ${db(containers.map((c: any) => c.id))}`;
  } else {
    if (!nodes.some((n: any) => n.kind === "overview")) {
      await db`insert into nodes (project_id, parent_id, kind, title, position) values (${project.id}, null, 'overview', 'Overview', 0)`;
    }
    // Scenes keep their order; give untitled pages a scene title.
    let i = 1;
    for (const l of leaves) {
      const title = l.title || `Scene ${i}`;
      await db`update nodes set kind = 'scene', title = ${title} where id = ${l.id}`;
      i++;
    }
    if (def.container) {
      if (containers.length) {
        // Chapters become acts or the other way round; titles stay.
        await db`update nodes set kind = ${def.container} where id in ${db(containers.map((c: any) => c.id))}`;
        const loose = leaves.filter((l: any) => l.parent_id === null);
        if (loose.length) {
          let pos = await nextPosition(db, project.id, containers[containers.length - 1].id);
          for (const l of loose) await db`update nodes set parent_id = ${containers[containers.length - 1].id}, position = ${pos++} where id = ${l.id}`;
        }
      } else {
        const c = await insertNode(db, project.id, null, def.container, containerTitle(def.container, 1));
        let pos = 1;
        for (const l of leaves) await db`update nodes set parent_id = ${c.id}, position = ${pos++} where id = ${l.id}`;
        if (!leaves.length) await insertNode(db, project.id, c.id, "scene", "Scene 1");
      }
    } else {
      // No containers: scenes sit at the top level in reading order.
      let pos = 1;
      for (const l of leaves) await db`update nodes set parent_id = null, position = ${pos++} where id = ${l.id}`;
      if (containers.length) await db`delete from nodes where id in ${db(containers.map((c: any) => c.id))}`;
      if (!leaves.length) await insertNode(db, project.id, null, "scene", "Scene 1");
    }
  }
  await db`update projects set type = ${target}, updated_at = now() where id = ${project.id}`;
}

// ---------- routes ----------------------------------------------------------

type Ctx = { req: Request; url: URL; params: Record<string, string>; server: any };
type Handler = (c: Ctx, user: User | null) => Promise<Response>;
const routes: { method: string; re: RegExp; keys: string[]; auth: boolean; h: Handler }[] = [];

function route(method: string, path: string, auth: boolean, h: Handler) {
  const keys: string[] = [];
  const re = new RegExp("^" + path.replace(/:(\w+)/g, (_, k) => (keys.push(k), "([^/]+)")) + "$");
  routes.push({ method, re, keys, auth, h });
}

function id(v: string) {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw notFound();
  return n;
}

route("GET", "/healthz", false, async () => {
  await sql`select 1`;
  return json({ ok: true });
});

route("POST", "/api/signup", false, async ({ req, server }) => {
  limit("signup:" + clientIp(req, server), 10, 60 * 60_000);
  const b = await body(req);
  const username = str(b.username, 64, "Username").trim().toLowerCase();
  const password = str(b.password, 200, "Password");
  const displayName = str(b.displayName, 60, "Name").trim() || username;
  if (!USERNAME_RE.test(username)) throw bad("Usernames are 3–24 characters: lowercase letters, numbers and underscores.");
  if (password.length < 8) throw bad("Passwords need at least 8 characters.");
  const tz = validTimezone(b.timezone) ? b.timezone : "America/New_York";
  const email = cleanEmail(b.email);
  const exists = await sql`select 1 from users where username = ${username}`;
  if (exists.length) throw new HttpError(409, "That username is taken.");
  const hash = await Bun.password.hash(password);
  const r = await sql`insert into users (username, display_name, password_hash, timezone, email)
                      values (${username}, ${displayName}, ${hash}, ${tz}, ${email}) returning id, username, display_name, is_public, timezone, email, goal`;
  const cookie = await startSession(r[0].id);
  return json({ user: publicUser(r[0] as User) }, 201, { "set-cookie": cookie });
});

route("POST", "/api/login", false, async ({ req, server }) => {
  const b = await body(req);
  const username = str(b.username, 64, "Username").trim().toLowerCase();
  const password = str(b.password, 200, "Password");
  limit("login:" + clientIp(req, server), 30, 15 * 60_000);
  limit("login-user:" + username, 10, 15 * 60_000);
  const r = await sql`select * from users where username = ${username}`;
  const ok = r.length && (await Bun.password.verify(password, r[0].password_hash));
  if (!ok) throw new HttpError(401, "That username and password don't match.");
  if (validTimezone(b.timezone) && b.timezone !== r[0].timezone) {
    await sql`update users set timezone = ${b.timezone} where id = ${r[0].id}`;
    r[0].timezone = b.timezone;
  }
  const cookie = await startSession(r[0].id);
  return json({ user: publicUser(r[0] as User) }, 200, { "set-cookie": cookie });
});

route("POST", "/api/logout", false, async ({ req }) => {
  const token = getCookie(req, COOKIE);
  if (token) await sql`delete from sessions where token = ${await sha256(token)}`;
  return json({ ok: true }, 200, { "set-cookie": sessionCookie("", 0) });
});

route("GET", "/api/me", false, async (_c, user) => {
  const resetEnabled = mailer.enabled();
  if (!user) return json({ user: null, resetEnabled });
  return json({ user: publicUser(user), resetEnabled });
});

route("PUT", "/api/me", true, async ({ req }, user) => {
  const b = await body(req);
  const u = user!;
  const displayName = b.displayName !== undefined ? str(b.displayName, 60, "Name").trim() || u.username : u.display_name;
  const isPublic = b.isPublic !== undefined ? !!b.isPublic : u.is_public;
  const tz = b.timezone !== undefined ? (validTimezone(b.timezone) ? b.timezone : u.timezone) : u.timezone;
  const email = b.email !== undefined ? cleanEmail(b.email) : u.email;
  let goal = u.goal;
  if (b.goal !== undefined) {
    const g = Math.round(Number(b.goal));
    if (!Number.isFinite(g) || g < MIN_GOAL || g > MAX_GOAL) throw bad(`Pick a daily goal between ${MIN_GOAL} and ${MAX_GOAL.toLocaleString("en-US")} words.`);
    goal = g;
    if (goal !== u.goal) {
      // The new goal applies from today on; earlier days keep theirs.
      const today = dayIn(tz);
      await sql`insert into goal_history (user_id, day, goal) values (${u.id}, ${today}::date, ${goal})
                on conflict (user_id, day) do update set goal = ${goal}`;
    }
  }
  const r = await sql`update users set display_name = ${displayName}, is_public = ${isPublic}, timezone = ${tz}, email = ${email}, goal = ${goal}
                      where id = ${u.id} returning id, username, display_name, is_public, timezone, email, goal`;
  return json({ user: publicUser(r[0] as User) });
});

route("PUT", "/api/me/password", true, async ({ req }, user) => {
  const b = await body(req);
  const current = str(b.current, 200, "Password");
  const next = str(b.next, 200, "Password");
  if (next.length < 8) throw bad("Passwords need at least 8 characters.");
  const r = await sql`select password_hash from users where id = ${user!.id}`;
  if (!(await Bun.password.verify(current, r[0].password_hash))) throw new HttpError(401, "Your current password isn't right.");
  await sql`update users set password_hash = ${await Bun.password.hash(next)} where id = ${user!.id}`;
  // Sign out every other device.
  const token = getCookie(req, COOKIE);
  await sql`delete from sessions where user_id = ${user!.id} and token <> ${await sha256(token || "")}`;
  return json({ ok: true });
});

route("POST", "/api/me/delete", true, async ({ req }, user) => {
  const b = await body(req);
  const r = await sql`select password_hash from users where id = ${user!.id}`;
  if (!(await Bun.password.verify(str(b.password, 200, "Password"), r[0].password_hash)))
    throw new HttpError(401, "That password isn't right.");
  await sql`delete from users where id = ${user!.id}`;
  return json({ ok: true }, 200, { "set-cookie": sessionCookie("", 0) });
});

// ---- password reset

const RESET_MINUTES = 60;

route("POST", "/api/password/forgot", false, async ({ req, server }) => {
  const b = await body(req);
  const who = str(b.who, 254, "Username or email").trim().toLowerCase().replace(/^@/, "");
  if (!who) throw bad("Enter your username or email.");
  if (!mailer.enabled()) throw new HttpError(503, "Password reset by email isn't switched on yet. Ask the person who invited you for help.");
  limit("forgot:" + clientIp(req, server), 8, 15 * 60_000);
  limit("forgot-who:" + who, 3, 15 * 60_000);
  const users = await sql`select id, username, display_name, email from users
                          where email is not null and (username = ${who} or lower(email) = ${who}) limit 5`;
  for (const u of users) {
    const token = newToken();
    await sql`insert into password_resets (token, user_id, expires_at)
              values (${await sha256(token)}, ${u.id}, now() + ${RESET_MINUTES + " minutes"}::interval)`;
    const link = `${appUrl(req)}/reset?token=${token}`;
    try {
      await mailer.send({ to: u.email, ...resetEmail(u.username, u.display_name, link) });
    } catch (e) {
      console.error("reset email failed", e);
      throw new HttpError(502, "We couldn't send the email just now. Please try again in a few minutes.");
    }
  }
  // Same answer whether or not an account matched.
  return json({ ok: true });
});

async function findReset(token: string) {
  if (!token || token.length > 100) return null;
  const r = await sql`select pr.token, pr.user_id, u.username, u.display_name from password_resets pr join users u on u.id = pr.user_id
                      where pr.token = ${await sha256(token)} and pr.used_at is null and pr.expires_at > now()`;
  return r[0] ?? null;
}

route("GET", "/api/password/reset", false, async ({ url }) => {
  const r = await findReset(url.searchParams.get("token") || "");
  if (!r) throw new HttpError(410, "This reset link has expired or was already used. Ask for a new one.");
  return json({ username: r.username, displayName: r.display_name });
});

route("POST", "/api/password/reset", false, async ({ req, server }) => {
  limit("reset:" + clientIp(req, server), 20, 15 * 60_000);
  const b = await body(req);
  const password = str(b.password, 200, "Password");
  if (password.length < 8) throw bad("Passwords need at least 8 characters.");
  const r = await findReset(str(b.token, 100, "Token"));
  if (!r) throw new HttpError(410, "This reset link has expired or was already used. Ask for a new one.");
  const hash = await Bun.password.hash(password);
  await sql.begin(async (tx) => {
    await tx`update users set password_hash = ${hash} where id = ${r.user_id}`;
    await tx`update password_resets set used_at = now() where user_id = ${r.user_id} and used_at is null`;
    await tx`delete from sessions where user_id = ${r.user_id}`;
  });
  const cookie = await startSession(r.user_id);
  const u = await sql`select id, username, display_name, is_public, timezone, email, goal from users where id = ${r.user_id}`;
  return json({ user: publicUser(u[0] as User) }, 200, { "set-cookie": cookie });
});

// ---- import (Word, Google Docs, text)

route("POST", "/api/import/parse", true, async ({ req }) => {
  const ct = req.headers.get("content-type") || "";
  let parsed: { blocks: any[]; title: string | null };
  let fallbackTitle = "Imported";
  try {
    if (ct.includes("multipart/form-data")) {
      const form = await req.formData();
      const file = form.get("file");
      if (!(file instanceof Blob)) throw bad("Choose a file to import.");
      const name = (file as File).name || "Imported";
      fallbackTitle = name.replace(/\.[^.]+$/, "").replace(/[_]+/g, " ").trim() || "Imported";
      const lower = name.toLowerCase();
      if (file.size > 20 * 1024 * 1024) throw bad("That file is too big (20 MB at most).");
      if (lower.endsWith(".docx")) parsed = await parseDocx(Buffer.from(await file.arrayBuffer()));
      else if (lower.endsWith(".txt") || lower.endsWith(".md") || lower.endsWith(".markdown")) parsed = parseText(await file.text(), !lower.endsWith(".txt"));
      else if (lower.endsWith(".doc")) throw bad("Old .doc files need to be saved as .docx first (in Word: File → Save As → Word Document).");
      else throw bad("500words can import .docx, .txt and .md files.");
    } else {
      const b = await body(req);
      const buf = await fetchGoogle(str(b.url, 2000, "Link"), deps.fetch as any);
      parsed = await parseDocx(buf);
      fallbackTitle = "Imported from Google Docs";
    }
  } catch (e) {
    if (e instanceof ImportError) throw bad(e.message);
    throw e;
  }
  const words = parsed.blocks.filter((b) => b.t === "p").reduce((a, b) => a + countWords(b.text), 0);
  if (!words) throw bad("We couldn't find any writing in that document.");
  const type = suggestType(parsed.blocks as any);
  return json({
    title: parsed.title || fallbackTitle,
    blocks: parsed.blocks,
    words,
    suggestedType: type,
    headings: parsed.blocks.filter((b) => b.t.startsWith("h")).length,
    breaks: parsed.blocks.filter((b) => b.t === "break").length,
  });
});

function planFrom(b: any): { plan: Plan; type: ProjectType } {
  if (!isType(b.type)) throw bad("Pick a kind of project.");
  try {
    return { plan: planImport(b.type, validateBlocks(b.blocks)), type: b.type };
  } catch (e) {
    if (e instanceof ImportError) throw bad(e.message);
    throw e;
  }
}

route("POST", "/api/import/preview", true, async ({ req }) => {
  const { plan } = planFrom(await body(req));
  return json(summarize(plan));
});

route("POST", "/api/import", true, async ({ req }, user) => {
  const b = await body(req);
  const { plan, type } = planFrom(b);
  const title = str(b.title, 200, "Title").trim() || "Imported";
  // Imported text was written before today, so it is stored without a
  // node_days row: it never counts toward the daily 500.
  const p = await sql.begin(async (tx) => {
    const r = await tx`insert into projects (user_id, type, title) values (${user!.id}, ${type}, ${title}) returning *`;
    const proj = r[0];
    if (plan.page !== null) {
      if (TYPES[type].notes) await insertNode(tx, proj.id, null, "overview", "Notes");
      await insertNode(tx, proj.id, null, "page", "", { body: plan.page });
      return proj;
    }
    await insertNode(tx, proj.id, null, "overview", "Overview");
    if (plan.scenes) {
      for (const s of plan.scenes) await insertNode(tx, proj.id, null, "scene", s.title.slice(0, 200), { body: s.body });
    } else {
      const kind = TYPES[type].container!;
      for (const c of plan.containers!) {
        const cn = await insertNode(tx, proj.id, null, kind, c.title.slice(0, 200));
        for (const s of c.scenes) await insertNode(tx, proj.id, cn.id, "scene", s.title.slice(0, 200), { body: s.body });
      }
    }
    return proj;
  });
  return json({ project: { id: p.id, type: p.type, title: p.title } }, 201);
});

// ---- projects

route("GET", "/api/projects", true, async (_c, user) => {
  const rows = await sql`
    select p.id, p.type, p.title, p.created_at, p.updated_at,
      coalesce(sum(n.words) filter (where n.kind in ('scene','page')), 0)::int as words,
      count(*) filter (where n.kind = 'scene')::int as scenes,
      count(*) filter (where n.kind in ('chapter','act'))::int as containers
    from projects p left join nodes n on n.project_id = p.id
    where p.user_id = ${user!.id}
    group by p.id order by p.updated_at desc`;
  return json({
    projects: rows.map((r: any) => ({
      id: r.id, type: r.type, title: r.title, words: r.words, scenes: r.scenes, containers: r.containers,
      createdAt: r.created_at, updatedAt: r.updated_at,
    })),
  });
});

route("POST", "/api/projects", true, async ({ req }, user) => {
  const b = await body(req);
  if (!isType(b.type)) throw bad("Pick a kind of project.");
  const title = str(b.title, 200, "Title").trim() || "Untitled";
  const p = await sql.begin((tx) => createProject(tx, user!.id, b.type, title));
  return json({ project: { id: p.id, type: p.type, title: p.title } }, 201);
});

route("GET", "/api/projects/:id", true, async ({ params }, user) => {
  const p = await ownProject(user!.id, id(params.id));
  const nodes = await sql`select id, parent_id, kind, title, summary, words, position, updated_at
                          from nodes where project_id = ${p.id} order by position, id`;
  return json({
    project: { id: p.id, type: p.type, title: p.title, updatedAt: p.updated_at },
    nodes: nodes.map((n: any) => toNode(n)),
  });
});

route("PUT", "/api/projects/:id", true, async ({ req, params }, user) => {
  const p = await ownProject(user!.id, id(params.id));
  const b = await body(req);
  const title = str(b.title, 200, "Title").trim() || "Untitled";
  await sql`update projects set title = ${title}, updated_at = now() where id = ${p.id}`;
  return json({ ok: true, title });
});

route("DELETE", "/api/projects/:id", true, async ({ params }, user) => {
  const p = await ownProject(user!.id, id(params.id));
  await sql`delete from projects where id = ${p.id}`;
  return json({ ok: true });
});

route("POST", "/api/projects/:id/convert", true, async ({ req, params }, user) => {
  const b = await body(req);
  if (!isType(b.type)) throw bad("Pick a kind of project.");
  await sql.begin(async (tx) => {
    const p = await ownProject(user!.id, id(params.id), tx);
    await tx`select id from nodes where project_id = ${p.id} for update`;
    await convertProject(tx, user!, p, b.type, b.breaks !== false);
  });
  return json({ ok: true });
});

async function manuscriptParts(projectId: number) {
  const nodes = await sql`select * from nodes where project_id = ${projectId}`;
  const containers = new Map(nodes.filter((n: any) => n.kind === "chapter" || n.kind === "act").map((n: any) => [n.id, n]));
  return orderedLeaves(nodes).map((l: any) => ({
    id: l.id,
    title: l.title,
    container: l.parent_id ? (containers.get(l.parent_id) as any)?.title ?? null : null,
    containerId: l.parent_id,
    body: l.body,
    words: l.words,
  }));
}

const flag = (v: string | null, dflt: boolean) => (v === null ? dflt : v === "1" || v === "true");

route("GET", "/api/projects/:id/export.docx", true, async ({ params, url }, user) => {
  const p = await ownProject(user!.id, id(params.id));
  const parts = await manuscriptParts(p.id);
  const def = TYPES[p.type as ProjectType];
  const buf = await buildDocx({
    title: p.title, author: user!.display_name, type: p.type, parts,
    titles: flag(url.searchParams.get("titles"), true), breaks: flag(url.searchParams.get("breaks"), true),
    hasContainers: !!def.container, single: def.single,
  });
  const name = safeFilename(p.title);
  return new Response(buf, {
    headers: {
      "content-type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "content-disposition": `attachment; filename="${name.replace(/[^\x20-\x7e]/g, "_")}.docx"; filename*=UTF-8''${encodeURIComponent(name)}.docx`,
      "cache-control": "no-store",
    },
  });
});

// ---- sharing one story by private link

function shareState(p: any) {
  return { token: p.share_token ?? null, titles: p.share_titles, breaks: p.share_breaks };
}

route("GET", "/api/projects/:id/share", true, async ({ params }, user) => {
  const p = await ownProject(user!.id, id(params.id));
  return json(shareState(p));
});

route("POST", "/api/projects/:id/share", true, async ({ req, params }, user) => {
  const p = await ownProject(user!.id, id(params.id));
  const b = await body(req);
  let token = p.share_token;
  if (b.enabled === false) token = null;
  else if (b.enabled === true && (!token || b.newLink)) token = newToken();
  const titles = b.titles !== undefined ? !!b.titles : p.share_titles;
  const breaks = b.breaks !== undefined ? !!b.breaks : p.share_breaks;
  const r = await sql`update projects set share_token = ${token}, share_titles = ${titles}, share_breaks = ${breaks}
                      where id = ${p.id} returning share_token, share_titles, share_breaks`;
  return json(shareState(r[0]));
});

route("GET", "/api/shared/:token", false, async ({ params }) => {
  const token = decodeURIComponent(params.token);
  if (!/^[A-Za-z0-9_-]{20,60}$/.test(token)) throw notFound();
  const r = await sql`select p.*, u.display_name from projects p join users u on u.id = p.user_id where p.share_token = ${token}`;
  if (!r.length) throw new HttpError(404, "This link isn't shared anymore.");
  const p = r[0];
  const parts = (await manuscriptParts(p.id)).map(({ id: _id, ...rest }) => rest);
  return json({
    project: { title: p.title, type: p.type, author: p.display_name },
    parts, titles: p.share_titles, breaks: p.share_breaks,
  }, 200, { "x-robots-tag": "noindex, nofollow" });
});

route("GET", "/api/projects/:id/manuscript", true, async ({ params }, user) => {
  const p = await ownProject(user!.id, id(params.id));
  const nodes = await sql`select * from nodes where project_id = ${p.id}`;
  const containers = new Map(nodes.filter((n: any) => n.kind === "chapter" || n.kind === "act").map((n: any) => [n.id, n]));
  const parts = orderedLeaves(nodes).map((l: any) => ({
    id: l.id,
    title: l.title,
    container: l.parent_id ? (containers.get(l.parent_id) as any)?.title ?? null : null,
    containerId: l.parent_id,
    body: l.body,
    words: l.words,
  }));
  return json({ project: { id: p.id, type: p.type, title: p.title }, parts });
});

// ---- nodes

route("POST", "/api/projects/:id/nodes", true, async ({ req, params }, user) => {
  const b = await body(req);
  const node = await sql.begin(async (tx) => {
    const p = await ownProject(user!.id, id(params.id), tx);
    const def = TYPES[p.type as ProjectType];
    if (def.single) throw bad("Poems and freeform pieces are a single page.");
    const kind = b.kind;
    let parentId: number | null = null;
    let title = str(b.title, 200, "Title").trim();
    if (kind === "character") {
      title ||= p.type === "memoir" ? "New person" : "New character";
    } else if (kind === "chapter" || kind === "act") {
      if (def.container !== kind) throw bad("That doesn't belong in this kind of project.");
      const n = await tx`select count(*)::int as c from nodes where project_id = ${p.id} and kind = ${kind}`;
      title ||= containerTitle(kind, n[0].c + 1);
    } else if (kind === "scene") {
      if (def.container) {
        const parent = await tx`select id from nodes where id = ${Number(b.parentId) || 0} and project_id = ${p.id} and kind = ${def.container}`;
        if (!parent.length) throw bad(`Scenes go inside a ${def.containerLabel!.toLowerCase()}.`);
        parentId = parent[0].id;
        const n = await tx`select count(*)::int as c from nodes where parent_id = ${parentId} and kind = 'scene'`;
        title ||= `Scene ${n[0].c + 1}`;
      } else {
        const n = await tx`select count(*)::int as c from nodes where project_id = ${p.id} and kind = 'scene'`;
        title ||= `Scene ${n[0].c + 1}`;
      }
    } else {
      throw bad("Unknown section type.");
    }
    const created = await insertNode(tx, p.id, parentId, kind, title);
    await touchProject(tx, p.id);
    return created;
  });
  return json({ node: toNode(node) }, 201);
});

route("GET", "/api/nodes/:id", true, async ({ params }, user) => {
  const n = await ownNode(user!.id, id(params.id));
  const day = dayIn(user!.timezone);
  const r = await sql`select baseline, current, pasted from node_days where user_id = ${user!.id} and node_id = ${n.id} and day = ${day}::date`;
  return json({
    node: toNode(n, true),
    day: r[0] ? { baseline: r[0].baseline, pasted: r[0].pasted } : { baseline: n.words, pasted: 0 },
    todayWords: await todayWords(user!.id, day),
  });
});

route("PUT", "/api/nodes/:id", true, async ({ req, params }, user) => {
  const b = await body(req);
  const day = dayIn(user!.timezone);
  const result = await sql.begin(async (tx) => {
    const n = await ownNode(user!.id, id(params.id), tx, true);
    const title = b.title !== undefined ? str(b.title, 200, "Title") : n.title;
    const summary = b.summary !== undefined ? str(b.summary, 20_000, "Notes") : n.summary;
    let dayRow = null;
    if (b.body !== undefined) {
      const text = str(b.body, MAX_BODY_CHARS, "Text");
      const words = countWords(text);
      const pastedDelta = Math.max(0, Math.min(Number(b.pasted) || 0, words));
      const existing = await tx`select * from node_days where user_id = ${user!.id} and node_id = ${n.id} and day = ${day}::date for update`;
      const baseline = existing[0]?.baseline ?? n.words;
      const prevCurrent = existing[0]?.current ?? n.words;
      const removed = Math.max(0, prevCurrent - words);
      // Words deleted are taken off the pasted tally first, so pasting
      // something and then deleting it doesn't cost you anything.
      const pasted = Math.max(0, (existing[0]?.pasted ?? 0) + pastedDelta - removed);
      await tx`insert into node_days (user_id, node_id, day, baseline, current, pasted)
               values (${user!.id}, ${n.id}, ${day}::date, ${baseline}, ${words}, ${pasted})
               on conflict (user_id, node_id, day) do update set current = ${words}, pasted = ${pasted}`;
      await tx`update nodes set body = ${text}, words = ${words}, title = ${title}, summary = ${summary}, updated_at = now() where id = ${n.id}`;
      dayRow = { baseline, pasted };
      n.words = words;
    } else {
      await tx`update nodes set title = ${title}, summary = ${summary}, updated_at = now() where id = ${n.id}`;
    }
    await touchProject(tx, n.project_id);
    return { words: n.words, dayRow, todayWords: await todayWords(user!.id, day, tx) };
  });
  return json({ ok: true, words: result.words, day: result.dayRow, todayWords: result.todayWords });
});

route("DELETE", "/api/nodes/:id", true, async ({ params }, user) => {
  await sql.begin(async (tx) => {
    const n = await ownNode(user!.id, id(params.id), tx, true);
    if (n.kind === "overview" || n.kind === "page") throw bad("That section can't be removed.");
    if (n.kind === "chapter" || n.kind === "act") {
      const left = await tx`select count(*)::int as c from nodes where project_id = ${n.project_id} and kind = ${n.kind}`;
      if (left[0].c <= 1) throw bad(`A project needs at least one ${n.kind}.`);
    }
    await tx`delete from nodes where id = ${n.id}`;
    await touchProject(tx, n.project_id);
  });
  return json({ ok: true });
});

route("POST", "/api/nodes/:id/move", true, async ({ req, params }, user) => {
  const b = await body(req);
  await sql.begin(async (tx) => {
    const n = await ownNode(user!.id, id(params.id), tx, true);
    let parentId: number | null = n.parent_id;
    if (b.parentId !== undefined && n.kind === "scene") {
      const def = TYPES[n.project_type as ProjectType];
      if (def.container) {
        const parent = await tx`select id from nodes where id = ${Number(b.parentId) || 0} and project_id = ${n.project_id} and kind = ${def.container}`;
        if (!parent.length) throw bad("Can't move it there.");
        parentId = parent[0].id;
      }
    }
    const siblings = parentId === null
      ? await tx`select id, kind from nodes where project_id = ${n.project_id} and parent_id is null and id <> ${n.id} order by position, id`
      : await tx`select id, kind from nodes where parent_id = ${parentId} and id <> ${n.id} order by position, id`;
    // Only reorder among siblings of the same kind (characters with
    // characters, chapters with chapters, scenes with scenes).
    const same = siblings.filter((s: any) => s.kind === n.kind);
    let index = Number(b.index);
    if (!Number.isInteger(index)) index = same.length;
    index = Math.max(0, Math.min(index, same.length));
    same.splice(index, 0, { id: n.id, kind: n.kind });
    let pos = 1;
    for (const s of same) {
      if (s.id === n.id) await tx`update nodes set parent_id = ${parentId}, position = ${pos} where id = ${s.id}`;
      else await tx`update nodes set position = ${pos} where id = ${s.id}`;
      pos++;
    }
    await touchProject(tx, n.project_id);
  });
  return json({ ok: true });
});

// ---- submissions

const SUBMITTABLE_TYPES = ["short_story", "personal_essay", "article", "poem", "freeform"];
const CONTACT_FIELDS = ["legalName", "byline", "address", "phone", "email", "website", "bio", "coverLetter"] as const;
const CONTACT_LIMITS: Record<string, number> = { legalName: 120, byline: 120, address: 400, phone: 40, email: 254, website: 300, bio: 2000, coverLetter: 5000 };
const METHODS = ["submittable", "email", "form", "pitch", "duosuma", "mail"];
const STATUSES = ["sent", "accepted", "declined", "withdrawn", "no_response"];

function defaultGenre(type: string, chosen: string | null) {
  if (chosen && (GENRES as readonly string[]).includes(chosen)) return chosen;
  return ({ short_story: "fiction", personal_essay: "nonfiction", article: "article", poem: "poetry" } as Record<string, string>)[type] ?? null;
}

export async function seedVenues() {
  for (const v of SEED_VENUES) {
    const { slug, ...data } = v;
    await sql`insert into venues (slug, owner_id, data) values (${slug}, null, ${JSON.stringify(data)}::text::jsonb)
              on conflict (slug) do update set data = excluded.data`;
  }
  const slugs = SEED_VENUES.map((v) => v.slug);
  await sql`delete from venues where owner_id is null and slug <> all(${slugs})`;
}

function venueOut(v: any) {
  const data = typeof v.data === "string" ? JSON.parse(v.data) : v.data;
  return { id: v.id, slug: v.slug, custom: v.owner_id !== null, ...data };
}

function contactOf(u: { contact?: any; email?: string | null }) {
  const c = (typeof u.contact === "string" ? JSON.parse(u.contact) : u.contact) || {};
  return { ...c, email: c.email || u.email || "", coverLetter: c.coverLetter || DEFAULT_COVER_LETTER };
}

async function submittablePieces(userId: number) {
  const rows = await sql`
    select p.id, p.type, p.title, p.tags, p.ai_themes, p.submit_genre, p.submit_bio, p.submit_letter, p.updated_at,
      coalesce(sum(n.words) filter (where n.kind in ('scene','page')), 0)::int as words
    from projects p left join nodes n on n.project_id = p.id
    where p.user_id = ${userId} and p.type in ${sql(SUBMITTABLE_TYPES)}
    group by p.id order by p.updated_at desc`;
  return rows.map((r: any) => ({
    id: r.id, type: r.type, title: r.title, words: r.words, tags: r.tags || [],
    aiThemes: r.ai_themes || null, genre: defaultGenre(r.type, r.submit_genre), updatedAt: r.updated_at,
    bio: r.submit_bio ?? null, coverLetter: r.submit_letter ?? null,
  }));
}

function intList(v: any): number[] {
  if (v == null) return [];
  if (typeof v === "string") return v.replace(/[{}]/g, "").split(",").filter(Boolean).map(Number);
  return Array.from(v as ArrayLike<number>, Number);
}

function submissionOut(r: any) {
  return {
    id: r.id, venueId: r.venue_id, venueName: r.venue_name, venueUrl: r.venue_url, projectIds: intList(r.project_ids), title: r.title,
    words: r.words, status: r.status, sentAt: r.sent_at instanceof Date ? r.sent_at.toISOString().slice(0, 10) : String(r.sent_at).slice(0, 10),
    respondedAt: r.responded_at ? (r.responded_at instanceof Date ? r.responded_at.toISOString().slice(0, 10) : String(r.responded_at).slice(0, 10)) : null,
    notes: r.notes, fee: r.fee_cents == null ? null : Number(r.fee_cents) / 100,
  };
}

route("GET", "/api/submit", true, async (_c, user) => {
  const u = (await sql`select contact, email from users where id = ${user!.id}`)[0];
  const subs = await sql`select * from submissions where user_id = ${user!.id} order by sent_at desc, id desc`;
  return json({
    contact: contactOf(u), defaultCoverLetter: DEFAULT_COVER_LETTER, aiEnabled: aiEnabled(), aiDailyLimit: AI_DAILY_LIMIT,
    themes: THEMES, pieces: await submittablePieces(user!.id), submissions: subs.map(submissionOut),
  });
});

route("PUT", "/api/me/contact", true, async ({ req }, user) => {
  const b = await body(req);
  const u = (await sql`select contact, email from users where id = ${user!.id}`)[0];
  const cur = (typeof u.contact === "string" ? JSON.parse(u.contact) : u.contact) || {};
  const next: Record<string, string> = { ...cur };
  for (const f of CONTACT_FIELDS) if (b[f] !== undefined) next[f] = str(b[f], CONTACT_LIMITS[f], f).trim();
  if (next.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(next.email)) throw bad("That email address doesn't look right.");
  if (next.website && !/^https?:\/\//i.test(next.website)) next.website = "https://" + next.website;
  await sql`update users set contact = ${JSON.stringify(next)}::text::jsonb where id = ${user!.id}`;
  return json({ contact: contactOf({ contact: next, email: u.email }) });
});

route("PUT", "/api/projects/:id/submit-meta", true, async ({ req, params }, user) => {
  const p = await ownProject(user!.id, id(params.id));
  const b = await body(req);
  const tags = b.tags !== undefined ? (Array.isArray(b.tags) ? [...new Set(b.tags.filter(isTheme))] : []) : p.tags;
  const genre = b.genre !== undefined ? ((GENRES as readonly string[]).includes(b.genre) ? b.genre : null) : p.submit_genre;
  // Per-piece overrides: a string sets it, null or blank goes back to the Settings default.
  const override = (v: any, max: number, label: string, cur: string | null) =>
    v === undefined ? cur : v === null ? null : (str(v, max, label).trim() || null);
  const bio = override(b.bio, 1500, "Bio", p.submit_bio ?? null);
  const letter = override(b.coverLetter, 6000, "Cover letter", p.submit_letter ?? null);
  await sql`update projects set tags = ${tags}, submit_genre = ${genre}, submit_bio = ${bio}, submit_letter = ${letter} where id = ${p.id}`;
  return json({ tags, genre: defaultGenre(p.type, genre), bio, coverLetter: letter });
});

route("POST", "/api/projects/:id/analyze", true, async ({ params }, user) => {
  const p = await ownProject(user!.id, id(params.id));
  if (!aiEnabled()) throw new HttpError(503, "AI suggestions aren't switched on for this site yet. You can still tag the piece yourself.");
  const day = dayIn(user!.timezone);
  const used = await sql`insert into ai_usage (user_id, day, calls) values (${user!.id}, ${day}::date, 1)
                         on conflict (user_id, day) do update set calls = ai_usage.calls + 1 returning calls`;
  if (used[0].calls > AI_DAILY_LIMIT) throw new HttpError(429, `That's the limit of ${AI_DAILY_LIMIT} AI reads for today. Tag it yourself, or try again tomorrow.`);
  const parts = await manuscriptParts(p.id);
  const text = parts.map((x: any) => toPlain(x.body)).join("\n\n").trim();
  if (!text) throw bad("There's nothing written in this piece yet.");
  let themes;
  try {
    themes = await suggestThemes(`${p.title}\n\n${text}`, deps.fetch as any);
  } catch (e) {
    if (e instanceof AiError) throw new HttpError(502, e.message);
    throw e;
  }
  const saved = { themes, at: new Date().toISOString() };
  await sql`update projects set ai_themes = ${JSON.stringify(saved)}::text::jsonb where id = ${p.id}`;
  return json(saved);
});

route("GET", "/api/submit/package.docx", true, async ({ url }, user) => {
  const ids = (url.searchParams.get("ids") || "").split(",").map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 12);
  if (!ids.length) throw bad("Choose a piece.");
  const pieces: { title: string; parts: { body: string }[]; words: number; genre: string | null }[] = [];
  for (const pid of ids) {
    const p = await ownProject(user!.id, pid);
    if (!SUBMITTABLE_TYPES.includes(p.type)) throw bad("That kind of project isn't set up for submissions.");
    const parts = await manuscriptParts(p.id);
    pieces.push({ title: p.title, parts, words: parts.reduce((s: number, x: any) => s + x.words, 0), genre: defaultGenre(p.type, p.submit_genre) });
  }
  const poetry = pieces.every((x) => x.genre === "poetry");
  if (!poetry && pieces.length > 1) throw bad("Send one story or essay at a time (poems can go several together).");
  const u = (await sql`select contact, email from users where id = ${user!.id}`)[0];
  const buf = await buildSubmissionDocx({
    kind: poetry ? "poetry" : "prose", pieces, contact: contactOf(u),
    blind: url.searchParams.get("blind") === "1", font: url.searchParams.get("font") === "courier" ? "courier" : "times",
  });
  const c = contactOf(u);
  const who = url.searchParams.get("blind") === "1" ? "" : ((c.byline || c.legalName || "").split(/\s+/).pop() || "") + " - ";
  const name = safeFilename(who + (pieces.length > 1 ? `${pieces.length} poems` : pieces[0].title));
  return new Response(buf, {
    headers: {
      "content-type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "content-disposition": `attachment; filename="${name.replace(/[^\x20-\x7e]/g, "_")}.docx"; filename*=UTF-8''${encodeURIComponent(name)}.docx`,
      "cache-control": "no-store",
    },
  });
});

route("GET", "/api/venues", true, async (_c, user) => {
  const rows = await sql`select * from venues where owner_id is null or owner_id = ${user!.id} order by owner_id nulls last, id`;
  return json({ venues: rows.map(venueOut) });
});

// Dollars (number or "3.50" / "$3") → cents; null when blank. Throws on nonsense.
function feeOf(v: any): number | null {
  if (v === undefined || v === null || v === "") return null;
  const n = typeof v === "number" ? v : Number(String(v).replace(/[$,\s]/g, ""));
  if (!Number.isFinite(n) || n < 0 || n > 1000) throw bad("Enter a fee between $0 and $1,000.");
  return Math.round(n * 100);
}

function venueData(b: any) {
  const name = str(b.name, 160, "Name").trim();
  if (!name) throw bad("Give the publication a name.");
  let url = str(b.url, 500, "Link").trim();
  if (url && !/^https?:\/\//i.test(url)) url = "https://" + url;
  const genres = Array.isArray(b.genres) ? b.genres.filter((g: any) => (GENRES as readonly string[]).includes(g)) : [];
  if (!genres.length) throw bad("Pick at least one kind of writing it takes.");
  const themes = Array.isArray(b.themes) ? b.themes.filter(isTheme) : [];
  const maxWords: Record<string, number> = {};
  const mw = Number(b.maxWords);
  if (Number.isFinite(mw) && mw > 0) for (const g of genres) if (g !== "poetry") maxWords[g] = Math.round(mw);
  const maxPoems = Number(b.maxPoems);
  const method = METHODS.includes(b.method) ? b.method : "form";
  const email = str(b.email, 254, "Email").trim();
  return {
    name, url, genres, themes, maxWords, ...(Number.isFinite(maxPoems) && maxPoems > 0 ? { maxPoems: Math.round(maxPoems) } : {}),
    method, ...(email ? { email } : {}),
    ...(["yes", "token", "no"].includes(b.pays) ? { pays: b.pays } : {}),
    ...(["free", "some", "fee"].includes(b.fee) ? { fee: b.fee } : {}),
    ...(feeOf(b.feeAmount) ? { feeAmount: feeOf(b.feeAmount)! / 100 } : {}),
    ...(str(b.feeNote, 200, "Fee note").trim() ? { feeNote: str(b.feeNote, 200, "Fee note").trim() } : {}),
    ...(typeof b.simultaneous === "boolean" ? { simultaneous: b.simultaneous } : {}),
    blind: !!b.blind, notes: str(b.notes, 600, "Notes").trim(), period: str(b.period, 120, "Reading period").trim(),
  };
}

route("POST", "/api/venues", true, async ({ req }, user) => {
  const data = venueData(await body(req));
  const r = await sql`insert into venues (owner_id, data) values (${user!.id}, ${JSON.stringify(data)}::text::jsonb) returning *`;
  return json({ venue: venueOut(r[0]) }, 201);
});

route("PUT", "/api/venues/:id", true, async ({ req, params }, user) => {
  const data = venueData(await body(req));
  const r = await sql`update venues set data = ${JSON.stringify(data)}::text::jsonb where id = ${id(params.id)} and owner_id = ${user!.id} returning *`;
  if (!r.length) throw notFound();
  return json({ venue: venueOut(r[0]) });
});

route("DELETE", "/api/venues/:id", true, async ({ params }, user) => {
  const r = await sql`delete from venues where id = ${id(params.id)} and owner_id = ${user!.id} returning id`;
  if (!r.length) throw notFound();
  return json({ ok: true });
});

route("POST", "/api/submissions", true, async ({ req }, user) => {
  const b = await body(req);
  const ids = (Array.isArray(b.projectIds) ? b.projectIds : []).map(Number).filter((n: number) => Number.isInteger(n) && n > 0).slice(0, 12);
  if (!ids.length) throw bad("Choose what you sent.");
  const titles: string[] = [];
  let words = 0;
  for (const pid of ids) {
    const p = await ownProject(user!.id, pid);
    titles.push(p.title);
    const w = await sql`select coalesce(sum(words), 0)::int as w from nodes where project_id = ${p.id} and kind in ('scene','page')`;
    words += w[0].w;
  }
  let feeCents = b.fee !== undefined ? feeOf(b.fee) : null;
  let venueId: number | null = null, venueName = str(b.venueName, 160, "Publication").trim(), venueUrl = str(b.venueUrl, 500, "Link").trim();
  if (b.venueId) {
    const v = await sql`select * from venues where id = ${Number(b.venueId) || 0} and (owner_id is null or owner_id = ${user!.id})`;
    if (!v.length) throw bad("Unknown publication.");
    const d = venueOut(v[0]);
    venueId = d.id; venueName = d.name; venueUrl = d.url || "";
    // Not given: use what the publication usually charges, if we know.
    if (b.fee === undefined) feeCents = d.fee === "free" ? 0 : d.fee === "fee" && typeof d.feeAmount === "number" ? Math.round(d.feeAmount * 100) : null;
  }
  if (!venueName) throw bad("Which publication did you send it to?");
  const sentAt = /^\d{4}-\d{2}-\d{2}$/.test(b.sentAt || "") ? b.sentAt : dayIn(user!.timezone);
  const r = await sql`insert into submissions (user_id, venue_id, venue_name, venue_url, project_ids, title, words, sent_at, notes, fee_cents)
                      values (${user!.id}, ${venueId}, ${venueName}, ${venueUrl}, ${ids}, ${titles.join(" · ")}, ${words}, ${sentAt}::date, ${str(b.notes, 2000, "Notes")}, ${feeCents})
                      returning *`;
  return json({ submission: submissionOut(r[0]) }, 201);
});

route("PUT", "/api/submissions/:id", true, async ({ req, params }, user) => {
  const b = await body(req);
  const cur = await sql`select * from submissions where id = ${id(params.id)} and user_id = ${user!.id}`;
  if (!cur.length) throw notFound();
  const status = b.status !== undefined ? (STATUSES.includes(b.status) ? b.status : cur[0].status) : cur[0].status;
  let responded = cur[0].responded_at;
  if (b.status !== undefined && status !== cur[0].status) responded = status === "sent" ? null : dayIn(user!.timezone);
  if (b.respondedAt !== undefined) responded = /^\d{4}-\d{2}-\d{2}$/.test(b.respondedAt || "") ? b.respondedAt : null;
  const notes = b.notes !== undefined ? str(b.notes, 2000, "Notes") : cur[0].notes;
  const sentAt = /^\d{4}-\d{2}-\d{2}$/.test(b.sentAt || "") ? b.sentAt : cur[0].sent_at;
  const feeCents = b.fee !== undefined ? feeOf(b.fee) : cur[0].fee_cents;
  const r = await sql`update submissions set status = ${status}, responded_at = ${responded}, notes = ${notes}, sent_at = ${sentAt}, fee_cents = ${feeCents}
                      where id = ${cur[0].id} returning *`;
  return json({ submission: submissionOut(r[0]) });
});

route("DELETE", "/api/submissions/:id", true, async ({ params }, user) => {
  const r = await sql`delete from submissions where id = ${id(params.id)} and user_id = ${user!.id} returning id`;
  if (!r.length) throw notFound();
  return json({ ok: true });
});

// ---- stats & friends

route("GET", "/api/stats", true, async (_c, user) => json(await statsFor(user!)));

function summaryFor(u: any, s: any) {
  return {
    username: u.username, displayName: u.display_name, isPublic: u.is_public,
    stats: s && { todayWords: s.todayWords, streak: s.streak, longestStreak: s.longestStreak, daysMet: s.daysMet, totalWords: s.totalWords, goal: s.goal },
  };
}

route("GET", "/api/friends", true, async (_c, user) => {
  const rows = await sql`
    select u.id, u.username, u.display_name, u.is_public, u.timezone
    from follows f join users u on u.id = f.followee_id
    where f.follower_id = ${user!.id} order by u.display_name`;
  const friends = [];
  for (const u of rows) friends.push(summaryFor(u, u.is_public ? await statsFor(u) : null));
  const followers = await sql`select count(*)::int as c from follows where followee_id = ${user!.id}`;
  return json({ friends, followers: followers[0].c });
});

route("POST", "/api/friends", true, async ({ req }, user) => {
  const b = await body(req);
  const username = str(b.username, 64, "Username").trim().toLowerCase().replace(/^@/, "");
  const r = await sql`select id from users where username = ${username}`;
  if (!r.length) throw new HttpError(404, "No writer by that username.");
  if (r[0].id === user!.id) throw bad("That's you!");
  await sql`insert into follows (follower_id, followee_id) values (${user!.id}, ${r[0].id}) on conflict do nothing`;
  return json({ ok: true }, 201);
});

route("DELETE", "/api/friends/:username", true, async ({ params }, user) => {
  await sql`delete from follows where follower_id = ${user!.id}
            and followee_id = (select id from users where username = ${decodeURIComponent(params.username)})`;
  return json({ ok: true });
});

route("GET", "/api/writers/:username", true, async ({ params }, user) => {
  const r = await sql`select id, username, display_name, is_public, timezone from users where username = ${decodeURIComponent(params.username).toLowerCase()}`;
  if (!r.length) throw notFound();
  const u = r[0];
  const visible = u.is_public || u.id === user!.id;
  const s = visible ? await statsFor(u) : null;
  const following = await sql`select 1 from follows where follower_id = ${user!.id} and followee_id = ${u.id}`;
  return json({ ...summaryFor(u, s), history: s?.history ?? null, today: s?.today ?? null, following: following.length > 0, isMe: u.id === user!.id });
});

// ---------- static files ----------------------------------------------------

const STATIC_TYPES: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json",
  ".txt": "text/plain; charset=utf-8",
  ".html": "text/html; charset=utf-8",
};

async function serveStatic(pathname: string) {
  const rel = normalize(pathname).replace(/^(\.\.[/\\])+/, "");
  const ext = rel.slice(rel.lastIndexOf("."));
  if (!STATIC_TYPES[ext] || rel.endsWith(".html")) return null;
  const file = Bun.file(join(PUBLIC_DIR, rel));
  if (!(await file.exists())) return null;
  return new Response(file, { headers: { "content-type": STATIC_TYPES[ext], "cache-control": "public, max-age=300" } });
}

async function serveIndex() {
  return new Response(Bun.file(join(PUBLIC_DIR, "index.html")), {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" },
  });
}

// ---------- server ----------------------------------------------------------

export async function handle(req: Request, server: any): Promise<Response> {
  const url = new URL(req.url);
  try {
    if (req.method !== "GET" && req.method !== "HEAD") {
      // Same-origin check for anything that changes data.
      const origin = req.headers.get("origin");
      if (origin && new URL(origin).host !== (req.headers.get("x-forwarded-host") || url.host)) {
        throw new HttpError(403, "Cross-site request refused");
      }
    }
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = url.pathname.match(r.re);
      if (!m) continue;
      const params: Record<string, string> = {};
      r.keys.forEach((k, i) => (params[k] = m[i + 1]));
      const user = await currentUser(req);
      if (r.auth && !user) throw new HttpError(401, "Please sign in.");
      return await r.h({ req, url, params, server }, user);
    }
    if (url.pathname.startsWith("/api/")) throw notFound();
    if (req.method === "GET" || req.method === "HEAD") {
      const s = await serveStatic(url.pathname);
      if (s) return s;
      const page = await serveIndex();
      if (url.pathname.startsWith("/s/") || url.pathname === "/reset") page.headers.set("x-robots-tag", "noindex, nofollow");
      return page;
    }
    throw notFound();
  } catch (e: any) {
    if (e instanceof HttpError) return json({ error: e.message }, e.status);
    console.error(e);
    return json({ error: "Something went wrong on our end." }, 500);
  }
}

if (import.meta.main) {
  await migrate();
  await seedVenues();
  // Tidy expired sessions once an hour.
  setInterval(() => sql`delete from sessions where expires_at < now()`.catch(() => {}), 3600_000);
  Bun.serve({
    port: PORT,
    maxRequestBodySize: 25 * 1024 * 1024,
    fetch: async (req, server) => withSecurity(await handle(req, server)),
  });
  console.log(`500words listening on ${PORT}`);
}
