import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { type CollapseEvent, type KeelApi, KeelApiError } from '../api/client.js';
import { normalizeAssetId } from '../domain/asset-id.js';
import { headerProvenance, provenanceLine } from '../format/provenance.js';
import { guard, ok, READ_ONLY } from './result.js';
import { assetId, quote } from './schemas.js';

function bracket(after: number | null, afterAt: string | null, at: number, atAt: string): string {
  return after === null
    ? `at ledger ${at} (${atAt}), with no reading before it`
    : `after ledger ${after} (${afterAt}) and by ledger ${at} (${atAt})`;
}

function eventLine(e: CollapseEvent, i: number): string {
  const entry = `entered ${bracket(e.entry.afterLedgerSeq, e.entry.afterLedgerClosedAt, e.entry.atLedgerSeq, e.entry.atLedgerClosedAt)}`;
  const start = e.openAtStart ? ' Open at the start of Keel\'s history: the collapse may have begun earlier.' : '';
  const exit = e.exit
    ? ` Left ${bracket(e.exit.afterLedgerSeq, e.exit.afterLedgerClosedAt, e.exit.atLedgerSeq, e.exit.atLedgerClosedAt)}; ` +
      `known to have ended at ledger ${e.exitQualifiedLedgerSeq} (${e.exitQualifiedLedgerClosedAt}).`
    : ' Still ongoing at the last stored reading.';
  const gap =
    e.longestGapSeconds === null
      ? ''
      : ` Longest interval inside: ${e.longestGapSeconds} s${e.longGap ? ', a long gap, so the state inside it is unknown' : ''}.`;
  return `${i + 1}. ${entry}.${start}${exit}${gap}`;
}

export function registerCollapse(server: McpServer, api: KeelApi) {
  server.registerTool(
    'get_collapse_events',
    {
      title: 'Collapse events of a Stellar asset',
      description:
        'When an asset entered and left a collapsed state (band CRITICAL), as dated brackets: the change happened ' +
        'after one ledger and by another, never at a single instant. An event opens on one CRITICAL reading and ' +
        'closes only after at least 4 clean readings spanning at least 1 hour (DEC-030, ' +
        'docs/methodology/13-collapse-timeline.md). Events are computed over the whole stored series. Give from ' +
        'and to (ledger sequences, at most 90 days apart) for the events overlapping a window, or omit both for ' +
        'those overlapping the newest 2000 stored readings (about three weeks at the 15 minute scan). Figures are returned exactly as GET /history sends them.',
      inputSchema: {
        assetId,
        quote,
        from: z.number().int().min(1).optional().describe('First ledger, inclusive. Requires to.'),
        to: z.number().int().min(1).optional().describe('Last ledger, inclusive. Requires from.'),
      },
      annotations: { title: 'Collapse events of a Stellar asset', ...READ_ONLY },
    },
    guard(async (args) => {
      if ((args.from === undefined) !== (args.to === undefined)) {
        throw new Error('Give both from and to for a window, or neither for the newest stored readings.');
      }
      const id = normalizeAssetId(args.assetId);
      // The points are not needed, but the window the events are tested against is the one
      // the request names, or the range of the rows returned when it names none. So a
      // windowed call asks for one point, and a windowless one for the API's default 2000.
      // Not its maximum of 5000, which is 2.9 MB uncompressed for USTRY and buys no events
      // the dashboard's 2000 does not. One request for 5000 took 41.6 s on production at
      // 07:26 UTC on 3 December 2026; four repeats three hours later took 1.4 to 4.3 s at
      // 2000, 3000 and 5000, so it was an outlier rather than the endpoint's speed.
      const windowed = args.from !== undefined;
      const { data, provenance } = await api.history(id, {
        quote: args.quote,
        from: args.from,
        to: args.to,
        resolution: 'day',
        limit: windowed ? 1 : 2000,
      });

      // A deployment older than contract 1.14.0 answers /history without the two members.
      // That is "this API does not serve markers", never "no collapse".
      if (!Array.isArray(data.collapseEvents) || !data.collapseRule) {
        throw new KeelApiError(
          200,
          'UNEXPECTED_RESPONSE',
          `The Keel API at ${api.baseUrl} does not serve collapse markers: its /history carries no collapseEvents ` +
            '(contract 1.14.0 added them). It is an older deployment; this is not evidence that no collapse occurred.',
        );
      }
      const events = data.collapseEvents;
      const rule = data.collapseRule;
      const lines = [
        `${id}: ${events.length} collapse event(s) overlapping ledgers ${data.from} to ${data.to}` +
          (windowed ? '' : ' (the newest stored readings)') +
          `, source ${data.dataSource}.`,
        `Rule: an event closes after at least ${rule.minCleanReadings} non-CRITICAL readings spanning at least ` +
          `${rule.minCleanSpanSeconds} s; an interval over ${rule.longGapSeconds} s is a long gap (${rule.definition}). ` +
          'These constants are chosen, not calibrated.',
        ...events.map(eventLine),
      ];
      if (events.length === 0) lines.push('No collapse event overlaps this range.');
      const block = headerProvenance(provenance, api.baseUrl, {
        methodologyVersion: data.methodologyVersion,
        dataSource: data.dataSource,
      });
      lines.push(provenanceLine(block));

      return ok(lines.join('\n'), {
        assetId: id,
        from: data.from,
        to: data.to,
        dataSource: data.dataSource,
        methodologyVersion: data.methodologyVersion,
        collapseRule: rule,
        collapseEvents: events,
        provenance: block,
      });
    }),
  );
}
