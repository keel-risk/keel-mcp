import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import { createKeelApi, type KeelApi, type KeelApiOptions } from './api/client.js';
import { registerPrompts } from './prompts.js';
import { registerResources } from './resources.js';
import { runBlendAudit } from './blend/run.js';
import { registerAssetRisk } from './tools/asset-risk.js';
import { registerBlendAudit, type BlendAuditRunner } from './tools/blend-audit.js';
import { registerCollapse } from './tools/collapse.js';
import { registerCollateral } from './tools/collateral.js';
import { registerCompare } from './tools/compare.js';
import { registerExposures } from './tools/exposures.js';
import { registerFindAsset } from './tools/find-asset.js';
import { registerHistory } from './tools/history.js';
import { registerListAssets } from './tools/list-assets.js';
import { registerMethodology } from './tools/methodology.js';
import { registerStatus } from './tools/status.js';
import { registerTradeDepth } from './tools/trade-depth.js';
import { registerTransitions } from './tools/transitions.js';

export const SERVER_NAME = 'keel';
export const SERVER_VERSION = '0.3.0';
export const SERVER_ICONS = [
  { src: 'https://keels.app/favicon.svg', mimeType: 'image/svg+xml', sizes: ['any'] },
  { src: 'https://keels.app/icon-512.png', mimeType: 'image/png', sizes: ['512x512'] },
];

const INSTRUCTIONS = `Keel measures the executable liquidity behind Stellar asset prices: how much volume the SDEX order book and AMM pools can absorb at +/-2%, 5% and 10%, and the largest collateral position that liquidity can safely support.

Use it to judge an asset as lending collateral (check_collateral_size), to see what Blend v2 pools hold of each asset beside Keel's capacity (get_exposures), to see when an asset entered and left a collapsed state (get_collapse_events), to read the band changes the public feed publishes (get_band_transitions), to audit a Blend lending pool's caps against Stellar liquidity (audit_blend_pool), to size a trade (estimate_trade_depth), to screen assets (list_assets, compare_assets), and to look back at a ledger (get_asset_risk with ledger, get_risk_history).

Rules for answers built on these tools:
- An asset is CODE:ISSUER, never a bare ticker. Resolve codes with find_asset and ask when several issuers match.
- Quote the provenance (ledger sequence and methodology version) with every number.
- A flag listed as not evaluated is unchecked, not clear. A partial band is a floor.
- A null figure is unknown, never zero and never safe; give the reason Keel supplies.
- Thresholds are chosen, not calibrated. This is a liquidity reading, not a credit or investment decision.
- Keel is read-only. It never signs or submits transactions and publishes no price feed.`;

export interface KeelMcpOptions extends KeelApiOptions {
  api?: KeelApi;
  /** Soroban RPC used to read Blend pools. Defaults to a public mainnet endpoint. */
  sorobanRpcUrl?: string;
  /** Injection point for tests: replaces the on-chain Blend audit. */
  blendAudit?: BlendAuditRunner;
}

export function createKeelMcpServer(options: KeelMcpOptions = {}) {
  const api = options.api ?? createKeelApi(options);
  const server = new McpServer(
    { name: SERVER_NAME, title: 'Keel', version: SERVER_VERSION, websiteUrl: 'https://keels.app', icons: SERVER_ICONS },
    { instructions: INSTRUCTIONS },
  );

  registerStatus(server, api);
  registerListAssets(server, api);
  registerFindAsset(server, api);
  registerAssetRisk(server, api);
  registerCollateral(server, api);
  registerTradeDepth(server, api);
  registerHistory(server, api);
  registerCompare(server, api);
  registerMethodology(server, api);
  registerExposures(server, api);
  registerCollapse(server, api);
  registerTransitions(server, api);
  registerBlendAudit(
    server,
    options.blendAudit ??
      ((poolIds, { withOraclePrices }) =>
        runBlendAudit(api, poolIds, {
          rpcUrl: options.sorobanRpcUrl,
          timeoutMs: options.timeoutMs,
          withOraclePrices,
        })),
  );
  registerResources(server, api, options.fetch);
  registerPrompts(server);

  return server;
}
