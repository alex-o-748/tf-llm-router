// All tunables in one place. Everything is overridable through Toolforge
// envvars (`toolforge envvars create <NAME>`) so that operational changes —
// a new model, a different Lift Wing base URL, an outbound proxy — don't
// require a rebuild.

function parseList(value, fallback) {
  if (typeof value !== "string" || value.trim() === "") return fallback;
  return value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseInteger(value, fallback) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
}

// Wikimedia's API gateway enforces a User-Agent policy: requests without a
// descriptive UA that identifies the operator are blocked.
const DEFAULT_USER_AGENT =
  "llm-router (https://github.com/alex-o-748/tf-llm-router; Wikipedia citation verification)";

export function loadConfig(env = process.env) {
  return {
    port: parseInteger(env.PORT, 8000),

    // The userscript runs on Wikipedia/Wikimedia wikis. Requests with no
    // Origin at all (the Toolforge batch job) are not blocked — they simply
    // get no CORS headers back, which a server-to-server client ignores.
    allowedOriginPattern: /^https:\/\/[a-z0-9-]+\.(wikipedia|wikimedia)\.org$/,

    // Shared secrets for server-to-server callers (the batch job), sent as
    // `Authorization: Bearer <key>`. A caller with a valid key skips the rate
    // limits below; a wrong key is a 401. Comma-separated so a key can be
    // rotated without downtime. Empty means every caller is anonymous.
    //
    // Origin is not used to tell callers apart: it only constrains browsers,
    // and anything else can send `Origin: https://en.wikipedia.org`.
    apiKeys: parseList(env.ROUTER_API_KEYS, []),

    // Limits for anonymous callers (the userscript, and anyone else who finds
    // the URL — both routes spend our credentials). 0 disables a limit.
    //
    // The global cap is what bounds spend: it holds however callers are
    // identified. The per-client cap is off by default because on Toolforge
    // it can't work: the front proxy hides visitor addresses and sends no
    // X-Forwarded-For (https://phabricator.wikimedia.org/T228500), so every
    // request comes from the same proxy address and lands in one bucket.
    // It is kept for hosting where client addresses are visible.
    rateLimitPerMinute: parseInteger(env.RATE_LIMIT_PER_MIN, 0),
    globalRateLimitPerMinute: parseInteger(env.RATE_LIMIT_GLOBAL_PER_MIN, 60),

    // How many proxies in front of the service append to X-Forwarded-For. The
    // client address is taken that many entries from the right, so entries a
    // caller forges on the left are never used. If this is set too high, the
    // limit can be bypassed; too low, and callers share a bucket, which is
    // stricter but safe. 0 ignores the header and uses the socket address.
    trustedProxyHops: parseInteger(env.TRUSTED_PROXY_HOPS, 1),

    liftwing: {
      route: "/liftwing",
      // Lift Wing routes by model name in the URL path as well as the body.
      // Overridable so that if an internal path ever opens up to Toolforge,
      // it becomes an envvar change rather than a code change.
      base: env.LIFTWING_BASE ||
        "https://api.wikimedia.org/service/lw/inference/v1/models",
      allowedModels: new Set(
        parseList(env.LIFTWING_ALLOWED_MODELS, [
          "llm-qwen3-14b",
          "llm-qwen38-27b",
          "llm-gpt-oss-safeguard-20b",
        ]),
      ),
      // Models Lift Wing serves only behind KServe's `:predict` endpoint, not
      // an OpenAI-compatible one. Requests for these are translated to and
      // from chat-completions (lib/kserve.js); they must also be allowlisted.
      //
      // Empty by default. gpt-oss-safeguard-20b was the only one (T439395)
      // until Lift Wing moved it to the ordinary chat-completions endpoint;
      // by 2026-11-06 its `:predict` route answered 404 {"detail":"Not
      // Found"}, which halted a batch sweep on its first model call.
      predictModels: new Set(parseList(env.LIFTWING_PREDICT_MODELS, [])),
      allowProviderSuffix: false,
      maxTokens: parseInteger(env.LIFTWING_MAX_TOKENS, 16384),
      maxBodyBytes: parseInteger(env.LIFTWING_MAX_BODY_BYTES, 200 * 1024),
      // Higher than /hf: Lift Wing generates at roughly 35 tok/s, so a long
      // reasoning completion legitimately takes minutes.
      timeoutMs: parseInteger(env.LIFTWING_TIMEOUT_MS, 120_000),
      userAgent: env.LIFTWING_USER_AGENT || DEFAULT_USER_AGENT,
      token: env.LIFTWING_TOKEN || "",
      proxyUrl: env.LIFTWING_PROXY_URL || "",
    },

    hf: {
      route: "/hf",
      base: env.HF_BASE || "https://router.huggingface.co/v1/chat/completions",
      allowedModels: new Set(
        parseList(env.HF_ALLOWED_MODELS, [
          "openai/gpt-oss-20b",
          "Qwen/Qwen3-32B",
          "deepseek-ai/DeepSeek-V3.2-Exp",
          "zai-org/GLM-5.3",
          "zai-org/GLM-5.3-Flash",
        ]),
      ),
      // `Qwen/Qwen3-32B:together` selects an inference provider.
      allowProviderSuffix: true,
      maxTokens: parseInteger(env.HF_MAX_TOKENS, 16384),
      maxBodyBytes: parseInteger(env.HF_MAX_BODY_BYTES, 200 * 1024),
      timeoutMs: parseInteger(env.HF_TIMEOUT_MS, 60_000),
      token: env.HF_TOKEN || "",
      billTo: env.HF_BILL_TO || "wikimedia",
      // Leave unset on Toolforge: Kubernetes pods there have direct internet
      // egress, verified against a live deployment on 2026-08-10. Only for
      // the rare case some other outbound proxy is needed for this upstream.
      proxyUrl: env.HF_PROXY_URL || "",
    },
  };
}
