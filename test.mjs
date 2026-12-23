import assert from "node:assert/strict";
import { handleRpc, TOOLS } from "./bin/curvecheck-mcp.mjs";

const SAMPLE_MINT = "So11111111111111111111111111111111111111112";

const init = await handleRpc({ jsonrpc: "2.0", id: 1, method: "initialize" });
assert.equal(init.result.serverInfo.name, "curvecheck-mcp");

const list = await handleRpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
assert.equal(list.result.tools.length, TOOLS.length);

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
const parsed = JSON.parse(good.result.content[0].text);
assert.equal(parsed.risk.status, "LOW_RISK");
assert.ok(parsed.url.includes(SAMPLE_MINT));

console.log("curvecheck-mcp offline tests PASSED (4/4)");
