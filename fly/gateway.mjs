import http from "node:http";

const EXACT = new Set([
  "/", "/feed", "/feed.json", "/me", "/record", "/admin", "/login",
  "/authorize", "/callback", "/callback/web", "/oauth/token", "/oauth/register", "/mcp",
]);
const PREFIXES = ["/v1/", "/notes/", "/questions/", "/.well-known/"];

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const WINDOW_MS = 60_000;
const REQUESTS_PER_WINDOW = 300;
const SIGN_IN_REQUESTS_PER_WINDOW = 30;
const SIGN_IN_PATHS = new Set(["/login", "/authorize", "/callback", "/callback/web", "/oauth/token", "/oauth/register"]);

export function createRateLimiter(now = Date.now) {
  let windowStart = now();
  let counts = new Map();
  return (client, path) => {
    if (now() - windowStart >= WINDOW_MS) {
      windowStart = now();
      counts = new Map();
    }
    const signIn = SIGN_IN_PATHS.has(path);
    const key = `${signIn ? "sign-in" : "other"} ${client}`;
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    return count <= (signIn ? SIGN_IN_REQUESTS_PER_WINDOW : REQUESTS_PER_WINDOW);
  };
}

function refuse(res, status, code) {
  if (res.headersSent) return res.destroy();
  res.writeHead(status, { "content-type": "application/json", connection: "close" });
  res.end(JSON.stringify({ error: { code, message: code.replaceAll("_", " ") } }));
}

export function isPublicPath(path) {
  return EXACT.has(path) || PREFIXES.some((p) => path.startsWith(p));
}

export function forwardHeaders(headers) {
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !/^(x-)?(mf|cf)-/.test(name)));
}

export function createGateway(target) {
  const allow = createRateLimiter();
  return http.createServer((req, res) => {
    let url;
    try {
      url = new URL(req.url, target);
    } catch {
      return refuse(res, 400, "bad_request");
    }
    if (url.origin !== target.origin || !isPublicPath(url.pathname)) {
      return refuse(res, 404, "not_found");
    }
    if (url.pathname !== "/v1/health" && !allow(req.headers["fly-client-ip"] ?? req.socket.remoteAddress, url.pathname)) {
      return refuse(res, 429, "too_many_requests");
    }
    if (Number(req.headers["content-length"] ?? 0) > MAX_BODY_BYTES) return refuse(res, 413, "too_large");
    const upstream = http.request(url, { method: req.method, headers: forwardHeaders(req.headers) }, (r) => {
      res.writeHead(r.statusCode, r.headers);
      r.pipe(res);
      r.on("error", () => res.destroy());
    });
    upstream.on("error", (e) => {
      if (res.writableEnded) return;
      console.error(JSON.stringify({ msg: "upstream request failed", error: e.message }));
      refuse(res, 502, "bad_gateway");
    });
    res.on("close", () => upstream.destroy());
    let received = 0;
    req.on("data", (chunk) => {
      received += chunk.length;
      if (received <= MAX_BODY_BYTES || res.writableEnded) return;
      req.unpipe(upstream);
      refuse(res, 413, "too_large");
      upstream.destroy();
    });
    req.pipe(upstream);
  });
}
