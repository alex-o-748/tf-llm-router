import { createHash, timingSafeEqual } from "node:crypto";
import http from "node:http";
import { corsHeaders, sendJson, sendJsonError } from "./http.js";
import { fromPredictResponse, toPredictRequest } from "./kserve.js";
import { proxyChatCompletion } from "./upstream.js";

// Fixed one-minute windows per key. Applies to anonymous callers only — see
// the notes in config.js.
const WINDOW_MS = 60_000;
const ALLOWED = { ok: true };

function makeRateLimiter(limit) {
  if (!limit || limit <= 0) return () => ALLOWED;
  const buckets = new Map();

  return (key) => {
    const now = Date.now();
    let bucket = buckets.get(key);
    if (!bucket || now - bucket.start > WINDOW_MS) {
      bucket = { count: 0, start: now };
      buckets.set(key, bucket);
    }

    // Cheap sweep so the map can't grow without bound in a long-lived process.
    if (buckets.size > 10_000) {
      for (const [k, v] of buckets) {
        if (now - v.start > WINDOW_MS) buckets.delete(k);
      }
    }

    // A rejected request doesn't count, so a caller hammering a closed
    // window can't keep it closed.
    if (bucket.count >= limit) {
      const retryAfter = Math.max(1, Math.ceil((bucket.start + WINDOW_MS - now) / 1000));
      return { ok: false, retryAfter };
    }
    bucket.count += 1;
    return ALLOWED;
  };
}

// Each proxy in front of the service appends the address it received the
// request from to X-Forwarded-For, so only the last `hops` entries are
// trustworthy; anything to their left is whatever the caller sent. Taking the
// leftmost entry, as this did before, let a caller pick their own bucket.
export function clientIp(req, hops) {
  const forwarded = req.headers["x-forwarded-for"];
  if (hops > 0 && typeof forwarded === "string" && forwarded.trim() !== "") {
    const entries = forwarded.split(",").map((s) => s.trim());
    return entries[Math.max(0, entries.length - hops)] || "unknown";
  }
  return req.socket.remoteAddress || "unknown";
}

const digest = (value) => createHash("sha256").update(value).digest();

// Returns "trusted" for a valid key, "anonymous" for no key, and "invalid"
// for a wrong one. With no keys configured, Authorization is ignored, so a
// caller can start sending its key before the envvar is set.
function makeAuthenticator(keys) {
  const keyDigests = keys.map(digest);
  return (req) => {
    if (keyDigests.length === 0) return "anonymous";
    const header = req.headers.authorization;
    if (typeof header !== "string" || header === "") return "anonymous";
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    if (!match) return "invalid";
    // Comparing fixed-length digests in constant time hides both the key's
    // contents and its length from timing.
    const presented = digest(match[1]);
    let valid = false;
    for (const d of keyDigests) {
      if (timingSafeEqual(d, presented)) valid = true;
    }
    return valid ? "trusted" : "invalid";
  };
}

function liftwingHeaders(settings) {
  const headers = {
    "Content-Type": "application/json",
    // Wikimedia's gateway enforces a User-Agent policy; send both the
    // standard header and the Api-User-Agent variant it documents.
    "User-Agent": settings.userAgent,
    "Api-User-Agent": settings.userAgent,
  };
  // Approved-bot JWT. The gateway parses any Authorization header as a JWT
  // and 401s a malformed one, so only attach a token that has the
  // Header.Payload.Signature shape — a blank or placeholder value then falls
  // back to anonymous access instead of 401ing every request.
  if (settings.token && settings.token.split(".").length === 3) {
    headers["Authorization"] = `Bearer ${settings.token}`;
  }
  return headers;
}

function hfHeaders(settings) {
  const headers = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${settings.token}`,
  };
  if (settings.billTo) headers["X-HF-Bill-To"] = settings.billTo;
  return headers;
}

export function createServer(config) {
  const authenticate = makeAuthenticator(config.apiKeys);
  const perClientLimit = makeRateLimiter(config.rateLimitPerMinute);
  const globalLimit = makeRateLimiter(config.globalRateLimitPerMinute);

  // Per-client first, so a caller already over their own limit doesn't also
  // use up the shared budget.
  const checkLimits = (req) => {
    const perClient = perClientLimit(clientIp(req, config.trustedProxyHops));
    return perClient.ok ? globalLimit("global") : perClient;
  };

  return http.createServer(async (req, res) => {
    const cors = corsHeaders(req, config);
    let pathname;
    try {
      pathname = new URL(req.url, "http://localhost").pathname;
    } catch {
      return sendJsonError(res, 400, "Invalid request URL", cors);
    }

    if (req.method === "OPTIONS") {
      res.writeHead(204, cors);
      return res.end();
    }

    // Toolforge's healthcheck hits the service root; keep both cheap and
    // dependency-free so a failing upstream never marks the pod unhealthy.
    if (req.method === "GET" && (pathname === "/" || pathname === "/healthz")) {
      return sendJson(res, 200, { ok: true, service: "llm-router" }, cors);
    }

    const route =
      pathname === config.liftwing.route
        ? "liftwing"
        : pathname === config.hf.route
          ? "hf"
          : null;

    if (!route) {
      return sendJsonError(res, 404, `Not found: ${pathname}`, cors);
    }
    if (req.method !== "POST") {
      return sendJsonError(res, 405, "Method not allowed", {
        ...cors,
        Allow: "POST, OPTIONS",
      });
    }
    const caller = authenticate(req);
    if (caller === "invalid") {
      return sendJsonError(res, 401, "Invalid API key", cors);
    }
    if (caller === "anonymous") {
      const limit = checkLimits(req);
      if (!limit.ok) {
        return sendJsonError(res, 429, "Too many requests", {
          ...cors,
          "Retry-After": String(limit.retryAfter),
        });
      }
    }

    const settings = config[route];
    // Some Lift Wing models are only served behind KServe's :predict endpoint;
    // those are translated to and from chat-completions (lib/kserve.js).
    const isPredict = (body) =>
      route === "liftwing" && settings.predictModels.has(body.model);
    try {
      await proxyChatCompletion({
        req,
        res,
        cors,
        settings,
        buildUrl:
          route === "liftwing"
            ? (body) =>
                // Lift Wing routes by model name in the path as well as in
                // the body.
                isPredict(body)
                  ? `${settings.base}/${encodeURIComponent(body.model)}:predict`
                  : `${settings.base}/${encodeURIComponent(body.model)}/openai/v1/chat/completions`
            : () => settings.base,
        buildBody: (body) => (isPredict(body) ? toPredictRequest(body) : body),
        buildResponse: (payload, body) =>
          isPredict(body) ? fromPredictResponse(payload, body.model) : payload,
        rejectRequest: (body) =>
          isPredict(body) && body.stream === true
            ? `Streaming is not supported for ${body.model}`
            : null,
        buildHeaders:
          route === "liftwing" ? () => liftwingHeaders(settings) : () => hfHeaders(settings),
      });
    } catch (err) {
      console.error(`[${route}] unhandled error:`, err);
      if (!res.headersSent) {
        sendJsonError(res, 500, "Internal proxy error", cors);
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });
}
