# curvecheck-mcp

Listed in the Official MCP Registry as `io.github.asmol2331-pixel/curvecheck-mcp`.

Zero-dependency **Model Context Protocol (MCP)** server for [CurveCheck](https://curvecheck.net) — explainable Solana & pump.fun token risk intelligence.

## Why CurveCheck for AI Agents?

- **No false "safe" zero scores:** Separates Risk Score (`0–100`), Confidence (`cc-confidence-1.1`), and Data Coverage (`cc-coverage-1.0`). When core on-chain inputs are missing, CurveCheck returns `INSUFFICIENT_DATA` (`score: null`) instead of `0`.
- **12 transparent on-chain signals:** Mint/freeze authorities, owner-aggregated top-10 concentration (excluding bonding curve & AMM vaults), creation-slot buyers, first-3-slots share, creator holdings, and liquidity.
- **Verified vs. Inferred Risk Changes:** Distinguishes transaction-verified creator/holder moves from snapshot deltas.

> **Disclosure:** CurveCheck scores (`cc-risk-2.0.0`) are rule-based structural indicators, not calibrated probabilities or financial advice.

## Setup (Cursor, Claude Desktop, Windsurf, Cline)

Get a free Bearer API key at [https://curvecheck.net/account?tab=api](https://curvecheck.net/account?tab=api) (`500 req/day`, `25 live checks/day`, `1 webhook`).

```json
{
  "mcpServers": {
    "curvecheck": {
      "command": "npx",
      "args": ["-y", "curvecheck-mcp"],
      "env": {
        "CURVECHECK_API_KEY": "cc_free_..."
      }
    }
  }
}
```

> Zero external dependencies, requires Node.js >= 18. Also runnable directly from GitHub via `npx -y github:asmol2331-pixel/curvecheck-mcp`.

## Available Tools

| Tool | Endpoint | Auth |
|---|---|---|
| `curvecheck_token_risk` | `GET /api/v1/tokens/{mint}/risk` (falls back to `/api/check/{mint}` if no key set) | Optional (`CURVECHECK_API_KEY` recommended) |
| `curvecheck_token_events` | `GET /api/v1/tokens/{mint}/events` | Requires `CURVECHECK_API_KEY` |
| `curvecheck_api_usage` | `GET /api/v1/usage` | Requires `CURVECHECK_API_KEY` |

Full API docs & OpenAPI 3.1.0 spec: `https://curvecheck.net/api` · `https://curvecheck.net/api/v1/openapi.json`

## CurveCheck APIs

CurveCheck has two HTTP APIs:

- **Public API (no key):** `GET https://curvecheck.net/api/check/{mint}` returns the free check as JSON.
- **B2B API v1 (Bearer key):** `/api/v1/...` endpoints. Send the key as `Authorization: Bearer <key>` from server-side code. Keys are created at https://curvecheck.net/account?tab=api.

`curvecheck_token_risk` uses the B2B endpoint when `CURVECHECK_API_KEY` is set and falls back to the public endpoint when it is not. `curvecheck_token_events` and `curvecheck_api_usage` need a key.

Docs: https://curvecheck.net/api · OpenAPI: https://curvecheck.net/api/v1/openapi.json · Pricing: https://curvecheck.net/pricing

## MCP Directory & Inspector

[![asmol2331-pixel/curvecheck-mcp MCP server](https://glama.ai/mcp/servers/asmol2331-pixel/curvecheck-mcp/badges/score.svg)](https://glama.ai/mcp/servers/asmol2331-pixel/curvecheck-mcp)
[![M8ven Score](https://m8ven.ai/badge/mcp/asmol2331-pixel-curvecheck-mcp-epf7n6?v=102005b483084c18168ee6346522c46c)](https://m8ven.ai/mcp/asmol2331-pixel-curvecheck-mcp-epf7n6?s=readme)

You can browse `curvecheck-mcp` tools, check its inspection score, and test it online in the [Glama MCP Server Directory](https://glama.ai/mcp/servers/asmol2331-pixel/curvecheck-mcp) and [MCP Inspector](https://glama.ai/mcp/inspector).
