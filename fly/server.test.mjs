import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createGateway, createRateLimiter, forwardHeaders, isPublicPath } from "./gateway.mjs";
import { msUntilDaily, startRuntime } from "./runtime.mjs";

const PUBLIC_URL = "https://session-link.test";
const settings = {
  PUBLIC_URL, ALLOWED_REPOS: "github.com/acme/*", WEBHOOK_SECRET: "w".repeat(40), ADMIN_TOKEN: "a".repeat(40),
  COOKIE_KEY: "c".repeat(40), GITHUB_CLIENT_ID: "gh-client", GITHUB_CLIENT_SECRET: "gh-secret",
};
const auth = { authorization: `Bearer ${settings.ADMIN_TOKEN}`, "content-type": "application/json" };
let dataDir, runtime, gateway, base;

async function start() {
  runtime = await startRuntime({ dataDir, distDir: new URL("./dist", import.meta.url).pathname, settings });
  gateway = createGateway(runtime.url);
  await new Promise((r) => gateway.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${gateway.address().port}`;
}
async function stop() {
  gateway.close();
  gateway.closeAllConnections();
  await runtime.mf.dispose();
}
function rawGet(path, headers = {}) {
  return new Promise((resolve, reject) => {
    const { port } = new URL(base);
    http.get({ host: "127.0.0.1", port, path, headers }, (r) => { r.resume(); resolve(r.statusCode); }).on("error", reject);
  });
}

before(async () => { dataDir = await mkdtemp(join(tmpdir(), "session-link-")); await start(); });
after(async () => { await stop(); await rm(dataDir, { recursive: true, force: true }); });

test("health reads the database", async () => {
  const r = await fetch(`${base}/v1/health`);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true });
});

test("sign-in metadata uses the public address", async () => {
  const r = await fetch(`${base}/mcp`, { method: "POST" });
  assert.equal(r.status, 401);
  assert.match(r.headers.get("www-authenticate"), /https:\/\/session-link\.test\/\.well-known/);
  const meta = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
  assert.equal(meta.issuer, PUBLIC_URL);
  assert.equal(meta.token_endpoint, `${PUBLIC_URL}/oauth/token`);
});

test("every page the Worker serves is reachable", async () => {
  const src = new URL("../worker/src/", import.meta.url);
  const files = (await readdir(src, { recursive: true })).filter((f) => f.endsWith(".ts"));
  const code = (await Promise.all(files.map((f) => readFile(new URL(f, src), "utf8")))).join("\n");
  const exact = [...code.matchAll(/path === "([^"]+)"/g)].map((m) => m[1]);
  const patterns = [...code.matchAll(/\/\^((?:\\\/[a-z0-9]+)+\\\/)[^\n]*\.exec\(path\)/g)].map((m) => m[1].replaceAll("\\/", "/"));
  assert.ok(exact.includes("/record") && patterns.includes("/questions/"));
  assert.deepEqual([...exact, ...patterns].filter((p) => !isPublicPath(p)), []);
});

test("production secrets are encrypted", async () => {
  const lines = (await readFile(new URL("../.env.prod", import.meta.url), "utf8")).split("\n").filter((l) => /^[A-Z]/.test(l) && !/^(DOTENV_PUBLIC_KEY_PROD|GITHUB_CLIENT_ID)=/.test(l));
  assert.ok(lines.length > 0);
  for (const line of lines) assert.match(line, /^[A-Z_]+="?encrypted:/, line.split("=")[0]);
});

test("runtime debug routes are unreachable", async () => {
  for (const path of ["/cdn-cgi/local/explorer", "/cdn-cgi/local/scheduled", "/v1/../cdn-cgi/local/explorer", "/v1/%2e%2e/cdn-cgi/local/r2/s3", "//cdn-cgi/local/explorer", "http://localhost/cdn-cgi/local/explorer"]) {
    assert.equal(await rawGet(path), 404, path);
  }
});

test("runtime control headers are dropped", async () => {
  assert.deepEqual(forwardHeaders({ "mf-op": "GET", "mf-original-url": "http://x", "x-mf-a": "1", "cf-connecting-ip": "1.1.1.1", accept: "*/*" }), { accept: "*/*" });
  assert.equal(await rawGet("/v1/health", { "MF-Original-URL": "http://localhost/cdn-cgi/local/explorer" }), 200);
});

test("a shared question link leads to sign-in", async () => {
  const path = "/questions/00000000-0000-4000-8000-000000000000";
  const page = await fetch(`${base}${path}`, { redirect: "manual" });
  const note = await fetch(`${base}${path.replace("questions", "notes")}`, { redirect: "manual" });
  assert.equal(page.status, note.status);
  assert.notEqual(page.status, 404);
  assert.match(await page.text(), /questions(\/|%2F)00000000/);
});

test("admin routes need the token", async () => {
  assert.equal((await fetch(`${base}/v1/admin/roster`)).status, 401);
});

test("people survive a restart and the daily job runs", async () => {
  const add = await fetch(`${base}/v1/admin/authors`, { method: "POST", headers: auth, body: JSON.stringify({ id: "alice", display_name: "Alice", role: "admin" }) });
  assert.ok(add.ok, await add.text());
  await stop();
  await start();
  const roster = await (await fetch(`${base}/v1/admin/roster`, { headers: auth })).text();
  assert.match(roster, /alice/);
  assert.equal((await runtime.runScheduled()).outcome, "ok");
  const { objects } = await (await runtime.mf.getR2Bucket("EXPORTS")).list();
  assert.equal(objects.length, 1);
});

test("missing settings stop startup", async () => {
  await assert.rejects(startRuntime({ dataDir, distDir: new URL("./dist", import.meta.url).pathname, settings: { PUBLIC_URL } }), /missing settings: ALLOWED_REPOS/);
});

test("daily job time", () => {
  assert.equal(msUntilDaily(Date.UTC(2026, 0, 1, 7, 16)), 60_000);
  assert.equal(msUntilDaily(Date.UTC(2026, 0, 1, 7, 17)), 86_400_000);
});

test("a body over the limit with no declared length is refused", async () => {
  const { port } = new URL(base);
  let sent = 0;
  const outcome = await new Promise((resolve) => {
    const r = http.request({ host: "127.0.0.1", port, path: "/oauth/register", method: "POST" }, (x) => { x.resume(); resolve(x.statusCode); });
    r.on("error", (e) => resolve(e.code));
    const chunk = Buffer.alloc(1 << 20, 97);
    const send = () => { if (sent++ < 20 && !r.destroyed) r.write(chunk, () => setImmediate(send)); };
    send();
  });
  assert.ok([413, "EPIPE", "ECONNRESET"].includes(outcome), String(outcome));
  assert.equal((await fetch(`${base}/v1/health`)).status, 200);
});

test("requests are limited per client and per minute", () => {
  let now = 0;
  const allow = createRateLimiter(() => now);
  for (let i = 0; i < 30; i++) assert.ok(allow("a", "/login"));
  assert.equal(allow("a", "/login"), false);
  assert.ok(allow("b", "/login"));
  assert.ok(allow("a", "/mcp"));
  now = 60_000;
  assert.ok(allow("a", "/login"));
});
