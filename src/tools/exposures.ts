import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import type { KeelApi } from '../api/client.js';
import { formatAssetId, normalizeAssetId } from '../domain/asset-id.js';
import { display } from '../domain/decimal.js';
import { headerProvenance, provenanceLine } from '../format/provenance.js';
import { guard, ok, READ_ONLY } from './result.js';

const CONTRACT = /^C[A-Z2-7]{55}$/;

// The client's own success type, not the generated ExposureResponse alias: openapi-fetch
// flattens the contract's allOf, and the two do not assign to each other.
type ExposureResponse = Awaited<ReturnType<KeelApi['exposures']>>['data'];
type ExposureRow = ExposureResponse['items'][number];
type Monitored = Extract<ExposureRow, { coverage: 'MONITORED' }>;

/**
 * Narrows the rows to one asset. A row is never edited: an agent's figures must be
 * the API's figures, so filtering is the only thing this tool does to the response.
 */
function select(data: ExposureResponse, asset: string | undefined, coverage: string | undefined): ExposureRow[] {
  let rows = data.items;
  if (coverage) rows = rows.filter((row) => row.coverage === coverage);
  if (asset === undefined) return rows;
  const wanted = asset.trim();
  if (CONTRACT.test(wanted)) return rows.filter((row) => row.contractAddress === wanted);
  const id = normalizeAssetId(wanted);
  return rows.filter((row) => row.coverage !== 'NOT_MONITORED' && formatAssetId(row.asset) === id);
}

function monitoredLine(row: Monitored): string {
  const head = `${formatAssetId(row.asset)} (contract ${row.contractAddress}): ${row.verdict}.`;
  const supply = `${display(row.suppliedUnits)} units supplied over ${row.pools.length} pool(s), an upper bound on collateral`;
  const ledgers =
    `Keel ledger ${row.keelLedgerSeq}, pool ledgers ${row.poolLedgerSeqMin} to ${row.poolLedgerSeqMax}, ` +
    `gap ${row.ledgerGap} ledger(s).`;
  const capacity = row.maxSafeCollateral === null ? 'no C_max' : `C_max ${display(row.maxSafeCollateral)} USDC`;
  const exposure = row.exposureUsdc === null ? 'exposure not priced' : `exposure ${display(row.exposureUsdc)} USDC`;
  const ratio = row.ratioA === null ? '' : ` ratioA ${row.ratioA}, binding term ${row.bindingTerm}.`;
  const zero = row.capacityIsZero ? ' Keel finds no safe capacity at all for this asset (C_max = 0).' : '';
  return `${head} ${supply}; ${exposure} against ${capacity}.${ratio}${zero} ${ledgers} Caveats: ${row.caveats.map((c) => c.code).join(', ')}.`;
}

export function registerExposures(server: McpServer, api: KeelApi) {
  server.registerTool(
    'get_exposures',
    {
      title: 'Blend lending exposure beside Keel capacity',
      description:
        'For every asset that is a reserve in a Blend v2 pool, what is supplied (total and per pool), its value in ' +
        'USDC, and, for an asset Keel monitors, the verdict of comparing that exposure with Keel\'s max safe ' +
        'collateral (C_max): WITHIN, EXCEEDS, NO_EXPOSURE, UNKNOWN or EXPOSURE_UNPRICED. Figures are returned ' +
        'exactly as GET /exposures sends them. Give asset (a reserve contract address, or CODE:ISSUER) to narrow ' +
        'to one asset, or coverage to keep one coverage class.',
      inputSchema: {
        asset: z
          .string()
          .min(1)
          .optional()
          .describe(
            'A reserve\'s Soroban contract address (C...), or a Keel asset id CODE:ISSUER or XLM. An asset Keel ' +
              'does not monitor can only be named by its contract address, because the API gives it no code.',
          ),
        coverage: z
          .enum(['MONITORED', 'QUOTE_ASSET', 'NOT_MONITORED'])
          .optional()
          .describe('Keep only rows of this coverage class (DEC-028).'),
      },
      annotations: { title: 'Blend lending exposure beside Keel capacity', ...READ_ONLY },
    },
    guard(async (args) => {
      const { data, provenance } = await api.exposures();
      const rows = select(data, args.asset, args.coverage);

      const counts = data.coverageCounts;
      const lines = [
        `Blend v2 reserves: ${counts.monitored} monitored, ${counts.quoteAsset} quote asset, ` +
          `${counts.notMonitored} not monitored by Keel. Supplied amounts are total supply, an upper bound on ` +
          `collateral (${data.suppliedBasis}). ratioA is shown to ${data.ratioDisplay.decimalPlaces} places, ` +
          `rounded ${data.ratioDisplay.rounding.toLowerCase()}; the verdict is decided on exact values, not on it.`,
      ];
      if (rows.length === 0) {
        lines.push(
          args.asset !== undefined
            ? `No Blend reserve matches ${args.asset}${args.coverage ? ` with coverage ${args.coverage}` : ''}.`
            : 'No rows match.',
        );
      }

      const notMonitored: string[] = [];
      for (const row of rows) {
        if (row.coverage === 'MONITORED') lines.push(monitoredLine(row));
        else if (row.coverage === 'QUOTE_ASSET') {
          lines.push(
            `${formatAssetId(row.asset)} (contract ${row.contractAddress}): the quote asset. ` +
              `${display(row.suppliedUnits)} units supplied over ${row.pools.length} pool(s). No verdict by ` +
              'definition: Keel measures every asset against it.',
          );
        } else notMonitored.push(row.contractAddress);
      }
      if (notMonitored.length) {
        lines.push(
          `Not monitored by Keel, so no comparison is made. That is neither safe nor zero exposure: ${notMonitored.join(', ')}.`,
        );
      }

      const caveats = new Map<string, string>();
      for (const row of rows) {
        if (row.coverage === 'MONITORED') for (const c of row.caveats) caveats.set(c.code, c.text);
      }
      if (caveats.size) {
        lines.push(
          'Caveats, to be quoted with any figure above: ' +
            [...caveats].map(([code, text]) => `${code}: ${text}`).join(' '),
        );
      }

      const block = headerProvenance(provenance, api.baseUrl, { methodologyVersion: data.methodologyVersion });
      lines.push(provenanceLine(block));

      const filtered = args.asset !== undefined || args.coverage !== undefined;
      return ok(lines.join('\n'), {
        exposures: filtered ? { ...data, items: rows } : data,
        filtered,
        provenance: block,
      });
    }),
  );
}
