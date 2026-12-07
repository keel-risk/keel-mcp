# keel-mcp

[![npm](https://img.shields.io/npm/v/@keel-official/mcp)](https://www.npmjs.com/package/@keel-official/mcp)
[![MCP Registry](https://img.shields.io/badge/MCP%20Registry-io.github.Keel--Official%2Fkeel--mcp-blue)](https://registry.modelcontextprotocol.io/v0/servers?search=keel-mcp)

A [Model Context Protocol](https://modelcontextprotocol.io) server for **Keel**, the liquidity
risk engine for Stellar. It lets an AI agent (Claude Desktop, Claude Code, Cursor, or any MCP
client) answer questions like these with Keel's own numbers:

- *"Is USTRY safe as collateral for a 500,000 USDC loan?"*
- *"How much AQUA can I sell before the price drops more than 5%?"*
- *"Which monitored assets are CRITICAL right now, and why?"*
- *"What did Keel see at ledger 61340263, the Blend exploit?"*

An oracle answers *what is the price*. Keel answers *what volume can that price actually
support*: executable depth from the SDEX order book and AMM pools at +/-2%, 5% and 10%, and the
largest collateral position that liquidity can safely back. This server exposes those figures
to agents. It reads the public API at `https://api.keels.app/v1`; the dashboard is at
[keels.app](https://keels.app).

## Install

Requires Node.js 20 or newer.

**Claude Code**

```bash
claude mcp add keel -- npx -y @keel-official/mcp
```

**Claude Desktop** (`claude_desktop_config.json`) and **Cursor** (`.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "keel": {
      "command": "npx",
      "args": ["-y", "@keel-official/mcp"]
    }
  }
}
```

**From a checkout**, to run unreleased changes:

```bash
npm install && npm run build
claude mcp add keel -- node /absolute/path/to/keel-mcp/dist/index.js
```

### Configuration

| Variable | Default | Purpose |
|---|---|---|
| `KEEL_API_URL` | `https://api.keels.app/v1` | Point at another deployment, or at the contract mock (`http://localhost:4010`) |
| `KEEL_TIMEOUT_MS` | `15000` | Per request timeout, for the Keel API and for each Soroban RPC step of `audit_blend_pool` |
| `KEEL_CACHE_TTL_MS` | `60000` | Cache for the asset list and methodology. Scans run every 15 minutes |
| `KEEL_SOROBAN_RPC_URL` | `https://mainnet.sorobanrpc.com` | Soroban RPC used by `audit_blend_pool` to read Blend pools |

## Tools

Every tool is read-only and returns two things: a short text answer for the model, and the
exact figures as structured JSON. Every answer carries its **provenance**: ledger sequence,
ledger close time, data source, methodology version, and how far behind the latest ledger the
data is.

| Tool | Answers |
|---|---|
| `keel_status` | Is the engine healthy, which ledger was scanned last, how many assets are monitored |
| `list_assets` | Monitored assets with band, confidence, max safe collateral and flags. Filter by `band` or `hasFlag` |
| `find_asset` | Resolves a code (`USDY`) to its `CODE:ISSUER` ids. Returns every issuer and picks none |
| `get_asset_risk` | The full reading for one asset, or a historical reconstruction with `ledger` |
| `check_collateral_size` | `within`, `exceeds` or `unknown` for a proposed collateral amount, the ratio, and which limit binds |
| `estimate_trade_depth` | Which measured rung (2%, 5%, 10%) absorbs a buy or sell size, or that it exceeds them all |
| `get_risk_history` | Band, depth and collateral over a ledger window or every stored reading of one source, with band changes |
| `compare_assets` | 2 to 10 assets side by side |
| `get_methodology` | Methodology version, every threshold, and the calibration note |
| `audit_blend_pool` | A Blend lending pool's collateral caps and current supply set beside Keel's safe size for each asset (see below) |
| `get_exposures` | Every Blend v2 reserve's supply and USDC value beside Keel's `C_max`, with the verdict `WITHIN`, `EXCEEDS`, `NO_EXPOSURE`, `UNKNOWN` or `EXPOSURE_UNPRICED`. Returns `GET /exposures` exactly as the API sends it; `asset` or `coverage` only filter the rows |
| `get_collapse_events` | When an asset entered and left a collapsed (`CRITICAL`) state, as dated brackets with the rule's constants (DEC-030, `13-collapse-timeline.md`). Returns `collapseEvents` and `collapseRule` of `GET /history` exactly as the API sends them, for a ledger window or the newest 2000 readings. Needs a Keel API at contract 1.14.0 or later, and says so rather than reporting no collapse |
| `get_band_transitions` | Every band change of the last seven days, newest first, as the public feed `GET /feed.atom` carries it (the same events `GET /stream` pushes). Each event is returned exactly as the feed's JSON content; `asset` and `kind` are passed to the API |

**Resources:** `keel://methodology` (JSON) and `keel://report/blend-february-2026`, the open
backtest report on the February 2026 Blend incident.

**Prompt:** `assess_collateral(assetId, amount, protocol?)` runs the tools in order and
asks for an answer that states the verdict, the binding limit, the band and its confidence,
every unevaluated flag, and the provenance.

## Blend Pool Cap Audit

**Two Blend tools, two rules.** `get_exposures` is the backend's comparison: it reads the API,
which applies `docs/methodology/12-exposure-comparison.md` and DEC-025 in keel-backend, and
returns those figures unchanged. `audit_blend_pool` reads the pool from Stellar itself and
applies the rule below, which predates DEC-025 and uses its own verdict names. When the two
disagree, `get_exposures` is the one the methodology stands behind.

`audit_blend_pool` (and `npm run audit:blend`, which writes a markdown and a JSON report to
`reports/`) reads a Blend V2 lending pool from Stellar: every reserve's collateral factor,
supply cap, total supplied and total borrowed, and the pool oracle's price. For each reserve
that can back a loan it converts the **supply cap** (what the pool is configured to accept)
and the **total supplied** (what it holds now) to USDC at Keel's executable price, and sets
both beside Keel's `maxSafeCollateral`.

Per reserve it answers `supplied_exceeds`, `cap_exceeds`, `within`, `unknown`,
`not_monitored` or `not_collateral` (collateral factor 0 or disabled), plus the gap between
the Blend oracle price and Keel's executable price.

Three things to know when reading it, and every report prints them:

1. Keel's safe size is defined for ONE collateral position. Reading a whole reserve against
   it is the natural reading for liquidations (they all sell into the same book) and a
   conservative one for manipulation (an attacker controls one position).
2. Keel measures liquidity **on Stellar** only. XLM, with deep centralized-exchange markets,
   reads as far riskier here than its whole market is. "Exceeds" means "exceeds what Stellar
   itself can absorb", which is what an on-chain liquidation depends on.
3. It is a comparison with published figures, not a recommended cap. Keel computes no cap of
   its own.

Known pools: `YieldBlox` and `Fixed` (Blend V2 mainnet). Any other pool can be passed by
contract id.

## Example

> **You:** Is USTRY safe as collateral for a 500,000 USDC loan on Blend?
>
> **Agent** *(calls `find_asset`, `get_asset_risk`, `check_collateral_size`)*: No.
> 500,000 USDC is 7.23x Keel's recommended maximum of 69,120.49 USDC for
> `USTRY:GCRY...MYWC`. The binding limit is manipulation: pushing the price to the critical
> level through the order book caps the size well below the liquidation limit (133,252.90).
> USTRY is in band HIGH with partial confidence, so the band is a floor: HOLDER_CONCENTRATION_EXTREME
> fired (the largest holder has 91.46%), and NO_GENUINE_TRADE_30D, NO_GENUINE_TRADE_7D and
> WASH_TRADE_SUSPECTED could not be evaluated. Ledger 64657818, methodology 1.0.8-draft.
> Keel's thresholds are chosen, not calibrated.

*(Figures from the live API on 28 September 2026. Yours will differ.)*

## How it keeps answers honest

These rules come from Keel's engine and are enforced here as well:

1. **An asset is `CODE:ISSUER`, never a ticker.** Several issuers publish `USDY`. `find_asset`
   returns all of them and the agent is told to ask.
2. **Provenance on every answer.** Ledger and methodology version travel with every number,
   so anything an agent says can be checked against the API.
3. **Unknown is not safe.** A figure the engine could not compute is reported with the reason
   Keel gives, never as zero. `check_collateral_size` answers `unknown` rather than guessing.
4. **Unevaluated is not clear.** Flags that could not be checked are listed as such, and a
   `partial` band is described as a floor.
5. **No new methodology.** The server compares an amount with figures the engine published.
   `estimate_trade_depth` gives a bracket between measured rungs, not an interpolated point,
   because the methodology defines no interpolation.
6. **Exact decimals.** Every monetary comparison uses `decimal.js`, never floating point.

## What this server will never do

- Sign or submit a transaction, or hold a key. Keel is permanently read-only. The Keel API is
  read with GET only, and the test suite fails if `src/` issues anything else. Blend pools are
  read through Soroban RPC with `getLedgerEntries`, and oracle prices with `simulateTransaction`
  on an unsigned, never-submitted transaction, which is how a Soroban contract is read.
- Publish a price feed or act as an oracle.
- Send alerts, webhooks or notifications.
- Make a credit or investment decision. It reports liquidity; the lender decides.

## Development

```bash
npm install
npm run typecheck
npm test
npm run build
npm run inspect          # MCP Inspector against the built server
```

The API types in `src/api/schema.d.ts` are generated from `openapi/keel-openapi.yaml`, a copy of
the contract in [keel-backend](https://github.com/keel-risk/keel-backend). Refresh both with
`npm run sync:contract` (it expects `../keel-backend`, or pass a path). A test fails when the
copied contract's version differs from `keel.contractVersion` in `package.json`, so drift is
visible rather than silent.

## Recording a session

`npm run record:session -- --out DIR` runs the built server over stdio, as an agent does, with
`KEEL_API_URL` pointed at a recording proxy that forwards to the public API and keeps every body
it relays. It calls `get_exposures`, `get_collapse_events` and `get_band_transitions`, and checks
each tool's figures against the bytes of the response that tool read, by SHA-256. `--server
"npx -y @keel-official/mcp@0.3.0"` runs the published package instead of `dist/`; `--asset`,
`--from` and `--to` choose the collapse window. It writes the JSON-RPC session, every API body,
every tool result and a `REPORT.md`, and exits 1 if any figure differs or any call fails. The
JSON endpoints are indented by the API, so a JSON member is compared in that layout; see the
header of `scripts/record-session.ts`.

To test the published package, run the script from a directory outside this checkout. Inside
it, `npx` resolves `@keel-official/mcp@<version>` to the checkout itself, whose name and version
are the same, and the server fails to start with `keel-mcp: command not found`:

```bash
mkdir -p /tmp/keel-session && cd /tmp/keel-session
<keel-mcp>/node_modules/.bin/tsx <keel-mcp>/scripts/record-session.ts \
  --out <dir> --server "npx -y @keel-official/mcp@0.3.0"
```

The production session of 7 December 2026 was recorded this way
(keel-backend `docs/evidences/2026-12-07-agent-session-production/`).

`npm run record:agent -- --out DIR` does the same with a language model choosing the calls. It
runs `claude -p` (Claude Code in print mode, which must be installed and signed in) with this
server as its only MCP server and no built-in tools, asks it the question in
`scripts/record-agent-session.ts` (or `--prompt-file`), and taps the server's stdio with
`scripts/mcp-tap.mjs`, because the figures are in `structuredContent` and the host's transcript
holds only the prose. Each `get_exposures`, `get_collapse_events` and `get_band_transitions` call
is compared with the API body it read, by the same rules; ledger numbers in the model's answer
are looked up in the API bodies and reported. It writes the prompt, the host's transcript, every
MCP message, every API body and a `REPORT.md` with the answer. `--model` defaults to `opus`,
`--max-budget-usd` to 2. Keel-backend `docs/evidences/2026-12-07-agent-session-model/` is the
first such record.

## Releasing

Releases run in GitHub Actions (`.github/workflows/publish.yml`), which publishes the npm
package with provenance and then publishes `server.json` to the MCP Registry through GitHub
OIDC. The registry grants `io.github.Keel-Official/*` only to workflows in a repository owned by
Keel-Official, and this repository is `keel-risk/keel-mcp` since 1 December 2026, so the workflow
skips the registry steps here with a notice and publishes to npm only. The registry has never held
this server; publishing it needs either a rename of `mcpName` or a release from a Keel-Official
repository, and that is not decided yet.

1. Bump `version` in `package.json`, both `version` fields in `server.json`, and
   `SERVER_VERSION` in `src/server.ts`. A test fails if they disagree.
2. Commit, then `git tag vX.Y.Z && git push origin vX.Y.Z`.

The workflow needs a repository secret `NPM_TOKEN` (granular token, publish access to
`@keel-official`). Both publish steps skip a version that already exists, so a manual
**Run workflow** is always safe to repeat.

## License

MIT
