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
 */
import fs from "node:fs";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const BASE_URL = (process.env.CURVECHECK_BASE_URL || "https://curvecheck.net").replace(/\/+$/, "");
const API_KEY = (process.env.CURVECHECK_API_KEY || "").trim();
const MINT_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const SERVER_INFO = { name: "curvecheck-mcp", version: "0.1.2" };
const PROTOCOL_VERSION = "2024-11-05";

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

async function fetchJson(url, useAuth = false) {
  const headers = { "User-Agent": "curvecheck-mcp/0.1.0", Accept: "application/json" };
  if (useAuth) {
    if (!API_KEY) {
      return {
        ok: false,
        status: 401,
        body: {
          error: {
            code: "missing_api_key",
            message: "Set CURVECHECK_API_KEY (create a free key at https://curvecheck.net/account?tab=api).",
          },
        },
      };
    }
    headers.Authorization = `Bearer ${API_KEY}`;
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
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
  } finally {
    clearTimeout(timer);
  }
}

export async function callTool(name, args = {}, fetcher = fetchJson) {
  if (name === "curvecheck_token_risk") {
    const mint = String(args.mint || "").trim();
    if (!MINT_RE.test(mint)) {
      return { isError: true, content: [{ type: "text", text: "Invalid Solana mint address (expected 32-44 base58 chars)." }] };
    }
    const useV1 = Boolean(API_KEY);
    const qs = args.fresh && useV1 ? "?fresh=1" : "";
    const url = useV1 ? `${BASE_URL}/api/v1/tokens/${mint}/risk${qs}` : `${BASE_URL}/api/check/${mint}`;
    const res = await fetcher(url, useV1);
    return {
      isError: !res.ok,
      content: [{ type: "text", text: JSON.stringify(res.body, null, 2) }],
    };
  }

  if (name === "curvecheck_token_events") {
    const mint = String(args.mint || "").trim();
    if (!MINT_RE.test(mint)) {
      return { isError: true, content: [{ type: "text", text: "Invalid Solana mint address (expected 32-44 base58 chars)." }] };
    }
    const limit = Math.max(1, Math.min(200, Number(args.limit) || 20));
    const url = `${BASE_URL}/api/v1/tokens/${mint}/events?limit=${limit}`;
    const res = await fetcher(url, true);
    return {
      isError: !res.ok,
      content: [{ type: "text", text: JSON.stringify(res.body, null, 2) }],
    };
  }

  if (name === "curvecheck_api_usage") {
    const res = await fetcher(`${BASE_URL}/api/v1/usage`, true);
    return {
      isError: !res.ok,
      content: [{ type: "text", text: JSON.stringify(res.body, null, 2) }],
    };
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
    const out = await callTool(params?.name, params?.arguments || {}, fetcher);
    return { jsonrpc: "2.0", id, result: out };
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
