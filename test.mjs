import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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
  assert.equal(lines[0].result.serverInfo.version, "0.1.1");
  assert.equal(lines[1].result.tools.length, TOOLS.length);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log("curvecheck-mcp offline tests PASSED (5/5)");
