import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  callTool,
  DEFAULT_503_RETRY_BACKOFF_MS,
  DEFAULT_BATCH_TIMEOUT_MS,
  fetchJson,
  formatApiError,
  handleRpc,
  parseFreshFlag,
  parseRetryAfterMs,
  TOOLS,
} from "./bin/curvecheck-mcp.mjs";

const SAMPLE_MINT = "So11111111111111111111111111111111111111112";

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve(`http://127.0.0.1:${port}`);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

async function withServer(handler, fn) {
  const server = http.createServer(handler);
  const base = await listen(server);
  try {
    return await fn(base, server);
  } finally {
    await closeServer(server);
  }
}

function json(res, status, body, headers = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(payload);
}

function parseToolJson(text) {
  const start = text.indexOf("{");
  assert.ok(start >= 0, "expected JSON object in tool output");
  return JSON.parse(text.slice(start));
}

const SAMPLE_MINT_EXTENSIONS = {
  applies: true,
  informational: true,
  scored: false,
  parse_status: "ok",
  parse_error: null,
  program: "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
  permanent_delegate: null,
  transfer_hook_program_id: null,
  transfer_fee_bps: 25,
  transfer_fee_max: 1000,
  default_account_state: null,
  default_account_state_frozen: false,
  mint_close_authority: null,
  non_transferable: false,
  flags: ["transfer_fee"],
  note: "Informational Token-2022 mint extensions. Not scored.",
};

const init = await handleRpc({ jsonrpc: "2.0", id: 1, method: "initialize" });
assert.equal(init.result.serverInfo.name, "curvecheck-mcp");

const list = await handleRpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
assert.equal(list.result.tools.length, TOOLS.length);
assert.ok(TOOLS.some((tool) => tool.name === "curvecheck_token_risk_batch"));

// Invalid mint rejected before network call
let called = false;
const bad = await handleRpc(
  { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "curvecheck_token_risk", arguments: { mint: "bad!" } } },
  async () => {
    called = true;
    return { ok: true, status: 200, body: {} };
  },
);
assert.equal(bad.result.isError, true);
assert.equal(called, false);

// Valid mint forwards cleanly
const good = await handleRpc(
  { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "curvecheck_token_risk", arguments: { mint: SAMPLE_MINT } } },
  async (url) => ({
    ok: true,
    status: 200,
    body: { url, risk: { status: "LOW_RISK", score: 10 }, coverage: { supported_coverage_pct: 100 } },
  }),
);
assert.equal(good.result.isError, false);
const parsed = parseToolJson(good.result.content[0].text);
assert.equal(parsed.risk.status, "LOW_RISK");
assert.ok(parsed.url.includes(SAMPLE_MINT));
assert.equal(parsed.mint_extensions, undefined);
assert.equal(good.result.content[0].text.includes("Token-2022 extensions"), false);

// Retry-After parsing: delay-seconds and HTTP-date
assert.equal(parseRetryAfterMs("2"), 2000);
const future = new Date(Date.now() + 5000).toUTCString();
const dateWait = parseRetryAfterMs(future);
assert.ok(dateWait >= 3000 && dateWait <= 6000, `expected ~5s wait, got ${dateWait}`);
assert.equal(parseRetryAfterMs("not-a-date"), null);

// Timeout: slow server is aborted and reported clearly
{
  const prev = process.env.CURVECHECK_TIMEOUT_MS;
  process.env.CURVECHECK_TIMEOUT_MS = "150";
  try {
    await withServer((_req, res) => {
      setTimeout(() => json(res, 200, { ok: true }), 1000);
    }, async (base) => {
      const started = Date.now();
      const res = await fetchJson(`${base}/slow`);
      const elapsed = Date.now() - started;
      assert.equal(res.ok, false);
      assert.equal(res.error_kind, "timeout");
      assert.ok(elapsed < 800, `timeout took too long: ${elapsed}ms`);
      const text = formatApiError(res);
      assert.match(text, /timed out after 150ms/i);
      assert.match(text, /CURVECHECK_TIMEOUT_MS/);
    });
  } finally {
    if (prev == null) delete process.env.CURVECHECK_TIMEOUT_MS;
    else process.env.CURVECHECK_TIMEOUT_MS = prev;
  }
}

// 503 with short Retry-After is retried once, then succeeds
{
  let hits = 0;
  await withServer((_req, res) => {
    hits += 1;
    if (hits === 1) {
      json(res, 503, { error: "busy", message: "try again" }, { "Retry-After": "0" });
      return;
    }
    json(res, 200, { mint: SAMPLE_MINT, risk_score: 12, facts: { mint: { decimals: 6 } } });
  }, async (base) => {
    const res = await fetchJson(`${base}/check`);
    assert.equal(hits, 2);
    assert.equal(res.ok, true);
    assert.equal(res.status, 200);
    assert.equal(res.body.risk_score, 12);
  });
}

// 503 without Retry-After waits the default backoff, then retries once
{
  let hits = 0;
  const waits = [];
  await withServer((_req, res) => {
    hits += 1;
    if (hits === 1) {
      json(res, 503, { error: "busy", message: "try again" });
      return;
    }
    json(res, 200, { mint: SAMPLE_MINT, risk_score: 12 });
  }, async (base) => {
    const started = Date.now();
    const res = await fetchJson(`${base}/check`, false, {
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    assert.equal(hits, 2);
    assert.equal(res.ok, true);
    assert.deepEqual(waits, [DEFAULT_503_RETRY_BACKOFF_MS]);
    assert.equal(DEFAULT_503_RETRY_BACKOFF_MS, 1500);
    assert.ok(Date.now() - started < 1000, "injectable sleep should keep the missing Retry-After test fast");
  });
}

// 503 with HTTP-date Retry-After within the cap is retried once
{
  let hits = 0;
  await withServer((_req, res) => {
    hits += 1;
    if (hits === 1) {
      json(
        res,
        503,
        { error: "live_data_unavailable", message: "budget exhausted" },
        { "Retry-After": new Date(Date.now() + 1500).toUTCString() },
      );
      return;
    }
    json(res, 200, { ok: true });
  }, async (base) => {
    const started = Date.now();
    const res = await fetchJson(`${base}/check`);
    assert.equal(hits, 2);
    assert.equal(res.ok, true);
    assert.ok(Date.now() - started >= 400, "expected to honour HTTP-date Retry-After");
  });
}

// 503 with Retry-After longer than the cap: do not wait, return a clear error
{
  let hits = 0;
  await withServer((_req, res) => {
    hits += 1;
    json(
      res,
      503,
      {
        error: "no_saved_result",
        message: "No saved result is available for this coin.",
        retry_after_s: 3600,
      },
      { "Retry-After": "3600" },
    );
  }, async (base) => {
    const started = Date.now();
    const result = await callTool("curvecheck_token_risk", { mint: SAMPLE_MINT }, (url, useAuth) =>
      fetchJson(`${base}/api/check/${SAMPLE_MINT}`, useAuth),
    );
    const elapsed = Date.now() - started;
    assert.equal(hits, 1);
    assert.equal(result.isError, true);
    assert.ok(elapsed < 1000, `should not wait out a long Retry-After, elapsed ${elapsed}ms`);
    const text = result.content[0].text;
    assert.match(text, /HTTP 503/);
    assert.match(text, /exceeds the 10000ms retry wait cap/);
    assert.match(text, /3600s/);
    assert.match(text, /did not wait or retry/);
    assert.match(text, /API error: no_saved_result/);
    assert.match(text, /API message: No saved result is available for this coin/);
    assert.match(text, /does not mean the token is safe/);
  });
}

// Never retry on 4xx
{
  let hits = 0;
  await withServer((_req, res) => {
    hits += 1;
    json(res, 404, { error: { code: "not_found", message: "unknown mint" } }, { "Retry-After": "0" });
  }, async (base) => {
    const result = await callTool("curvecheck_token_risk", { mint: SAMPLE_MINT }, (url, useAuth) =>
      fetchJson(`${base}/missing`, useAuth),
    );
    assert.equal(hits, 1);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /HTTP 404/);
    assert.match(result.content[0].text, /API error: not_found/);
    assert.match(result.content[0].text, /API message: unknown mint/);
  });
}

{
  let hits = 0;
  await withServer((_req, res) => {
    hits += 1;
    json(res, 429, { api_version: "v1", error: { code: "rate_limited", message: "slow down" } }, { "Retry-After": "12" });
  }, async (base) => {
    const result = await callTool("curvecheck_api_usage", {}, (url, useAuth) => fetchJson(`${base}/usage`, false));
    assert.equal(hits, 1);
    assert.equal(result.isError, true);
    const text = result.content[0].text;
    assert.match(text, /HTTP 429/);
    assert.match(text, /Wait 12s/);
    assert.match(text, /curvecheck_api_usage/);
    assert.match(text, /API error: rate_limited/);
    assert.match(text, /API message: slow down/);
  });
}

// 401 formatting, including nested v1 error fields
{
  const text = formatApiError({
    ok: false,
    status: 401,
    body: { api_version: "v1", error: { code: "invalid_api_key", message: "this API key is not valid" } },
  });
  assert.match(text, /HTTP 401/);
  assert.match(text, /CURVECHECK_API_KEY/);
  assert.match(text, /API error: invalid_api_key/);
  assert.match(text, /API message: this API key is not valid/);
}

// 503 budget exhaustion after the single retry
{
  let hits = 0;
  await withServer((_req, res) => {
    hits += 1;
    json(
      res,
      503,
      { error: "live_data_unavailable", message: "no live check possible now" },
      { "Retry-After": "0" },
    );
  }, async (base) => {
    const result = await callTool("curvecheck_token_risk", { mint: SAMPLE_MINT }, (_url, useAuth) =>
      fetchJson(`${base}/busy`, useAuth),
    );
    assert.equal(hits, 2);
    assert.equal(result.isError, true);
    const text = result.content[0].text;
    assert.match(text, /HTTP 503/);
    assert.match(text, /after one retry/);
    assert.match(text, /retry budget is exhausted/);
    assert.match(text, /API error: live_data_unavailable/);
    assert.match(text, /API message: no live check possible now/);
  });
}

// Network failure formatting
{
  const res = await fetchJson("http://127.0.0.1:1/unreachable");
  assert.equal(res.ok, false);
  assert.equal(res.error_kind, "network");
  const text = formatApiError(res);
  assert.match(text, /network request failed/i);
  assert.match(text, /CURVECHECK_BASE_URL/);
}

// Token-2022 mint_extensions pass-through when present on /api/check
{
  const result = await callTool(
    "curvecheck_token_risk",
    { mint: SAMPLE_MINT },
    async () => ({
      ok: true,
      status: 200,
      body: {
        mint: SAMPLE_MINT,
        risk_score: 25,
        mint_extensions: SAMPLE_MINT_EXTENSIONS,
        facts: {
          mint: {
            program: "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
            decimals: 6,
            extensions: SAMPLE_MINT_EXTENSIONS,
          },
        },
      },
    }),
  );
  assert.equal(result.isError, false);
  const text = result.content[0].text;
  assert.match(text, /^Token-2022 extensions \(informational, not scored\): transfer_fee\n/);
  const body = parseToolJson(text);
  assert.deepEqual(body.mint_extensions, SAMPLE_MINT_EXTENSIONS);
  assert.deepEqual(body.facts.mint.extensions, SAMPLE_MINT_EXTENSIONS);
  assert.equal(body.risk_score, 25);
  assert.equal(body.token_2022_extensions_info, undefined);
}

// v1 risk responses carry top-level mint_extensions only
{
  const result = await callTool(
    "curvecheck_token_risk",
    { mint: SAMPLE_MINT },
    async () => ({
      ok: true,
      status: 200,
      body: {
        api_version: "v1",
        risk: { status: "MEDIUM_RISK", score: 35 },
        mint_extensions: { ...SAMPLE_MINT_EXTENSIONS, flags: ["permanent_delegate", "transfer_hook"] },
      },
    }),
  );
  assert.equal(result.isError, false);
  const text = result.content[0].text;
  assert.match(text, /^Token-2022 extensions \(informational, not scored\): permanent_delegate, transfer_hook\n/);
  const body = parseToolJson(text);
  assert.deepEqual(body.mint_extensions.flags, ["permanent_delegate", "transfer_hook"]);
  assert.equal(body.facts, undefined);
}

// /api/check may also surface the object only at facts.mint.extensions
{
  const result = await callTool(
    "curvecheck_token_risk",
    { mint: SAMPLE_MINT },
    async () => ({
      ok: true,
      status: 200,
      body: {
        mint: SAMPLE_MINT,
        risk_score: 25,
        facts: { mint: { extensions: { ...SAMPLE_MINT_EXTENSIONS, flags: [] } } },
      },
    }),
  );
  assert.equal(result.isError, false);
  const text = result.content[0].text;
  assert.match(text, /^Token-2022 extensions \(informational, not scored\): none\n/);
  const body = parseToolJson(text);
  assert.equal(body.mint_extensions, undefined);
  assert.deepEqual(body.facts.mint.extensions.flags, []);
}

// Older API versions may omit mint_extensions: succeed and do not invent fields
{
  const result = await callTool(
    "curvecheck_token_risk",
    { mint: SAMPLE_MINT },
    async () => ({
      ok: true,
      status: 200,
      body: {
        mint: SAMPLE_MINT,
        risk_score: 25,
        facts: { mint: { program: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", decimals: 6 } },
      },
    }),
  );
  assert.equal(result.isError, false);
  const text = result.content[0].text;
  assert.equal(text.includes("Token-2022 extensions"), false);
  const body = parseToolJson(text);
  assert.equal(body.mint_extensions, undefined);
  assert.equal(body.facts.mint.extensions, undefined);
  assert.equal(body.risk_score, 25);
}

// Regression test: running via an npx-style symlink must start stdio JSON-RPC loop
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "curvecheck-mcp-test-"));
try {
  const linkPath = path.join(tmpDir, "curvecheck-mcp");
  fs.symlinkSync(path.resolve("./bin/curvecheck-mcp.mjs"), linkPath);
  const out = execFileSync(process.execPath, [linkPath], {
    input: '{"jsonrpc":"2.0","id":1,"method":"initialize"}\n{"jsonrpc":"2.0","id":2,"method":"tools/list"}\n',
    encoding: "utf8",
  });
  const lines = out.trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].result.serverInfo.version, "0.1.2");
  assert.equal(lines[1].result.tools.length, TOOLS.length);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

// Batch tool requires a key and POSTs to the keyed batch endpoint
{
  const prev = process.env.CURVECHECK_API_KEY;
  delete process.env.CURVECHECK_API_KEY;
  try {
    let called = false;
    const missing = await callTool(
      "curvecheck_token_risk_batch",
      { mints: [SAMPLE_MINT] },
      async () => {
        called = true;
        return { ok: true, status: 200, body: {} };
      },
    );
    assert.equal(missing.isError, true);
    assert.equal(called, false);
    assert.match(missing.content[0].text, /CURVECHECK_API_KEY/);
  } finally {
    if (prev == null) delete process.env.CURVECHECK_API_KEY;
    else process.env.CURVECHECK_API_KEY = prev;
  }
}

{
  const prev = process.env.CURVECHECK_API_KEY;
  process.env.CURVECHECK_API_KEY = "cc_free_test_key";
  try {
    const seen = [];
    const result = await callTool(
      "curvecheck_token_risk_batch",
      { mints: [SAMPLE_MINT, SAMPLE_MINT], fresh: true },
      async (url, useAuth, options = {}) => {
        seen.push({ url, useAuth, options });
        return {
          ok: true,
          status: 200,
          body: {
            api_version: "v1",
            results: [{ mint: SAMPLE_MINT, status: "cached", result: { mint_extensions: SAMPLE_MINT_EXTENSIONS } }],
          },
        };
      },
    );
    assert.equal(result.isError, false);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].useAuth, true);
    assert.match(seen[0].url, /\/api\/v1\/tokens\/risk\/batch$/);
    assert.equal(seen[0].options.method, "POST");
    assert.deepEqual(seen[0].options.body, { mints: [SAMPLE_MINT, SAMPLE_MINT], fresh: true });
    assert.equal(seen[0].options.timeoutMs, DEFAULT_BATCH_TIMEOUT_MS);
    assert.equal(seen[0].options.overallTimeoutMs, DEFAULT_BATCH_TIMEOUT_MS);
    assert.equal(DEFAULT_BATCH_TIMEOUT_MS, 35000);
    const body = parseToolJson(result.content[0].text);
    assert.equal(body.results[0].status, "cached");
  } finally {
    if (prev == null) delete process.env.CURVECHECK_API_KEY;
    else process.env.CURVECHECK_API_KEY = prev;
  }
}

{
  const prev = process.env.CURVECHECK_API_KEY;
  process.env.CURVECHECK_API_KEY = "cc_free_test_key";
  try {
    const empty = await callTool("curvecheck_token_risk_batch", { mints: [] }, async () => {
      throw new Error("batch tool should reject an empty mints list before the network call");
    });
    assert.equal(empty.isError, true);
    assert.match(empty.content[0].text, /non-empty array/);
  } finally {
    if (prev == null) delete process.env.CURVECHECK_API_KEY;
    else process.env.CURVECHECK_API_KEY = prev;
  }
}

{
  const prevKey = process.env.CURVECHECK_API_KEY;
  process.env.CURVECHECK_API_KEY = "cc_free_test_key";
  try {
    await withServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => {
        raw += chunk;
      });
      req.on("end", () => {
        assert.equal(req.method, "POST");
        assert.equal(req.url, "/api/v1/tokens/risk/batch");
        assert.equal(req.headers.authorization, "Bearer cc_free_test_key");
        assert.deepEqual(JSON.parse(raw), { mints: [SAMPLE_MINT], fresh: false });
        json(res, 200, { api_version: "v1", results: [{ mint: SAMPLE_MINT, status: "live" }] });
      });
    }, async (base) => {
      const prevBase = process.env.CURVECHECK_BASE_URL;
      process.env.CURVECHECK_BASE_URL = base;
      try {
        const result = await callTool("curvecheck_token_risk_batch", { mints: [SAMPLE_MINT] });
        assert.equal(result.isError, false);
        const body = parseToolJson(result.content[0].text);
        assert.equal(body.results[0].status, "live");
      } finally {
        if (prevBase == null) delete process.env.CURVECHECK_BASE_URL;
        else process.env.CURVECHECK_BASE_URL = prevBase;
      }
    });
  } finally {
    if (prevKey == null) delete process.env.CURVECHECK_API_KEY;
    else process.env.CURVECHECK_API_KEY = prevKey;
  }
}

// Batch uses its own 35s timeout, so a short single-token timeout does not abort it
{
  const prevKey = process.env.CURVECHECK_API_KEY;
  const prevTimeout = process.env.CURVECHECK_TIMEOUT_MS;
  process.env.CURVECHECK_API_KEY = "cc_free_test_key";
  process.env.CURVECHECK_TIMEOUT_MS = "80";
  try {
    await withServer((_req, res) => {
      setTimeout(() => json(res, 200, { api_version: "v1", results: [{ mint: SAMPLE_MINT, status: "cached" }] }), 180);
    }, async (base) => {
      const prevBase = process.env.CURVECHECK_BASE_URL;
      process.env.CURVECHECK_BASE_URL = base;
      try {
        const started = Date.now();
        const result = await callTool("curvecheck_token_risk_batch", { mints: [SAMPLE_MINT] });
        const elapsed = Date.now() - started;
        assert.equal(result.isError, false);
        assert.ok(elapsed >= 150, `batch should wait past the 80ms single-token timeout, elapsed ${elapsed}ms`);
        const single = await fetchJson(`${base}/single`);
        assert.equal(single.ok, false);
        assert.equal(single.error_kind, "timeout");
        assert.equal(single.timeout_ms, 80);
      } finally {
        if (prevBase == null) delete process.env.CURVECHECK_BASE_URL;
        else process.env.CURVECHECK_BASE_URL = prevBase;
      }
    });
  } finally {
    if (prevKey == null) delete process.env.CURVECHECK_API_KEY;
    else process.env.CURVECHECK_API_KEY = prevKey;
    if (prevTimeout == null) delete process.env.CURVECHECK_TIMEOUT_MS;
    else process.env.CURVECHECK_TIMEOUT_MS = prevTimeout;
  }
}

// Batch 503 retry must stay inside the overall timeout bound
{
  const prevKey = process.env.CURVECHECK_API_KEY;
  process.env.CURVECHECK_API_KEY = "cc_free_test_key";
  let hits = 0;
  try {
  await withServer((_req, res) => {
    hits += 1;
    json(res, 503, { error: "busy", message: "try again" }, { "Retry-After": "2" });
  }, async (base) => {
    const started = Date.now();
    const res = await fetchJson(`${base}/api/v1/tokens/risk/batch`, true, {
      method: "POST",
      body: { mints: [SAMPLE_MINT], fresh: false },
      timeoutMs: DEFAULT_BATCH_TIMEOUT_MS,
      overallTimeoutMs: 250,
    });
    const elapsed = Date.now() - started;
    assert.equal(hits, 1);
    assert.equal(res.ok, false);
    assert.equal(res.status, 503);
    assert.equal(res.error_kind, "retry_exceeds_overall_timeout");
    assert.ok(elapsed < 1000, `retry wait should not run past the overall bound, elapsed ${elapsed}ms`);
    const text = formatApiError(res);
    assert.match(text, /batch timeout/);
    assert.match(text, /did not wait or retry/);
  });
  } finally {
    if (prevKey == null) delete process.env.CURVECHECK_API_KEY;
    else process.env.CURVECHECK_API_KEY = prevKey;
  }
}

// fresh is strict: only boolean true or the exact string "true" becomes true
{
  assert.equal(parseFreshFlag(true), true);
  assert.equal(parseFreshFlag("true"), true);
  assert.equal(parseFreshFlag(false), false);
  assert.equal(parseFreshFlag("false"), false);
  assert.equal(parseFreshFlag("TRUE"), false);
  assert.equal(parseFreshFlag(1), false);
  assert.equal(parseFreshFlag(undefined), false);

  const prev = process.env.CURVECHECK_API_KEY;
  process.env.CURVECHECK_API_KEY = "cc_free_test_key";
  try {
    const seen = [];
    await callTool(
      "curvecheck_token_risk_batch",
      { mints: [SAMPLE_MINT], fresh: "false" },
      async (_url, _useAuth, options = {}) => {
        seen.push(options.body);
        return { ok: true, status: 200, body: { results: [] } };
      },
    );
    assert.deepEqual(seen, [{ mints: [SAMPLE_MINT], fresh: false }]);
    await callTool(
      "curvecheck_token_risk_batch",
      { mints: [SAMPLE_MINT], fresh: "true" },
      async (_url, _useAuth, options = {}) => {
        seen.push(options.body);
        return { ok: true, status: 200, body: { results: [] } };
      },
    );
    assert.deepEqual(seen[1], { mints: [SAMPLE_MINT], fresh: true });
  } finally {
    if (prev == null) delete process.env.CURVECHECK_API_KEY;
    else process.env.CURVECHECK_API_KEY = prev;
  }
}

// 404 from the batch endpoint is reported clearly
{
  const prev = process.env.CURVECHECK_API_KEY;
  process.env.CURVECHECK_API_KEY = "cc_free_test_key";
  try {
    const result = await callTool(
      "curvecheck_token_risk_batch",
      { mints: [SAMPLE_MINT] },
      async () => ({ ok: false, status: 404, body: { error: { code: "not_found", message: "unknown endpoint" } } }),
    );
    assert.equal(result.isError, true);
    assert.equal(result.content[0].text, "batch endpoint not available on this server yet");
  } finally {
    if (prev == null) delete process.env.CURVECHECK_API_KEY;
    else process.env.CURVECHECK_API_KEY = prev;
  }
}

console.log("curvecheck-mcp offline tests PASSED");
