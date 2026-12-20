import { test, expect, beforeAll } from "bun:test";

process.env.DATABASE_URL ||= "postgres://postgres@localhost:5433/w500_test?host=/tmp";
const { sql, migrate } = await import("../src/db");
const { handle } = await import("../src/server");
const { countWords, streaks, dayIn } = await import("../src/words");

beforeAll(async () => {
  await sql.unsafe("drop schema public cascade; create schema public;");
  await migrate();
});

class Client {
  cookie = "";
  async req(method: string, path: string, body?: any) {
    const headers: Record<string, string> = { "x-forwarded-for": "10.0.0." + Math.floor(Math.random() * 200) };
    if (this.cookie) headers.cookie = this.cookie;
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await handle(new Request("http://localhost" + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), null);
    const sc = res.headers.get("set-cookie");
    if (sc) this.cookie = sc.split(";")[0];
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
  }
  get = (p: string) => this.req("GET", p);
  post = (p: string, b: any = {}) => this.req("POST", p, b);
  put = (p: string, b: any) => this.req("PUT", p, b);
  del = (p: string) => this.req("DELETE", p);
}

async function user(name: string) {
  const c = new Client();
  const r = await c.post("/api/signup", { username: name, password: "correct horse", timezone: "America/New_York" });
  expect(r.status).toBe(201);
  return c;
}
const words = (n: number, w = "word") => Array.from({ length: n }, () => w).join(" ");

test("word counting", () => {
  expect(countWords("")).toBe(0);
  expect(countWords("Hello, world!")).toBe(2);
  expect(countWords("It's a well-known fact — isn't it?")).toBe(6);
  expect(countWords("  \n\n * * * \n ")).toBe(0);
  expect(countWords("Café naïve 1999 über")).toBe(4);
});

test("streaks", () => {
  const m = new Map([["2026-11-20", 600], ["2026-11-21", 500], ["2026-11-22", 520], ["2026-11-23", 700], ["2026-11-10", 900]]);
  expect(streaks(m, "2026-11-24")).toEqual({ current: 4, longest: 4, daysMet: 5 });
  m.set("2026-11-24", 510);
  expect(streaks(m, "2026-11-24").current).toBe(5);
  expect(streaks(m, "2026-11-26").current).toBe(0);
});

test("auth: sign-up rules, login, wrong password, signed-out access", async () => {
  const c = new Client();
  expect((await c.post("/api/signup", { username: "A b", password: "longenough" })).status).toBe(400);
  expect((await c.post("/api/signup", { username: "shorty", password: "short" })).status).toBe(400);
  await user("ruth");
  expect((await new Client().post("/api/signup", { username: "Ruth", password: "whatever123" })).status).toBe(409);
  expect((await new Client().post("/api/login", { username: "ruth", password: "nope nope" })).status).toBe(401);
  const ok = new Client();
  expect((await ok.post("/api/login", { username: "RUTH", password: "correct horse" })).status).toBe(200);
  expect((await ok.get("/api/projects")).status).toBe(200);
  expect((await new Client().get("/api/projects")).status).toBe(401);
});

test("new projects get the right structure", async () => {
  const c = await user("structure");
  const shape = async (type: string) => {
    const p = (await c.post("/api/projects", { type, title: type })).data.project;
    const { nodes } = (await c.get(`/api/projects/${p.id}`)).data;
    return nodes.map((n: any) => n.kind).sort().join(",");
  };
  expect(await shape("novel")).toBe("chapter,overview,scene");
  expect(await shape("short_story")).toBe("overview,scene");
  expect(await shape("play")).toBe("act,overview,scene");
  expect(await shape("script")).toBe("act,overview,scene");
  expect(await shape("poem")).toBe("page");
  expect(await shape("freeform")).toBe("page");
  expect(await shape("memoir")).toBe("chapter,overview,scene");
  expect(await shape("personal_essay")).toBe("overview,page");
  expect(await shape("article")).toBe("overview,page");
  expect((await c.post("/api/projects", { type: "essay" })).status).toBe(400);
});

test("daily count: net new words per node, pastes excluded, paste-then-delete costs nothing", async () => {
  const c = await user("counter");
  const p = (await c.post("/api/projects", { type: "short_story", title: "S" })).data.project;
  const { nodes } = (await c.get(`/api/projects/${p.id}`)).data;
  const scene = nodes.find((n: any) => n.kind === "scene");
  const overview = nodes.find((n: any) => n.kind === "overview");

  let r = await c.put(`/api/nodes/${scene.id}`, { body: words(120) });
  expect(r.data.todayWords).toBe(120);
  r = await c.put(`/api/nodes/${overview.id}`, { body: words(80) });
  expect(r.data.todayWords).toBe(200);
  // Paste 300 words: they're stored but don't count.
  r = await c.put(`/api/nodes/${scene.id}`, { body: words(420), pasted: 300 });
  expect(r.data.words).toBe(420);
  expect(r.data.todayWords).toBe(200);
  // Delete the pasted chunk, then type 50 more: those 50 count.
  r = await c.put(`/api/nodes/${scene.id}`, { body: words(120) });
  expect(r.data.todayWords).toBe(200);
  r = await c.put(`/api/nodes/${scene.id}`, { body: words(170) });
  expect(r.data.todayWords).toBe(250);
  // Deleting below the day's starting point never goes negative.
  r = await c.put(`/api/nodes/${scene.id}`, { body: "" });
  expect(r.data.todayWords).toBe(80);
  // Title/notes-only saves don't change the count; notes don't count.
  r = await c.put(`/api/nodes/${scene.id}`, { summary: words(400), title: "Renamed" });
  expect((await c.get("/api/stats")).data.todayWords).toBe(80);
});

test("words written yesterday don't count today; streak builds", async () => {
  const c = await user("yesterday");
  const me = (await c.get("/api/me")).data.user;
  const p = (await c.post("/api/projects", { type: "freeform", title: "F" })).data.project;
  const page = (await c.get(`/api/projects/${p.id}`)).data.nodes[0];
  const today = dayIn("America/New_York");
  const y = new Date(today + "T12:00:00Z"); y.setUTCDate(y.getUTCDate() - 1);
  const yday = y.toISOString().slice(0, 10);
  // Pretend 600 words were written yesterday.
  await sql`update nodes set body = ${words(600)}, words = 600 where id = ${page.id}`;
  await sql`insert into node_days (user_id, node_id, day, baseline, current, pasted) values (${me.id}, ${page.id}, ${yday}::date, 0, 600, 0)`;
  let s = (await c.get("/api/stats")).data;
  expect(s.todayWords).toBe(0);
  expect(s.streak).toBe(1);
  const r = await c.put(`/api/nodes/${page.id}`, { body: words(1100) });
  expect(r.data.todayWords).toBe(500);
  s = (await c.get("/api/stats")).data;
  expect(s.streak).toBe(2);
  expect(s.totalWords).toBe(1100);
  expect(s.daysMet).toBe(2);
});

test("convert freeform → novel → play → short story → poem, keeping words and today's count", async () => {
  const c = await user("converter");
  const p = (await c.post("/api/projects", { type: "freeform", title: "Draft" })).data.project;
  const page = (await c.get(`/api/projects/${p.id}`)).data.nodes[0];
  await c.put(`/api/nodes/${page.id}`, { body: "Once upon a time there was a lamp." });
  const before = (await c.get("/api/stats")).data.todayWords;

  expect((await c.post(`/api/projects/${p.id}/convert`, { type: "novel" })).status).toBe(200);
  let { project, nodes } = (await c.get(`/api/projects/${p.id}`)).data;
  expect(project.type).toBe("novel");
  const chapter = nodes.find((n: any) => n.kind === "chapter");
  const scene = nodes.find((n: any) => n.id === page.id);
  expect(scene.kind).toBe("scene");
  expect(scene.parentId).toBe(chapter.id);
  expect(nodes.some((n: any) => n.kind === "overview")).toBe(true);

  // Add a second chapter + scene, then a character.
  const ch2 = (await c.post(`/api/projects/${p.id}/nodes`, { kind: "chapter" })).data.node;
  expect(ch2.title).toBe("Chapter 2");
  const s2 = (await c.post(`/api/projects/${p.id}/nodes`, { kind: "scene", parentId: ch2.id })).data.node;
  await c.put(`/api/nodes/${s2.id}`, { body: "The lamp went out." });
  await c.post(`/api/projects/${p.id}/nodes`, { kind: "character", title: "Mira" });

  await c.post(`/api/projects/${p.id}/convert`, { type: "play" });
  ({ nodes } = (await c.get(`/api/projects/${p.id}`)).data);
  expect(nodes.filter((n: any) => n.kind === "act").map((n: any) => n.title)).toEqual(["Chapter 1", "Chapter 2"]);
  expect(nodes.filter((n: any) => n.kind === "chapter").length).toBe(0);

  await c.post(`/api/projects/${p.id}/convert`, { type: "short_story" });
  ({ nodes } = (await c.get(`/api/projects/${p.id}`)).data);
  const scenes = nodes.filter((n: any) => n.kind === "scene").sort((a: any, b: any) => a.position - b.position);
  expect(scenes.map((s: any) => s.id)).toEqual([page.id, s2.id]);
  expect(scenes.every((s: any) => s.parentId === null)).toBe(true);
  expect(nodes.some((n: any) => n.kind === "act")).toBe(false);

  const mid = (await c.get("/api/stats")).data.todayWords;
  await c.post(`/api/projects/${p.id}/convert`, { type: "poem" });
  ({ nodes } = (await c.get(`/api/projects/${p.id}`)).data);
  const single = nodes.filter((n: any) => n.kind === "page");
  expect(single.length).toBe(1);
  const full = (await c.get(`/api/nodes/${single[0].id}`)).data.node;
  expect(full.body).toBe("Once upon a time there was a lamp.\n\n\\* \\* \\*\n\nThe lamp went out.");
  // Joining scenes isn't new writing: today's count is unchanged.
  expect((await c.get("/api/stats")).data.todayWords).toBe(mid);
  expect(mid).toBeGreaterThan(before);
  // Characters survive (hidden) and return when it becomes a novel again.
  await c.post(`/api/projects/${p.id}/convert`, { type: "novel" });
  ({ nodes } = (await c.get(`/api/projects/${p.id}`)).data);
  expect(nodes.some((n: any) => n.kind === "character" && n.title === "Mira")).toBe(true);
  expect(nodes.filter((n: any) => n.kind === "overview").length).toBe(1);
});

test("moving scenes and chapters; scenes must live in a chapter", async () => {
  const c = await user("mover");
  const p = (await c.post("/api/projects", { type: "novel", title: "N" })).data.project;
  let { nodes } = (await c.get(`/api/projects/${p.id}`)).data;
  const ch1 = nodes.find((n: any) => n.kind === "chapter");
  const ch2 = (await c.post(`/api/projects/${p.id}/nodes`, { kind: "chapter" })).data.node;
  expect((await c.post(`/api/projects/${p.id}/nodes`, { kind: "scene" })).status).toBe(400);
  expect((await c.post(`/api/projects/${p.id}/nodes`, { kind: "act" })).status).toBe(400);
  const a = (await c.post(`/api/projects/${p.id}/nodes`, { kind: "scene", parentId: ch2.id, title: "A" })).data.node;
  const b = (await c.post(`/api/projects/${p.id}/nodes`, { kind: "scene", parentId: ch2.id, title: "B" })).data.node;
  await c.post(`/api/nodes/${b.id}/move`, { index: 0 });
  ({ nodes } = (await c.get(`/api/projects/${p.id}`)).data);
  const order = nodes.filter((n: any) => n.parentId === ch2.id).sort((x: any, y: any) => x.position - y.position).map((n: any) => n.title);
  expect(order).toEqual(["B", "A"]);
  await c.post(`/api/nodes/${a.id}/move`, { parentId: ch1.id, index: 0 });
  ({ nodes } = (await c.get(`/api/projects/${p.id}`)).data);
  expect(nodes.find((n: any) => n.id === a.id).parentId).toBe(ch1.id);
  // Manuscript order: chapter 1 (A, Scene 1), chapter 2 (B)
  const ms = (await c.get(`/api/projects/${p.id}/manuscript`)).data.parts.map((x: any) => x.title);
  expect(ms).toEqual(["A", "Scene 1", "B"]);
  // Move chapter 2 above chapter 1
  await c.post(`/api/nodes/${ch2.id}/move`, { index: 0 });
  const ms2 = (await c.get(`/api/projects/${p.id}/manuscript`)).data.parts.map((x: any) => x.title);
  expect(ms2).toEqual(["B", "A", "Scene 1"]);
  // Can't delete the last chapter
  await c.del(`/api/nodes/${ch2.id}`);
  expect((await c.del(`/api/nodes/${ch1.id}`)).status).toBe(400);
});

test("nobody can read or change someone else's writing", async () => {
  const a = await user("alice");
  const b = await user("bob");
  const p = (await a.post("/api/projects", { type: "freeform", title: "Secret" })).data.project;
  const page = (await a.get(`/api/projects/${p.id}`)).data.nodes[0];
  await a.put(`/api/nodes/${page.id}`, { body: "my secret diary" });
  expect((await b.get(`/api/projects/${p.id}`)).status).toBe(404);
  expect((await b.get(`/api/nodes/${page.id}`)).status).toBe(404);
  expect((await b.put(`/api/nodes/${page.id}`, { body: "hacked" })).status).toBe(404);
  expect((await b.del(`/api/projects/${p.id}`)).status).toBe(404);
  expect((await b.post(`/api/projects/${p.id}/convert`, { type: "novel" })).status).toBe(404);
  expect((await a.get(`/api/nodes/${page.id}`)).data.node.body).toBe("my secret diary");
  expect((await b.get("/api/projects")).data.projects.length).toBe(0);
});

test("friends see public stats only, never writing", async () => {
  const a = await user("writer_a");
  const b = await user("writer_b");
  const p = (await a.post("/api/projects", { type: "freeform", title: "x" })).data.project;
  const page = (await a.get(`/api/projects/${p.id}`)).data.nodes[0];
  await a.put(`/api/nodes/${page.id}`, { body: words(42) });
  expect((await b.post("/api/friends", { username: "@Writer_A" })).status).toBe(201);
  let f = (await b.get("/api/friends")).data;
  expect(f.friends[0].username).toBe("writer_a");
  expect(f.friends[0].stats).toBeNull();
  expect((await b.get("/api/writers/writer_a")).data.history).toBeNull();
  await a.put("/api/me", { isPublic: true });
  f = (await b.get("/api/friends")).data;
  expect(f.friends[0].stats.todayWords).toBe(42);
  const w = (await b.get("/api/writers/writer_a")).data;
  expect(w.following).toBe(true);
  expect(JSON.stringify(w)).not.toContain("word word");
  expect((await a.get("/api/friends")).data.followers).toBe(1);
  expect((await b.post("/api/friends", { username: "nobody_here" })).status).toBe(404);
  expect((await b.post("/api/friends", { username: "writer_b" })).status).toBe(400);
  await b.del("/api/friends/writer_a");
  expect((await b.get("/api/friends")).data.friends.length).toBe(0);
});

test("cross-site writes are refused", async () => {
  const c = await user("csrf_check");
  const res = await handle(new Request("http://localhost/api/projects", {
    method: "POST", headers: { cookie: c.cookie, "content-type": "application/json", origin: "https://evil.example" },
    body: JSON.stringify({ type: "poem", title: "x" }),
  }), null);
  expect(res.status).toBe(403);
});

test("password change and account deletion", async () => {
  const c = await user("leaver");
  expect((await c.put("/api/me/password", { current: "wrong pass", next: "new password" })).status).toBe(401);
  expect((await c.put("/api/me/password", { current: "correct horse", next: "new password" })).status).toBe(200);
  expect((await new Client().post("/api/login", { username: "leaver", password: "new password" })).status).toBe(200);
  expect((await c.post("/api/me/delete", { password: "nope" })).status).toBe(401);
  expect((await c.post("/api/me/delete", { password: "new password" })).status).toBe(200);
  expect((await new Client().post("/api/login", { username: "leaver", password: "new password" })).status).toBe(401);
});

// ---------------------------------------------------------------------------
// Import
const { mailer } = await import("../src/mail");
const { deps } = await import("../src/server");
const fixture = (n: string) => Bun.file(new URL(`./fixtures/${n}`, import.meta.url)).arrayBuffer();

async function upload(c: Client, name: string, data: ArrayBuffer | string) {
  const form = new FormData();
  form.append("file", new File([data], name));
  const res = await handle(new Request("http://localhost/api/import/parse", { method: "POST", headers: { cookie: c.cookie }, body: form }), null);
  return { status: res.status, data: await res.json() };
}

test("import a Word novel: headings become chapters and scenes, breaks split scenes", async () => {
  const c = await user("importer");
  const r = await upload(c, "The_Lighthouse.docx", await fixture("novel.docx"));
  expect(r.status).toBe(200);
  expect(r.data.title).toBe("The Lighthouse Keeper");
  expect(r.data.suggestedType).toBe("novel");
  const prev = (await c.post("/api/import/preview", { type: "novel", blocks: r.data.blocks })).data;
  expect(prev.kind).toBe("containers");
  expect(prev.containers.map((x: any) => x.title)).toEqual(["Chapter One: The Rock", "Chapter Two"]);
  expect(prev.containers[0].scenes.map((x: any) => x.title)).toEqual(["Arrival", "The Lamp Room", "Scene 3"]);
  const before = (await c.get("/api/stats")).data.todayWords;
  const made = await c.post("/api/import", { type: "novel", title: "The Lighthouse Keeper", blocks: r.data.blocks });
  expect(made.status).toBe(201);
  const ms = (await c.get(`/api/projects/${made.data.project.id}/manuscript`)).data.parts;
  expect(ms[0].body).toContain("forty-one");
  expect(ms[0].body).toContain("&");
  expect(ms[3].body).toContain("<late>");
  expect(ms[3].body).toContain("A line of verse\nand the next line");
  // Imported words don't count toward today's 500 — but new words added afterward do.
  expect((await c.get("/api/stats")).data.todayWords).toBe(before);
  await c.put(`/api/nodes/${ms[0].id}`, { body: ms[0].body + " Five more words right here." });
  expect((await c.get("/api/stats")).data.todayWords).toBe(before + 5);
});

test("import as other types, and plain text / markdown", async () => {
  const c = await user("importer2");
  const r = (await upload(c, "x.docx", await fixture("novel.docx"))).data;
  const play = (await c.post("/api/import/preview", { type: "play", blocks: r.blocks })).data;
  expect(play.containers.length).toBe(2);
  const story = (await c.post("/api/import/preview", { type: "short_story", blocks: r.blocks })).data;
  expect(story.scenes.map((s: any) => s.title)).toEqual(["Chapter One: The Rock", "Arrival", "The Lamp Room", "Scene 4", "Chapter Two"]);
  const page = (await c.post("/api/import/preview", { type: "freeform", blocks: r.blocks })).data;
  expect(page.kind).toBe("page");

  const plain = (await upload(c, "notes.docx", await fixture("plain.docx"))).data;
  expect(plain.suggestedType).toBe("freeform");
  const md = (await upload(c, "draft.md", "# Part One\n\nIt began.\n\n## The Door\n\nShe knocked.\n\n***\n\nNobody came.")).data;
  expect(md.suggestedType).toBe("novel");
  const mdPrev = (await c.post("/api/import/preview", { type: "novel", blocks: md.blocks })).data;
  expect(mdPrev.containers[0].title).toBe("Part One");
  expect(mdPrev.containers[0].scenes.map((s: any) => s.title)).toEqual(["Scene 1", "The Door", "Scene 3"]);
  const txt = (await upload(c, "story.txt", "First bit.\n\n* * *\n\nSecond bit.")).data;
  expect(txt.suggestedType).toBe("short_story");
  expect((await upload(c, "old.doc", "x")).status).toBe(400);
  expect((await upload(c, "fake.docx", "not a zip")).status).toBe(400);
  expect((await upload(c, "empty.txt", "   ")).status).toBe(400);
});

test("import from a Google Docs link only fetches Google's export URL", async () => {
  const c = await user("googler");
  const doc = await fixture("novel.docx");
  const seen: string[] = [];
  const real = deps.fetch;
  deps.fetch = (async (u: any) => {
    seen.push(String(u));
    if (String(u).includes("SHAREDdoc")) return new Response(doc, { status: 200 });
    return new Response("<html>Sign in</html>", { status: 200, headers: { "content-type": "text/html" } });
  }) as any;
  try {
    const ok = await c.post("/api/import/parse", { url: "https://docs.google.com/document/d/SHAREDdoc_aaaaaaaaaaaaaaaa/edit?usp=sharing" });
    expect(ok.status).toBe(200);
    expect(ok.data.words).toBeGreaterThan(20);
    expect(seen[0]).toBe("https://docs.google.com/document/d/SHAREDdoc_aaaaaaaaaaaaaaaa/export?format=docx");
    const priv = await c.post("/api/import/parse", { url: "https://docs.google.com/document/d/PRIVATEdoc_aaaaaaaaaaaaaa/edit" });
    expect(priv.status).toBe(400);
    expect(priv.data.error).toContain("Anyone with the link");
    const evil = await c.post("/api/import/parse", { url: "http://169.254.169.254/latest/meta-data" });
    expect(evil.status).toBe(400);
    expect(seen.length).toBe(2);
  } finally {
    deps.fetch = real;
  }
});

// ---------------------------------------------------------------------------
// Password reset
test("password reset by email", async () => {
  const sent: any[] = [];
  const realSend = mailer.send, realEnabled = mailer.enabled;
  process.env.APP_URL = "https://500words.org";
  mailer.enabled = () => true;
  mailer.send = async (m: any) => { sent.push(m); };
  try {
    const c = new Client();
    expect((await c.post("/api/signup", { username: "forgetful", password: "first password", email: "Forgetful@Example.com" })).status).toBe(201);
    expect((await c.post("/api/signup", { username: "bademail", password: "first password", email: "nope" })).status).toBe(400);
    const me = (await c.get("/api/me")).data;
    expect(me.user.email).toBe("Forgetful@Example.com");
    expect(me.resetEnabled).toBe(true);

    // Unknown accounts get the same answer and no email.
    expect((await new Client().post("/api/password/forgot", { who: "nobody_at_all" })).status).toBe(200);
    expect(sent.length).toBe(0);
    // By email, case-insensitive.
    expect((await new Client().post("/api/password/forgot", { who: "forgetful@example.com" })).status).toBe(200);
    expect(sent.length).toBe(1);
    expect(sent[0].to).toBe("Forgetful@Example.com");
    const link = sent[0].text.match(/https:\/\/500words\.org\/reset\?token=(\S+)/);
    expect(link).toBeTruthy();
    const token = link[1];

    const anon = new Client();
    expect((await anon.get(`/api/password/reset?token=${token}`)).data.username).toBe("forgetful");
    expect((await anon.post("/api/password/reset", { token, password: "short" })).status).toBe(400);
    const done = await anon.post("/api/password/reset", { token, password: "brand new password" });
    expect(done.status).toBe(200);
    expect((await anon.get("/api/projects")).status).toBe(200);   // signed in
    expect((await c.get("/api/projects")).status).toBe(401);      // old sessions signed out
    expect((await anon.post("/api/password/reset", { token, password: "again again" })).status).toBe(410); // single use
    expect((await new Client().post("/api/login", { username: "forgetful", password: "brand new password" })).status).toBe(200);

    // Expired links don't work.
    await new Client().post("/api/password/forgot", { who: "forgetful" });
    const t2 = sent[1].text.match(/token=(\S+)/)[1];
    await sql`update password_resets set expires_at = now() - interval '1 minute'`;
    expect((await anon.post("/api/password/reset", { token: t2, password: "whatever123" })).status).toBe(410);

    // Accounts without an email can't be reset (and nothing is sent).
    await user("no_email_here");
    await new Client().post("/api/password/forgot", { who: "no_email_here" });
    expect(sent.length).toBe(2);
    // Email can be added and removed in settings.
    const x = new Client();
    await x.post("/api/login", { username: "forgetful", password: "brand new password" });
    expect((await x.put("/api/me", { email: "" })).data.user.email).toBeNull();
  } finally {
    mailer.send = realSend; mailer.enabled = realEnabled; delete process.env.APP_URL;
  }
});

test("reset is refused politely when email isn't configured", async () => {
  const realEnabled = mailer.enabled;
  mailer.enabled = () => false;
  try {
    const r = await new Client().post("/api/password/forgot", { who: "anyone" });
    expect(r.status).toBe(503);
    expect((await new Client().get("/api/me")).data.resetEnabled).toBe(false);
  } finally { mailer.enabled = realEnabled; }
});


// ---------------------------------------------------------------------------
// Formatting, Word export, sharing
const fmt = await import("../src/format");
const mammothLib = (await import("mammoth")).default;

test("stored format: bold/italic marks and escapes round-trip", () => {
  const body = "She was _not_ going back. **Never.**\nSnake\\_case and 2\\*3 stay \\\\ literal.\n**bold and _both_**";
  const lines = fmt.parseBody(body);
  expect(lines[0]).toEqual([
    { text: "She was ", b: false, i: false }, { text: "not", b: false, i: true },
    { text: " going back. ", b: false, i: false }, { text: "Never.", b: true, i: false },
  ]);
  expect(fmt.toPlain(body).split("\n")[1]).toBe("Snake_case and 2*3 stay \\ literal.");
  expect(lines[2]).toEqual([{ text: "bold and ", b: true, i: false }, { text: "both", b: true, i: true }]);
  expect(fmt.escapeText("a*b_c\\")).toBe("a\\*b\\_c\\\\");
  expect(countWords(body)).toBe(16);
  expect(fmt.fromMarkdown("It was *very* __bold__ of snake_case")).toBe("It was _very_ **bold** of snake\\_case");
});

test("Word import keeps bold and italics, and literal * and _", async () => {
  const c = await user("fmt_importer");
  const r = (await upload(c, "f.docx", await fixture("formatted.docx"))).data;
  const para = r.blocks.find((b: any) => b.t === "p").text;
  expect(para).toBe("She was _not_ going back. **Never.** Snake\\_case and 2\\*3 stay literal.");
});

test("converting to one page can leave out the scene breaks", async () => {
  const c = await user("nobreaks");
  const p = (await c.post("/api/projects", { type: "short_story", title: "S" })).data.project;
  let { nodes } = (await c.get(`/api/projects/${p.id}`)).data;
  const s1 = nodes.find((n: any) => n.kind === "scene");
  await c.put(`/api/nodes/${s1.id}`, { body: "First." });
  const s2 = (await c.post(`/api/projects/${p.id}/nodes`, { kind: "scene" })).data.node;
  await c.put(`/api/nodes/${s2.id}`, { body: "Second." });
  await c.post(`/api/projects/${p.id}/convert`, { type: "freeform", breaks: false });
  ({ nodes } = (await c.get(`/api/projects/${p.id}`)).data);
  const page = (await c.get(`/api/nodes/${nodes.find((n: any) => n.kind === "page").id}`)).data.node;
  expect(page.body).toBe("First.\n\nSecond.");
});

async function docxText(c: Client, path: string) {
  const res = await handle(new Request("http://localhost" + path, { headers: { cookie: c.cookie } }), null);
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("wordprocessingml");
  const buf = Buffer.from(await res.arrayBuffer());
  return (await mammothLib.convertToHtml({ buffer: buf })).value;
}

test("Word export: chapters, scene titles and breaks as chosen, bold and italics kept", async () => {
  const c = await user("exporter");
  const p = (await c.post("/api/projects", { type: "novel", title: "Lamp & Rock" })).data.project;
  let { nodes } = (await c.get(`/api/projects/${p.id}`)).data;
  const ch = nodes.find((n: any) => n.kind === "chapter");
  const s1 = nodes.find((n: any) => n.kind === "scene");
  await c.put(`/api/nodes/${s1.id}`, { title: "Arrival", body: "She was _not_ going back.\n\n**Never.**" });
  const s2 = (await c.post(`/api/projects/${p.id}/nodes`, { kind: "scene", parentId: ch.id, title: "Night" })).data.node;
  await c.put(`/api/nodes/${s2.id}`, { body: "The lamp failed." });

  let html = await docxText(c, `/api/projects/${p.id}/export.docx?titles=1&breaks=1`);
  expect(html).toContain("Lamp &amp; Rock");
  expect(html).toContain("<h1>Chapter 1</h1>");
  expect(html).toContain("<h2>Arrival</h2>");
  expect(html).toContain("<em>not</em>");
  expect(html).toContain("<strong>Never.</strong>");
  expect(html).toContain("* * *");
  html = await docxText(c, `/api/projects/${p.id}/export.docx?titles=0&breaks=0`);
  expect(html).not.toContain("Arrival");
  expect(html).not.toContain("* * *");
  expect(html).toContain("The lamp failed.");
  // Someone else can't export it.
  const other = await user("not_the_owner");
  const res = await handle(new Request(`http://localhost/api/projects/${p.id}/export.docx`, { headers: { cookie: other.cookie } }), null);
  expect(res.status).toBe(404);
});

test("sharing one story by link", async () => {
  const c = await user("sharer");
  const p = (await c.post("/api/projects", { type: "short_story", title: "Shared Tale" })).data.project;
  let { nodes } = (await c.get(`/api/projects/${p.id}`)).data;
  const scene = nodes.find((n: any) => n.kind === "scene");
  await c.put(`/api/nodes/${scene.id}`, { body: "Once, _quietly_." });
  await c.put(`/api/nodes/${nodes.find((n: any) => n.kind === "overview").id}`, { body: "SECRET PLOT NOTES" });
  await c.put(`/api/nodes/${scene.id}`, { summary: "private scene note" });
  const other = (await c.post("/api/projects", { type: "freeform", title: "Diary" })).data.project;

  expect((await c.get(`/api/projects/${p.id}/share`)).data.token).toBeNull();
  const on = (await c.post(`/api/projects/${p.id}/share`, { enabled: true })).data;
  expect(on.token).toMatch(/^[A-Za-z0-9_-]{40,}$/);
  const anon = new Client();
  const view = await anon.get(`/api/shared/${on.token}`);
  expect(view.status).toBe(200);
  expect(view.data.project).toEqual({ title: "Shared Tale", type: "short_story", author: "sharer" });
  expect(view.data.parts[0].body).toBe("Once, _quietly_.");
  const raw = JSON.stringify(view.data);
  expect(raw).not.toContain("SECRET PLOT");
  expect(raw).not.toContain("private scene note");
  expect(raw).not.toContain("Diary");
  expect(raw).not.toContain(`"id"`);

  const opts = (await c.post(`/api/projects/${p.id}/share`, { titles: false, breaks: false })).data;
  expect(opts.token).toBe(on.token);
  expect((await anon.get(`/api/shared/${on.token}`)).data.titles).toBe(false);

  // A new link retires the old one; turning sharing off retires it too.
  const fresh = (await c.post(`/api/projects/${p.id}/share`, { enabled: true, newLink: true })).data;
  expect(fresh.token).not.toBe(on.token);
  expect((await anon.get(`/api/shared/${on.token}`)).status).toBe(404);
  expect((await anon.get(`/api/shared/${fresh.token}`)).status).toBe(200);
  await c.post(`/api/projects/${p.id}/share`, { enabled: false });
  expect((await anon.get(`/api/shared/${fresh.token}`)).status).toBe(404);

  // Only the owner controls sharing.
  const stranger = await user("share_stranger");
  expect((await stranger.post(`/api/projects/${p.id}/share`, { enabled: true })).status).toBe(404);
  expect((await anon.post(`/api/projects/${p.id}/share`, { enabled: true })).status).toBe(401);
  expect((await anon.get(`/api/shared/not-a-real-token`)).status).toBe(404);
});


test("personal essay: a page plus notes; notes survive converting to a memoir and back", async () => {
  const c = await user("essayist");
  const p = (await c.post("/api/projects", { type: "personal_essay", title: "On Leaving" })).data.project;
  let { nodes } = (await c.get(`/api/projects/${p.id}`)).data;
  const notes = nodes.find((n: any) => n.kind === "overview");
  const page = nodes.find((n: any) => n.kind === "page");
  expect(notes.title).toBe("Notes");
  await c.put(`/api/nodes/${notes.id}`, { body: "The turn: the train station." });
  await c.put(`/api/nodes/${page.id}`, { body: "I left on a Tuesday." });
  expect((await c.post(`/api/projects/${p.id}/nodes`, { kind: "character" })).status).toBe(400);
  // Only the essay itself is in the manuscript, never the notes.
  const ms = (await c.get(`/api/projects/${p.id}/manuscript`)).data.parts;
  expect(ms.map((x: any) => x.body)).toEqual(["I left on a Tuesday."]);

  await c.post(`/api/projects/${p.id}/convert`, { type: "memoir" });
  ({ nodes } = (await c.get(`/api/projects/${p.id}`)).data);
  expect(nodes.find((n: any) => n.id === notes.id).kind).toBe("overview");
  expect(nodes.find((n: any) => n.id === page.id).kind).toBe("scene");
  expect(nodes.some((n: any) => n.kind === "chapter")).toBe(true);

  await c.post(`/api/projects/${p.id}/convert`, { type: "article" });
  ({ nodes } = (await c.get(`/api/projects/${p.id}`)).data);
  expect(nodes.filter((n: any) => n.kind === "overview").length).toBe(1);
  expect((await c.get(`/api/nodes/${notes.id}`)).data.node.body).toBe("The turn: the train station.");

  // A freeform page turned into an essay gets a fresh notes page.
  const f = (await c.post("/api/projects", { type: "freeform", title: "F" })).data.project;
  await c.post(`/api/projects/${f.id}/convert`, { type: "personal_essay" });
  const fn = (await c.get(`/api/projects/${f.id}`)).data.nodes;
  expect(fn.map((n: any) => n.kind).sort()).toEqual(["overview", "page"]);
});

test("importing as a personal essay creates the notes page too", async () => {
  const c = await user("essay_importer");
  const r = (await upload(c, "e.txt", "Para one.\n\nPara two.")).data;
  const made = (await c.post("/api/import", { type: "personal_essay", title: "E", blocks: r.blocks })).data.project;
  const nodes = (await c.get(`/api/projects/${made.id}`)).data.nodes;
  expect(nodes.map((n: any) => n.kind).sort()).toEqual(["overview", "page"]);
});

// ---------------------------------------------------------------------------
// Adjustable goal
test("daily goal can change; past days keep their own goal", async () => {
  const c = await user("goal_setter");
  const me = (await c.get("/api/me")).data.user;
  expect(me.goal).toBe(500);
  expect((await c.put("/api/me", { goal: 50 })).status).toBe(400);
  expect((await c.put("/api/me", { goal: 9000 })).status).toBe(400);
  // Yesterday: 600 words against the old 500 goal → met.
  const p = (await c.post("/api/projects", { type: "freeform", title: "F" })).data.project;
  const page = (await c.get(`/api/projects/${p.id}`)).data.nodes[0];
  const today = dayIn("America/New_York");
  const y = new Date(today + "T12:00:00Z"); y.setUTCDate(y.getUTCDate() - 1);
  await sql`update nodes set body = ${words(600)}, words = 600 where id = ${page.id}`;
  await sql`insert into node_days (user_id, node_id, day, baseline, current, pasted) values (${me.id}, ${page.id}, ${y.toISOString().slice(0, 10)}::date, 0, 600, 0)`;
  const r = await c.put("/api/me", { goal: 750 });
  expect(r.data.user.goal).toBe(750);
  // Today: 700 new words — short of 750.
  await c.put(`/api/nodes/${page.id}`, { body: words(1300) });
  let s = (await c.get("/api/stats")).data;
  expect(s.goal).toBe(750);
  expect(s.todayWords).toBe(700);
  expect(s.streak).toBe(1); // yesterday still counts; today not met yet
  expect(s.history.find((h: any) => h.day === today).goal).toBe(750);
  expect(s.history.find((h: any) => h.day !== today).goal).toBe(500);
  await c.put(`/api/nodes/${page.id}`, { body: words(1400) });
  s = (await c.get("/api/stats")).data;
  expect(s.streak).toBe(2);
  expect(s.daysMet).toBe(2);
});

// ---------------------------------------------------------------------------
// Submissions
const { seedVenues } = await import("../src/server");

test("starter publications are seeded; writers add their own, privately", async () => {
  await seedVenues();
  await seedVenues(); // idempotent
  const a = await user("venue_a");
  const b = await user("venue_b");
  const { venues } = (await a.get("/api/venues")).data;
  expect(venues.length).toBeGreaterThan(70);
  const jll = venues.find((v: any) => v.slug === "jewish-literary-journal");
  expect(jll.themes).toContain("jewish");
  expect(jll.email).toBe("editors@jewishliteraryjournal.com");
  expect(venues.every((v: any) => /^https?:\/\//.test(v.url))).toBe(true);
  expect(new Set(venues.map((v: any) => v.slug)).size).toBe(venues.length);

  expect((await a.post("/api/venues", { name: "", genres: ["fiction"] })).status).toBe(400);
  expect((await a.post("/api/venues", { name: "Tiny Mag", genres: [] })).status).toBe(400);
  const made = await a.post("/api/venues", { name: "Tiny Mag", url: "tinymag.example", genres: ["fiction", "poetry", "bogus"], themes: ["jewish", "nope"], maxWords: 3000, method: "email", email: "ed@tinymag.example", pays: "yes", simultaneous: true });
  expect(made.status).toBe(201);
  expect(made.data.venue).toMatchObject({ name: "Tiny Mag", url: "https://tinymag.example", genres: ["fiction", "poetry"], themes: ["jewish"], custom: true, maxWords: { fiction: 3000 } });
  expect((await b.get("/api/venues")).data.venues.some((v: any) => v.name === "Tiny Mag")).toBe(false);
  expect((await b.put(`/api/venues/${made.data.venue.id}`, { name: "Hijack", genres: ["fiction"] })).status).toBe(404);
  expect((await b.del(`/api/venues/${made.data.venue.id}`)).status).toBe(404);
  expect((await a.del(`/api/venues/${jll.id}`)).status).toBe(404); // built-ins can't be deleted
  expect((await a.put(`/api/venues/${made.data.venue.id}`, { name: "Tiny Magazine", genres: ["fiction"] })).data.venue.name).toBe("Tiny Magazine");
  expect((await a.del(`/api/venues/${made.data.venue.id}`)).status).toBe(200);
});

test("submission details, tags, and the standard-format manuscript", async () => {
  const c = await user("submitter");
  expect((await c.put("/api/me/contact", { email: "nope" })).status).toBe(400);
  const saved = await c.put("/api/me/contact", { legalName: "Eli Feldman", byline: "E. F. Writer", address: "1 Elm St\nTeaneck, NJ 07666", phone: "201-555-0100", email: "eli@example.com", bio: "E. F. Writer lives in New Jersey." });
  expect(saved.data.contact.legalName).toBe("Eli Feldman");
  expect(saved.data.contact.coverLetter).toContain("{venue}");

  const p = (await c.post("/api/projects", { type: "short_story", title: "The Lamp at Night" })).data.project;
  let { nodes } = (await c.get(`/api/projects/${p.id}`)).data;
  const s1 = nodes.find((n: any) => n.kind === "scene");
  await c.put(`/api/nodes/${s1.id}`, { body: "She was _not_ going back.\n\nThe boat was **gone**." });
  const s2 = (await c.post(`/api/projects/${p.id}/nodes`, { kind: "scene" })).data.node;
  await c.put(`/api/nodes/${s2.id}`, { body: "Night came." });
  expect((await c.put(`/api/projects/${p.id}/submit-meta`, { tags: ["jewish", "family", "bogus"] })).data.tags).toEqual(["jewish", "family"]);
  const sub = (await c.get("/api/submit")).data;
  const piece = sub.pieces.find((x: any) => x.id === p.id);
  expect(piece).toMatchObject({ genre: "fiction", words: 11, tags: ["jewish", "family"] });

  let html = await docxText(c, `/api/submit/package.docx?ids=${p.id}`);
  for (const t of ["Eli Feldman", "1 Elm St", "201-555-0100", "eli@example.com", "About 10 words", "The Lamp at Night", "by E. F. Writer", "<em>not</em>", "<strong>gone</strong>", "#", "END"]) expect(html).toContain(t);
  html = await docxText(c, `/api/submit/package.docx?ids=${p.id}&blind=1`);
  expect(html).not.toContain("Eli Feldman");
  expect(html).not.toContain("E. F. Writer");
  expect(html).toContain("The Lamp at Night");

  // Poems go several to a packet; prose goes one at a time.
  const poems = [];
  for (const t of ["Shabbat Candles", "Tashlich"]) {
    const pp = (await c.post("/api/projects", { type: "poem", title: t })).data.project;
    const pg = (await c.get(`/api/projects/${pp.id}`)).data.nodes[0];
    await c.put(`/api/nodes/${pg.id}`, { body: "a line\nanother line" });
    poems.push(pp.id);
  }
  html = await docxText(c, `/api/submit/package.docx?ids=${poems.join(",")}`);
  expect(html).toContain("2 poems");
  expect(html).toContain("Shabbat Candles");
  expect(html).toContain("Tashlich");
  const res = await handle(new Request(`http://localhost/api/submit/package.docx?ids=${p.id},${poems[0]}`, { headers: { cookie: c.cookie } }), null);
  expect(res.status).toBe(400);
  // Someone else can't package your work.
  const other = await user("not_submitter");
  const r2 = await handle(new Request(`http://localhost/api/submit/package.docx?ids=${p.id}`, { headers: { cookie: other.cookie } }), null);
  expect(r2.status).toBe(404);
});

test("AI theme suggestions: off without a key; only fixed themes; only the chosen piece is sent", async () => {
  const c = await user("ai_user");
  const p = (await c.post("/api/projects", { type: "personal_essay", title: "Kaddish for My Father" })).data.project;
  const page = (await c.get(`/api/projects/${p.id}`)).data.nodes.find((n: any) => n.kind === "page");
  await c.put(`/api/nodes/${page.id}`, { body: "Every morning that year I said kaddish at the shul on Queen Anne Road." });
  const secret = (await c.post("/api/projects", { type: "freeform", title: "Private" })).data.project;
  const sp = (await c.get(`/api/projects/${secret.id}`)).data.nodes[0];
  await c.put(`/api/nodes/${sp.id}`, { body: "TOP SECRET DIARY" });

  delete process.env.ANTHROPIC_API_KEY;
  expect((await c.post(`/api/projects/${p.id}/analyze`)).status).toBe(503);
  expect((await c.get("/api/submit")).data.aiEnabled).toBe(false);

  process.env.ANTHROPIC_API_KEY = "test-key";
  const sent: any[] = [];
  const real = deps.fetch;
  deps.fetch = (async (url: any, init: any) => {
    sent.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ content: [{ type: "text", text: 'Here you go: {"themes":[{"key":"jewish","why":"Mourning rituals at a synagogue."},{"key":"grief","why":"A year of mourning a father."},{"key":"vampires","why":"x"},{"key":"jewish","why":"dup"}]}' }] }), { status: 200 });
  }) as any;
  try {
    const r = await c.post(`/api/projects/${p.id}/analyze`);
    expect(r.status).toBe(200);
    expect(r.data.themes.map((t: any) => t.key)).toEqual(["jewish", "grief"]);
    expect(sent.length).toBe(1);
    expect(sent[0].url).toBe("https://api.anthropic.com/v1/messages");
    expect(sent[0].headers["x-api-key"]).toBe("test-key");
    const prompt = JSON.stringify(sent[0].body);
    expect(prompt).toContain("Queen Anne Road");
    expect(prompt).not.toContain("TOP SECRET");
    expect(sent[0].body.system).toContain("Never rewrite");
    // Saved on the piece, and nothing about the writing changed.
    const piece = (await c.get("/api/submit")).data.pieces.find((x: any) => x.id === p.id);
    expect(piece.aiThemes.themes.length).toBe(2);
    expect((await c.get(`/api/nodes/${page.id}`)).data.node.body).toBe("Every morning that year I said kaddish at the shul on Queen Anne Road.");
    // Someone else can't spend your AI reads or read your piece.
    const other = await user("ai_other");
    expect((await other.post(`/api/projects/${p.id}/analyze`)).status).toBe(404);
    // Daily limit.
    const me = (await c.get("/api/me")).data.user;
    await sql`update ai_usage set calls = 999 where user_id = ${me.id}`;
    expect((await c.post(`/api/projects/${p.id}/analyze`)).status).toBe(429);
  } finally {
    deps.fetch = real;
    delete process.env.ANTHROPIC_API_KEY;
  }
});

test("submission tracker", async () => {
  await seedVenues();
  const c = await user("tracker");
  const p = (await c.post("/api/projects", { type: "short_story", title: "Out There" })).data.project;
  const scene = (await c.get(`/api/projects/${p.id}`)).data.nodes.find((n: any) => n.kind === "scene");
  await c.put(`/api/nodes/${scene.id}`, { body: words(40) });
  const { venues } = (await c.get("/api/venues")).data;
  const sun = venues.find((v: any) => v.slug === "the-sun");
  const jlj = venues.find((v: any) => v.slug === "jewish-literary-journal");
  expect((await c.post("/api/submissions", { venueId: sun.id, projectIds: [] })).status).toBe(400);
  const a = (await c.post("/api/submissions", { venueId: sun.id, projectIds: [p.id], sentAt: "2026-12-01" })).data.submission;
  const b = (await c.post("/api/submissions", { venueId: jlj.id, projectIds: [p.id] })).data.submission;
  expect(a).toMatchObject({ venueName: "The Sun", title: "Out There", words: 40, status: "sent", sentAt: "2026-12-01", respondedAt: null });
  expect(b.sentAt).toBe(dayIn("America/New_York"));
  const acc = (await c.put(`/api/submissions/${a.id}`, { status: "accepted" })).data.submission;
  expect(acc.status).toBe("accepted");
  expect(acc.respondedAt).toBe(dayIn("America/New_York"));
  expect((await c.put(`/api/submissions/${a.id}`, { notes: "Yay!" })).data.submission.notes).toBe("Yay!");
  const list = (await c.get("/api/submit")).data.submissions;
  expect(list.length).toBe(2);
  expect(list.every((x: any) => Array.isArray(x.projectIds) && x.projectIds[0] === p.id)).toBe(true);
  // Another writer can't see or touch them, or log your pieces.
  const o = await user("tracker_other");
  expect((await o.get("/api/submit")).data.submissions.length).toBe(0);
  expect((await o.put(`/api/submissions/${a.id}`, { status: "declined" })).status).toBe(404);
  expect((await o.del(`/api/submissions/${a.id}`)).status).toBe(404);
  expect((await o.post("/api/submissions", { venueId: sun.id, projectIds: [p.id] })).status).toBe(404);
  expect((await c.del(`/api/submissions/${b.id}`)).status).toBe(200);
});

test("submission fees: known fees fill in, can be changed, custom venues keep a usual fee", async () => {
  await seedVenues();
  const c = await user("fee_tracker");
  const p = (await c.post("/api/projects", { type: "personal_essay", title: "Small Things" })).data.project;
  const page = (await c.get(`/api/projects/${p.id}`)).data.nodes.find((n: any) => n.kind === "page");
  await c.put(`/api/nodes/${page.id}`, { body: words(300) });
  const { venues } = (await c.get("/api/venues")).data;
  const brevity = venues.find((v: any) => v.slug === "brevity");
  const sun = venues.find((v: any) => v.slug === "the-sun");
  const kveller = venues.find((v: any) => v.slug === "kveller");
  expect(brevity).toMatchObject({ fee: "fee", feeAmount: 3 });
  expect(sun).toMatchObject({ fee: "some", feeAmount: 2.5 });
  // Always-charges venue with a known amount → filled in.
  const a = (await c.post("/api/submissions", { venueId: brevity.id, projectIds: [p.id] })).data.submission;
  expect(a.fee).toBe(3);
  // Sometimes-charges venue → left for the writer unless given.
  const b = (await c.post("/api/submissions", { venueId: sun.id, projectIds: [p.id] })).data.submission;
  expect(b.fee).toBe(null);
  const b2 = (await c.post("/api/submissions", { venueId: sun.id, projectIds: [p.id], fee: "$2.50" })).data.submission;
  expect(b2.fee).toBe(2.5);
  // Explicit zero, and unknown-fee venue stays null.
  expect((await c.post("/api/submissions", { venueId: brevity.id, projectIds: [p.id], fee: 0 })).data.submission.fee).toBe(0);
  expect((await c.post("/api/submissions", { venueId: kveller.id, projectIds: [p.id] })).data.submission.fee).toBe(kveller.fee === "free" ? 0 : null);
  // Edit and clear.
  expect((await c.put(`/api/submissions/${a.id}`, { fee: 4.25 })).data.submission.fee).toBe(4.25);
  expect((await c.put(`/api/submissions/${a.id}`, { status: "declined" })).data.submission.fee).toBe(4.25);
  expect((await c.put(`/api/submissions/${a.id}`, { fee: null })).data.submission.fee).toBe(null);
  expect((await c.put(`/api/submissions/${a.id}`, { fee: "lots" })).status).toBe(400);
  expect((await c.put(`/api/submissions/${a.id}`, { fee: -1 })).status).toBe(400);
  // Custom publication with a usual fee.
  const mine = (await c.post("/api/venues", { name: "Pricey Quarterly", genres: ["nonfiction"], fee: "fee", feeAmount: "7.5", feeNote: "Free for subscribers" })).data.venue;
  expect(mine).toMatchObject({ fee: "fee", feeAmount: 7.5, feeNote: "Free for subscribers" });
  expect((await c.post("/api/submissions", { venueId: mine.id, projectIds: [p.id] })).data.submission.fee).toBe(7.5);
  expect((await c.post("/api/venues", { name: "Bad Fee", genres: ["nonfiction"], feeAmount: "abc" })).status).toBe(400);
});

test("per-piece bio and cover letter override the Settings defaults", async () => {
  const c = await user("piece_letters");
  await c.put("/api/me/contact", { legalName: "Eli F", email: "eli@example.com", bio: "Default bio." });
  const a = (await c.post("/api/projects", { type: "short_story", title: "A" })).data.project;
  const b = (await c.post("/api/projects", { type: "poem", title: "B" })).data.project;
  let pieces = (await c.get("/api/submit")).data.pieces;
  expect(pieces.find((x: any) => x.id === a.id)).toMatchObject({ bio: null, coverLetter: null });
  const r = await c.put(`/api/projects/${a.id}/submit-meta`, { bio: "  Bio for the Jewish story.  ", coverLetter: "Dear {venue}: {title}. {bio}" });
  expect(r.data).toMatchObject({ bio: "Bio for the Jewish story.", coverLetter: "Dear {venue}: {title}. {bio}" });
  // Tags edits leave the overrides alone; other pieces are untouched.
  await c.put(`/api/projects/${a.id}/submit-meta`, { tags: ["jewish"] });
  pieces = (await c.get("/api/submit")).data.pieces;
  expect(pieces.find((x: any) => x.id === a.id)).toMatchObject({ bio: "Bio for the Jewish story.", coverLetter: "Dear {venue}: {title}. {bio}", tags: ["jewish"] });
  expect(pieces.find((x: any) => x.id === b.id)).toMatchObject({ bio: null, coverLetter: null });
  // Back to default: null or blank.
  expect((await c.put(`/api/projects/${a.id}/submit-meta`, { bio: null })).data.bio).toBe(null);
  expect((await c.put(`/api/projects/${a.id}/submit-meta`, { coverLetter: "   " })).data.coverLetter).toBe(null);
  expect((await c.get("/api/submit")).data.contact.bio).toBe("Default bio.");
  // Someone else can't set them.
  const o = await user("piece_letters_other");
  expect((await o.put(`/api/projects/${a.id}/submit-meta`, { bio: "x" })).status).toBe(404);
});
