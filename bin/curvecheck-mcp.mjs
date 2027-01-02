#!/usr/bin/env node
/**
 * CurveCheck MCP Server (stdio JSON-RPC 2.0, zero external dependencies).
 *
 * Exposes read-only Solana token risk intelligence tools to AI agents & IDEs
 * (Cursor, Claude Desktop, Windsurf, Cline, Antigravity):
 *   - curvecheck_token_risk: 12-signal risk score, confidence, coverage & bounds
 *   - curvecheck_token_events: historical verified vs inferred Risk Changes
 *   - curvecheck_api_usage: current API key limits & usage
 *
 * Environment variables:
 *   CURVECHECK_API_KEY  - Optional Bearer key from https://curvecheck.net/account?tab=api
 *                         (required for /api/v1/tokens/{mint}/events and /api/v1/usage;
 *                          when omitted, curvecheck_token_risk falls back to keyless /api/check/{mint}).
 *   CURVECHECK_BASE_URL - Defaults to https://curvecheck.net
 *   CURVECHECK_TIMEOUT_MS - Per-request timeout in milliseconds (default 15000).
 *   CURVECHECK_RETRY_AFTER_CAP_MS - Max Retry-After wait before a single 503 retry (default 10000).
 */
import fs from "node:fs";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const MINT_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const SERVER_INFO = { name: "curvecheck-mcp", version: "0.1.2" };
const PROTOCOL_VERSION = "2024-11-05";
const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_RETRY_AFTER_CAP_MS = 10000;
const TOKEN_2022_NOTE =
  "Token-2022 mint extension fields returned by the CurveCheck API are informational only and are not included in the risk score.";

export function getBaseUrl() {
  return (process.env.CURVECHECK_BASE_URL || "https://curvecheck.net").replace(/\/+$/, "");
}

export function getApiKey() {
  return (process.env.CURVECHECK_API_KEY || "").trim();
}

export function getRequestTimeoutMs() {
  return parsePositiveInt(process.env.CURVECHECK_TIMEOUT_MS, DEFAULT_TIMEOUT_MS);
}

export function getRetryAfterCapMs() {
  return parseNonNegativeInt(process.env.CURVECHECK_RETRY_AFTER_CAP_MS, DEFAULT_RETRY_AFTER_CAP_MS);
}

function parsePositiveInt(raw, fallback) {
  if (raw == null || String(raw).trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.floor(n);
}

function parseNonNegativeInt(raw, fallback) {
  if (raw == null || String(raw).trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.floor(n);
}

export const TOOLS = [
  {
    name: "curvecheck_token_risk",
    description:
      "Fetch an explainable Solana / pump.fun token risk assessment from CurveCheck. Returns 12 structural on-chain signals, separate Confidence and Data Coverage metrics, and honest INSUFFICIENT_DATA abstention instead of a misleading 0 score. Rule-based heuristic indicators only, not financial advice.",
    inputSchema: {
      type: "object",
      required: ["mint"],
      properties: {
        mint: {
          type: "string",
          description: "Base58 Solana SPL token mint address (32-44 chars).",
        },
        fresh: {
          type: "boolean",
          description: "Request a live refresh bypassing the 30-minute cache (requires CURVECHECK_API_KEY).",
          default: false,
        },
      },
    },
  },
  {
    name: "curvecheck_token_events",
    description:
      "Fetch historical post-launch Risk Changes for a Solana token (score shifts, liquidity drops, verified creator/holder moves). Distinguishes transaction-verified events from snapshot deltas. Requires CURVECHECK_API_KEY.",
    inputSchema: {
      type: "object",
      required: ["mint"],
      properties: {
        mint: {
          type: "string",
          description: "Base58 Solana SPL token mint address (32-44 chars).",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 200,
          default: 20,
        },
      },
    },
  },
  {
    name: "curvecheck_api_usage",
    description: "Check rate-limit ceilings and daily/monthly usage for the configured CURVECHECK_API_KEY.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Parse Retry-After as delay-seconds or an HTTP-date.
 * Returns wait milliseconds, or null when the header is absent/unparseable.
 */
export function parseRetryAfterMs(headerValue, nowMs = Date.now()) {
  if (headerValue == null) return null;
  const trimmed = String(headerValue).trim();
  if (!trimmed) return null;
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    return Math.max(0, Math.round(Number(trimmed) * 1000));
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isFinite(dateMs)) return null;
  return Math.max(0, dateMs - nowMs);
}

export function extractApiErrorFields(body) {
  if (!body || typeof body !== "object") return { code: null, message: null };
  let code = null;
  let message = null;
  if (typeof body.error === "string" && body.error.trim()) {
    code = body.error.trim();
  } else if (body.error && typeof body.error === "object") {
    if (typeof body.error.code === "string" && body.error.code.trim()) code = body.error.code.trim();
    else if (typeof body.error.error === "string" && body.error.error.trim()) code = body.error.error.trim();
    if (typeof body.error.message === "string" && body.error.message.trim()) message = body.error.message.trim();
  }
  if (!message && typeof body.message === "string" && body.message.trim()) {
    message = body.message.trim();
  }
  return { code, message };
}

function retryAfterSecondsFromBody(body) {
  if (!body || typeof body !== "object") return null;
  const candidates = [body.retry_after_s, body.retry_after, body.error?.retry_after_s, body.error?.retry_after];
  for (const value of candidates) {
    const n = Number(value);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return null;
}

function formatRetryInstant(waitMs, nowMs = Date.now()) {
  if (waitMs == null) return null;
  return new Date(nowMs + waitMs).toISOString();
}

function apiDetailLines(res) {
  const { code, message } = extractApiErrorFields(res?.body);
  const lines = [];
  if (code) lines.push(`API error: ${code}`);
  if (message) lines.push(`API message: ${message}`);
  return lines;
}

export function formatApiError(res) {
  const status = res?.status;
  const timeoutMs = res?.timeout_ms ?? getRequestTimeoutMs();
  const retryAfter = res?.retry_after;
  const waitMs =
    res?.retry_wait_ms ??
    parseRetryAfterMs(retryAfter) ??
    (retryAfterSecondsFromBody(res?.body) != null ? retryAfterSecondsFromBody(res.body) * 1000 : null);
  const retryAt = formatRetryInstant(waitMs);
  const details = apiDetailLines(res);
  const lines = [];

  if (res?.error_kind === "timeout") {
    lines.push(
      `CurveCheck request timed out after ${timeoutMs}ms. Retry the tool call, or raise CURVECHECK_TIMEOUT_MS if the API is slow.`,
    );
  } else if (res?.error_kind === "network") {
    const cause = res?.network_error ? ` (${res.network_error})` : "";
    lines.push(
      `CurveCheck network request failed${cause}. Check connectivity and CURVECHECK_BASE_URL (${getBaseUrl()}), then retry.`,
    );
  } else if (res?.error_kind === "missing_api_key" || (status === 401 && extractApiErrorFields(res?.body).code === "missing_api_key" && !getApiKey())) {
    lines.push(
      "CurveCheck requires an API key for this tool. Set CURVECHECK_API_KEY from https://curvecheck.net/account?tab=api.",
    );
  } else if (status === 401) {
    lines.push(
      "CurveCheck rejected the API key (HTTP 401). Check CURVECHECK_API_KEY, or create a key at https://curvecheck.net/account?tab=api.",
    );
  } else if (status === 404) {
    lines.push(
      "CurveCheck returned HTTP 404 (not found). Check the mint address and that the requested endpoint exists.",
    );
  } else if (status === 429) {
    const waitHint =
      waitMs != null
        ? ` Wait ${Math.ceil(waitMs / 1000)}s${retryAt ? ` (until ${retryAt})` : ""} before retrying.`
        : " Honour the Retry-After header before retrying.";
    lines.push(`CurveCheck rate-limited this request (HTTP 429).${waitHint} Check usage with curvecheck_api_usage.`);
  } else if (res?.error_kind === "retry_after_exceeds_cap") {
    const capMs = res?.retry_cap_ms ?? getRetryAfterCapMs();
    const waitSec = waitMs != null ? Math.ceil(waitMs / 1000) : null;
    lines.push(
      `CurveCheck is temporarily unavailable (HTTP 503). Retry-After is ${waitSec != null ? `${waitSec}s` : retryAfter || "longer than the wait cap"}, which exceeds the ${capMs}ms retry wait cap, so this client did not wait or retry. Retry after ${retryAt || retryAfter || "the advertised time"}. A missing score does not mean the token is safe.`,
    );
  } else if (status === 503) {
    const retried = res?.retried ? " after one retry" : "";
    const waitHint =
      waitMs != null
        ? ` Retry after ${Math.ceil(waitMs / 1000)}s${retryAt ? ` (${retryAt})` : ""}.`
        : " Retry later.";
    lines.push(
      `CurveCheck is temporarily unavailable (HTTP 503)${retried}; the retry budget is exhausted.${waitHint} A missing score does not mean the token is safe.`,
    );
  } else if (status) {
    lines.push(`CurveCheck request failed (HTTP ${status}).`);
  } else {
    lines.push("CurveCheck request failed.");
  }

  lines.push(...details);
  if (res?.body && typeof res.body === "object") {
    lines.push("");
    lines.push(JSON.stringify(res.body, null, 2));
  }
  return lines.join("\n");
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Collect Token-2022 / mint extension fields without assuming final PR-B names.
 * Looks at facts.mint.*extension* first, then other common extension locations.
 */
export function collectMintExtensionFields(body) {
  if (!isPlainObject(body)) return [];
  const found = [];
  const seen = new Set();

  const consider = (path, value) => {
    if (value == null || seen.has(path)) return;
    seen.add(path);
    found.push({ path, value });
  };

  const mintFacts = body.facts?.mint;
  if (isPlainObject(mintFacts)) {
    for (const key of Object.keys(mintFacts)) {
      if (/extension/i.test(key)) consider(`facts.mint.${key}`, mintFacts[key]);
    }
  }

  if (isPlainObject(body.facts) && body.facts.extensions != null) consider("facts.extensions", body.facts.extensions);
  if (isPlainObject(body.token) && body.token.extensions != null) consider("token.extensions", body.token.extensions);
  if (isPlainObject(body.mint) && body.mint.extensions != null) consider("mint.extensions", body.mint.extensions);
  if (body.extensions != null && (isPlainObject(body.extensions) || Array.isArray(body.extensions))) {
    consider("extensions", body.extensions);
  }
  return found;
}

export function formatSuccessBody(body) {
  const extensions = collectMintExtensionFields(body);
  if (!extensions.length || !isPlainObject(body)) {
    return JSON.stringify(body, null, 2);
  }
  const out = {
    ...body,
    token_2022_extensions_info: {
      informational: true,
      scored: false,
      note: TOKEN_2022_NOTE,
      sources: extensions.map((item) => item.path),
      fields: Object.fromEntries(extensions.map((item) => [item.path, item.value])),
    },
  };
  return JSON.stringify(out, null, 2);
}

function toolResultFromResponse(res) {
  if (res?.ok) {
    return { isError: false, content: [{ type: "text", text: formatSuccessBody(res.body) }] };
  }
  return { isError: true, content: [{ type: "text", text: formatApiError(res || {}) }] };
}

async function fetchJsonOnce(url, useAuth, timeoutMs) {
  const headers = { "User-Agent": "curvecheck-mcp/0.1.2", Accept: "application/json" };
  const apiKey = getApiKey();
  if (useAuth) {
    if (!apiKey) {
      return {
        ok: false,
        status: 401,
        error_kind: "missing_api_key",
        body: {
          error: {
            code: "missing_api_key",
            message: "Set CURVECHECK_API_KEY (create a free key at https://curvecheck.net/account?tab=api).",
          },
        },
      };
    }
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers, signal: ctrl.signal });
    const text = await res.text();
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { raw: text.slice(0, 500) };
    }
    return {
      ok: res.ok,
      status: res.status,
      retry_after: res.headers.get("retry-after") || undefined,
      body: parsed,
    };
  } catch (err) {
    const aborted = err?.name === "AbortError" || ctrl.signal.aborted;
    if (aborted) {
      return {
        ok: false,
        status: 0,
        error_kind: "timeout",
        timeout_ms: timeoutMs,
        body: {
          error: "timeout",
          message: `CurveCheck request timed out after ${timeoutMs}ms.`,
        },
      };
    }
    const networkError = String(err?.cause?.code || err?.code || err?.message || err);
    return {
      ok: false,
      status: 0,
      error_kind: "network",
      network_error: networkError,
      body: {
        error: "network_error",
        message: `CurveCheck network request failed: ${networkError}`,
      },
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchJson(url, useAuth = false) {
  const timeoutMs = getRequestTimeoutMs();
  const first = await fetchJsonOnce(url, useAuth, timeoutMs);
  if (first.status !== 503) return first;

  const headerWaitMs = parseRetryAfterMs(first.retry_after);
  const bodyWaitSec = retryAfterSecondsFromBody(first.body);
  const waitMs = headerWaitMs ?? (bodyWaitSec != null ? Math.round(bodyWaitSec * 1000) : 0);
  const capMs = getRetryAfterCapMs();

  if (waitMs > capMs) {
    return {
      ...first,
      ok: false,
      retried: false,
      retry_wait_ms: waitMs,
      retry_cap_ms: capMs,
      error_kind: "retry_after_exceeds_cap",
    };
  }

  if (waitMs > 0) await sleep(waitMs);
  const second = await fetchJsonOnce(url, useAuth, timeoutMs);
  if (second.ok) return { ...second, retried: true };
  return {
    ...second,
    retried: true,
    retry_wait_ms: parseRetryAfterMs(second.retry_after) ?? waitMs,
    error_kind: second.status === 503 ? "unavailable_after_retry" : second.error_kind,
  };
}

export async function callTool(name, args = {}, fetcher = fetchJson) {
  if (name === "curvecheck_token_risk") {
    const mint = String(args.mint || "").trim();
    if (!MINT_RE.test(mint)) {
      return { isError: true, content: [{ type: "text", text: "Invalid Solana mint address (expected 32-44 base58 chars)." }] };
    }
    const useV1 = Boolean(getApiKey());
    const qs = args.fresh && useV1 ? "?fresh=1" : "";
    const url = useV1 ? `${getBaseUrl()}/api/v1/tokens/${mint}/risk${qs}` : `${getBaseUrl()}/api/check/${mint}`;
    const res = await fetcher(url, useV1);
    return toolResultFromResponse(res);
  }

  if (name === "curvecheck_token_events") {
    const mint = String(args.mint || "").trim();
    if (!MINT_RE.test(mint)) {
      return { isError: true, content: [{ type: "text", text: "Invalid Solana mint address (expected 32-44 base58 chars)." }] };
    }
    const limit = Math.max(1, Math.min(200, Number(args.limit) || 20));
    const url = `${getBaseUrl()}/api/v1/tokens/${mint}/events?limit=${limit}`;
    const res = await fetcher(url, true);
    return toolResultFromResponse(res);
  }

  if (name === "curvecheck_api_usage") {
    const res = await fetcher(`${getBaseUrl()}/api/v1/usage`, true);
    return toolResultFromResponse(res);
  }

  return { isError: true, content: [{ type: "text", text: `Unknown tool: ${name}` }] };
}

export async function handleRpc(msg, fetcher = fetchJson) {
  const { id, method, params } = msg || {};
  if (method === "notifications/initialized") return null;
  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      },
    };
  }
  if (method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }
  if (method === "tools/list") {
    return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
  }
  if (method === "tools/call") {
    try {
      const out = await callTool(params?.name, params?.arguments || {}, fetcher);
      return { jsonrpc: "2.0", id, result: out };
    } catch (err) {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [
            {
              type: "text",
              text: formatApiError({
                ok: false,
                status: 0,
                error_kind: "network",
                network_error: String(err?.message || err),
                body: { error: "network_error", message: String(err?.message || err) },
              }),
            },
          ],
        },
      };
    }
  }
  return {
    jsonrpc: "2.0",
    id: id ?? null,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1]);
  } catch {
    return import.meta.url === `file://${process.argv[1]}`;
  }
}

if (isDirectRun()) {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const msg = JSON.parse(trimmed);
      const reply = await handleRpc(msg);
      if (reply) process.stdout.write(JSON.stringify(reply) + "\n");
    } catch (err) {
      process.stdout.write(
        JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: String(err?.message || err) } }) + "\n",
      );
    }
  });
}
