import { afterEach, describe, expect, it, vi } from "vitest";
import { ensureAuthor, signInWithGithub } from "../src/auth/github";
import { sessionCookie } from "../src/web/session";
import { ACTIVE, upsertUpdate } from "../src/db";
import { purge } from "../src/jobs/daily";
import { ADMIN, E, author, call, mcp } from "./helpers";
import worker from "../src/index";
import { createExecutionContext } from "cloudflare:test";

async function get(path: string, headers: Record<string, string> = {}, method = "GET") {
  return worker.fetch(new Request(`https://sl.test${path}`, { method, headers, redirect: "manual" }), E, createExecutionContext());
}
const cookieFor = async (login: string) => (await sessionCookie(E, login, Date.now())).split(";")[0]!;

afterEach(() => vi.restoreAllMocks());

describe("web pages", () => {
  it("/feed shows a sign-in page without a valid session, including a forged one", async () => {
    const r = await get("/feed");
    expect(r.status).toBe(401);
    const body = await r.text();
    expect(body).toContain('href="/login?next=%2Ffeed"');
    expect(body).toContain("Sign in with GitHub");
    await author("erin");
    const forged = (await cookieFor("erin")).replace(/\.[^.]+$/, ".AAAA");
    expect((await get("/feed", { cookie: forged })).status).toBe(401);
  });

  it("every page follows the viewer's light or dark setting", async () => {
    const body = await (await get("/feed")).text();
    expect(body).toContain("@media (prefers-color-scheme:dark)");
    expect(body).toContain("color-scheme:light dark");
  });

  it("someone not on the list gets a page naming the admins", async () => {
    await call("POST", "/v1/admin/authors", { headers: ADMIN, body: { id: "erin", display_name: "Erin", role: "admin" } });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes("access_token")) return Response.json({ access_token: "gho_test" });
      return Response.json({ login: "Stranger", name: "S" });
    });
    const r = await get("/callback/web?state=s1.feed&code=c", { cookie: "__Host-sl-state=s1.feed" });
    expect(r.status).toBe(403);
    const body = await r.text();
    expect(body).toContain("not on the list yet");
    expect(body).toContain("<strong>Erin</strong>");
    expect(body).toContain("stranger");
  });

  it("/feed renders escaped names and hook health", async () => {
    await call("POST", "/v1/admin/authors", { headers: ADMIN, body: { id: "erin", display_name: "<script>x</script>" } });
    const r = await get("/feed", { cookie: await cookieFor("erin") });
    const body = await r.text();
    expect(r.status).toBe(200);
    expect(body).toContain("&#60;script&#62;");
    expect(body).not.toContain("<script>x");
    expect(r.headers.get("content-security-policy")).toContain("default-src 'none'");
  });

  it("revoking an author ends their web session", async () => {
    await author("erin");
    const cookie = await cookieFor("erin");
    await call("POST", "/v1/admin/authors/erin/revoke", { headers: ADMIN });
    expect((await get("/feed", { cookie })).status).toBe(401);
  });

  it("/feed.json needs a browser session", async () => {
    await author("erin");
    const cookie = await cookieFor("erin");
    expect(await (await get("/feed.json?author=me", { cookie })).json()).toEqual({ rows: [] });
    expect((await call("GET", "/feed.json")).status).toBe(401);
    expect((await get("/feed.json?since_hours=abc", { cookie })).status).toBe(400);
  });

  it("/login binds a state cookie and sends the user to GitHub with the web callback", async () => {
    const r = await get("/login?next=/feed");
    const loc = new URL(r.headers.get("location")!);
    expect(loc.origin + loc.pathname).toBe("https://github.com/login/oauth/authorize");
    expect(loc.searchParams.get("redirect_uri")).toBe("https://sl.test/callback/web");
    expect(loc.searchParams.get("scope")).toBe("");
    expect(r.headers.get("set-cookie")).toContain(`__Host-sl-state=${loc.searchParams.get("state")}`);
    const expired = await get("/callback/web?state=other&code=x", { cookie: `__Host-sl-state=${loc.searchParams.get("state")}` });
    expect(expired.status).toBe(400);
    expect(await expired.text()).toContain("That sign-in expired");
  });
});

function stubGithub(name = "Erin <b>Smith</b>\u202e") {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes("/login/oauth/access_token")) return Response.json({ access_token: "gho_test" });
    if (url.endsWith("/user")) return Response.json({ login: "Erin", name });
    throw new Error(`unexpected fetch ${url}`);
  });
}

describe("GitHub sign-in", () => {
  it("returns the identity with a flattened display name and never asks GitHub about orgs", async () => {
    const spy = stubGithub();
    expect(await signInWithGithub(E, "code", "/callback")).toEqual({ login: "erin", name: "Erin ‹b›Smith‹/b›" });
    expect(spy.mock.calls.some(([u]) => String(u).includes("memberships"))).toBe(false);
  });

  it("access is invite-only: on the roster gets in, everyone else and removed people don't", async () => {
    await expect(ensureAuthor(E, { login: "stranger", name: "S" }, Date.now())).rejects.toMatchObject({ status: 403, code: "not_on_roster" });
    expect(await E.LEDGER_DB.prepare("SELECT COUNT(*) AS n FROM authors WHERE id='stranger'").first("n")).toBe(0);
    await author("erin");
    await expect(ensureAuthor(E, { login: "erin", name: "Erin" }, Date.now())).resolves.toBeUndefined();
    await call("POST", "/v1/admin/authors/erin/revoke", { headers: ADMIN });
    await expect(ensureAuthor(E, { login: "erin", name: "Erin" }, Date.now())).rejects.toMatchObject({ code: "author_revoked" });
  });
});

describe("the record", () => {
  const DAY = 86_400_000;
  const put = async (by: string, kind: "progress" | "push" | "pr" | "heartbeat" | "decision", summary: string, daysAgo: number, over: { paths?: string[]; repo?: string } = {}) =>
    upsertUpdate(E, { author_id: by, kind, source: "mcp", repo: over.repo ?? "github.com/acme/app", branch: "b", summary, paths: over.paths ?? [], client_id: crypto.randomUUID(), at: Date.now() - daysAgo * DAY }, Date.now());

  it("still says what someone works on after a week, and keeps posts a year", async () => {
    await author("erin", "Erin");
    await put("erin", "progress", "app: long search rewrite", 7.5);
    await put("erin", "progress", "app: last spring", 200);
    await put("erin", "progress", "app: too long ago", 400);
    await put("erin", "push", "pushed 1 commit to old", 31);
    await put("erin", "decision", "app: kept for good", 500);
    await purge(E, Date.now());
    const cookie = await cookieFor("erin");
    const feed = await (await get("/feed", { cookie })).text();
    expect(feed).toContain("app: long search rewrite");
    expect(feed).toContain("7d ago");
    expect(feed).toContain("Nothing shared in the last 7 days.");
    const record = await (await get("/record", { cookie })).text();
    expect(record).toContain("app: last spring");
    expect(record).toContain("app: kept for good");
    expect(record).not.toContain("app: too long ago");
    expect(record).not.toContain("pushed 1 commit to old");
  });

  it("shows one person, leaves out presence and repos off the list, and pages without losing any", async () => {
    await author("erin", "Erin");
    await author("sam", "Sam");
    const now = Date.now();
    // The same moment for all, so that paging cannot lean on the time alone.
    for (let i = 0; i < 60; i++) await upsertUpdate(E, { author_id: "erin", kind: "progress", source: "mcp", repo: null, summary: `post number ${i}.`, client_id: `p${i}`, at: now - DAY }, now);
    await put("sam", "progress", "app: by Sam", 2);
    await put("erin", "heartbeat", "only here now", 0);
    await put("erin", "progress", "elsewhere: hidden", 0, { repo: "github.com/other/thing" });
    const cookie = await cookieFor("erin");
    const first = await (await get("/record?who=erin", { cookie })).text();
    expect(first).not.toContain("by Sam");
    expect(first).not.toContain("only here now");
    expect(first).not.toContain("elsewhere: hidden");
    const older = /href="(\/record\?[^"]*from=[^"]*)"/.exec(first)![1]!.replaceAll("&amp;", "&").replaceAll("&#38;", "&");
    const second = await (await get(older, { cookie })).text();
    const seen = [...`${first}${second}`.matchAll(/post number (\d+)\./g)].map((m) => m[1]);
    expect(seen.length).toBe(60);
    expect(new Set(seen).size).toBe(60);
    expect(second).not.toContain(">Older<");
    expect(await (await get("/record?who=sam", { cookie })).text()).toContain("app: by Sam");
  });

  it("keeps every post of a session, adds nothing for a retry, and warns only about the latest", async () => {
    await author("erin", "Erin");
    await author("sam", "Sam");
    const sam = await mcp("sam");
    const repo_url = "git@github.com:acme/app.git";
    const say = (summary: string, path: string, details?: string) => sam("post_update", { kind: "progress", summary, repo_url, branch: "b", paths: [path], client_id: "session-1", ...(details ? { details } : {}) });
    await say("app: first step", "src/a.ts");
    const second = (await say("app: second step", "src/b.ts")).data.posted;
    expect((await say("app: second step", "src/b.ts")).data.posted).toBe(second);
    await say("app: second step", "src/b.ts", "Now with a reason.");
    const erin = await mcp("erin");
    const feed = (await erin("read_feed", { repo_url })).data;
    expect(feed.rows).toHaveLength(3);
    expect(feed.rows.filter((r: { summary: string }) => r.summary === "app: first step")).toHaveLength(1);
    expect(Object.keys(feed.map)).toEqual(["src/b.ts"]);
    expect(feed.map["src/b.ts"]).toHaveLength(1);
    const record = await (await get("/record?who=sam", { cookie: await cookieFor("erin") })).text();
    expect(record).toContain("app: first step");
    expect((await sam("delete_my_update", { id: second })).isError).toBe(false);
    expect((await erin("read_feed", { repo_url })).data.rows).toHaveLength(2);
  });

  it("looks further back without being told how far, and calls a blocker open only until the session moves on", async () => {
    await author("erin", "Erin");
    await author("sam", "Sam");
    await put("sam", "progress", "app: ten days ago", 10);
    const erin = await mcp("erin");
    expect((await erin("read_feed", { before_hours: 200 })).data.rows).toHaveLength(1);
    expect((await erin("read_feed", { before_hours: 200, since_hours: 100 })).text).toMatch(/before_hours must be less/);
    const sam = await mcp("sam");
    await sam("post_update", { kind: "blocker", summary: "app: no credentials", client_id: "s" });
    expect((await erin("read_feed", { kind: "blocker" })).data.rows).toHaveLength(1);
    await sam("post_update", { kind: "progress", summary: "app: got them", client_id: "s" });
    expect((await erin("read_feed", { kind: "blocker" })).data.rows).toEqual([]);
    expect((await erin("read_feed", {})).data.rows).toHaveLength(2);
    const { posted } = (await sam("post_update", { kind: "blocker", summary: "app: no staging" })).data;
    await sam("post_update", { kind: "progress", summary: "app: staging is back", client_id: "another", supersedes: posted });
    expect((await erin("read_feed", { kind: "blocker" })).data.rows).toEqual([]);
    const record = await (await get("/record", { cookie: await cookieFor("erin") })).text();
    expect(record).toContain("app: no staging");
    expect(record.match(/followed by a later post/g)).toHaveLength(2);
  });

  it("keeps old posts and a session's earlier ones out of a pull request's description, and leaves room for decisions", async () => {
    await author("sam", "Sam");
    await author("erin", "Erin");
    const repo_url = "git@github.com:acme/app.git";
    await put("sam", "progress", "app: ten months old", 300, { paths: ["src/old.ts"] });
    await put("erin", "decision", "app: about the old file", 300, { paths: ["src/old.ts"] });
    await put("erin", "decision", "app: about the new file", 200, { paths: ["src/new.ts"] });
    const sam = await mcp("sam");
    for (let i = 0; i < 12; i++) await sam("post_update", { kind: "progress", summary: `app: step ${i} ${"x".repeat(150)}`, repo_url, branch: "b", paths: ["src/new.ts"], client_id: i < 3 ? "one" : `c${i}` });
    const { context } = (await sam("pr_context", { repo_url, branch: "b" })).data;
    expect(context).toContain("about the new file");
    expect(context).not.toContain("old");
    expect(context.match(/Update:/g)).toHaveLength(5);
  });

  it("counts a push as current for a day only, and hides someone who was removed", async () => {
    await author("erin", "Erin");
    await author("sam", "Sam");
    await put("sam", "push", "pushed 1 commit to b", 1.5, { paths: ["src/a.ts"] });
    const erin = await mcp("erin");
    const repo_url = "git@github.com:acme/app.git";
    expect((await erin("set_presence", { repo_url, branch: "x", paths: ["src/a.ts"] })).data.overlaps).toBe(0);
    expect((await erin("who_is_touching", { repo_url, path: "src" })).data.owners).toHaveLength(1);
    await call("POST", "/v1/admin/authors/sam/revoke", { headers: ADMIN });
    const record = await (await get("/record", { cookie: await cookieFor("erin") })).text();
    expect(record).not.toContain("Sam");
    expect(record).not.toContain("pushed 1 commit");
  });

  it("reads lists and warnings through an index in time order, not the whole table", async () => {
    const plan = async (sql: string, ...args: unknown[]) => (await E.LEDGER_DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...args).all<{ detail: string }>()).results.map((r) => r.detail).join("; ");
    const from = "SELECT u.*, a.display_name FROM updates u JOIN authors a ON a.id = u.author_id WHERE";
    const all = await plan(`${from} ${ACTIVE} AND u.kind != 'heartbeat' AND (u.updated_at, u.id) < (?, ?) ORDER BY u.updated_at DESC, u.id DESC LIMIT 51`, 1, 1, "x");
    expect(all).toContain("updates_recent");
    const one = await plan(`${from} ${ACTIVE} AND u.author_id = ? ORDER BY u.updated_at DESC, u.id DESC LIMIT 51`, 1, "erin");
    expect(one).toContain("updates_by_author");
    const repo = await plan(`${from} u.repo = ? AND u.updated_at > ? AND ${ACTIVE} ORDER BY u.updated_at DESC LIMIT 300`, "r", 1, 1);
    expect(repo).toContain("updates_repo");
    for (const p of [all, one, repo]) expect(p).not.toContain("TEMP B-TREE");
  });

  it("needs a sign-in, and refuses a place or a name it cannot read", async () => {
    const out = await get("/record");
    expect(out.status).toBe(401);
    expect(await out.text()).toContain("next=%2Frecord");
    await author("erin");
    const cookie = await cookieFor("erin");
    expect((await get("/record?from=nope", { cookie })).status).toBe(400);
    expect((await get("/record?who=a%20b", { cookie })).status).toBe(400);
  });

  it("old work is in the record but no longer warns anyone", async () => {
    await author("erin", "Erin");
    await author("sam", "Sam");
    await put("sam", "progress", "app: a while ago", 7, { paths: ["src/a.ts"] });
    await put("sam", "progress", "app: long gone", 20, { paths: ["src/b.ts"] });
    const use = await mcp("erin");
    const repo_url = "git@github.com:acme/app.git";
    const feed = (await use("read_feed", { repo_url, since_hours: 24 * 30 })).data;
    expect(feed.rows.map((r: { summary: string }) => r.summary)).toEqual(["app: a while ago", "app: long gone"]);
    expect(feed.map).toEqual({});
    expect((await use("read_feed", { repo_url, since_hours: 24 * 30, before_hours: 24 * 10 })).data.rows).toHaveLength(1);
    expect((await use("who_is_touching", { repo_url, path: "src" })).data.owners.map((o: { path: string }) => o.path)).toEqual(["src/a.ts"]);
    expect((await use("set_presence", { repo_url, branch: "x", paths: ["src/a.ts"] })).data.overlaps).toBe(0);
  });
});
