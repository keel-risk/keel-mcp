import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import type { SignalEvent } from '../api/atom.js';
import type { KeelApi } from '../api/client.js';
import { formatAssetId, normalizeAssetId } from '../domain/asset-id.js';
import { headerProvenance, provenanceLine } from '../format/provenance.js';
import { guard, ok, READ_ONLY } from './result.js';

/** The text lists this many events; the structured result always carries all of them. */
const SHOWN = 40;

function eventLine(e: SignalEvent): string {
  const id = formatAssetId(e.asset);
  const later = `ledger ${e.later.ledgerSeq} (${e.later.ledgerClosedAt})`;
  if (e.kind === 'transition') {
    const earlier = e.earlier ? `${e.earlier.band} at ledger ${e.earlier.ledgerSeq} (${e.earlier.ledgerClosedAt})` : 'no earlier reading';
    return `${id}: ${e.earlier?.band ?? '?'} to ${e.later.band}, between ${earlier} and ${later}.`;
  }
  return `${id}: ${e.kind === 'collapse_entry' ? 'collapse entered' : 'collapse exit qualified'} at ${later}.`;
}

export function registerTransitions(server: McpServer, api: KeelApi) {
  server.registerTool(
    'get_band_transitions',
    {
      title: 'Band transitions and collapse events, as the public feed publishes them',
      description:
        'Every change of risk band between two consecutive readings of an asset over the last seven days ' +
        '(newest 200 at most), and collapse entries and exits where the API publishes them, newest first. ' +
        'Read from GET /feed.atom, the same events GET /stream pushes. Each transition is dated by its two ' +
        'readings: the change happened between them. Figures are returned exactly as the feed carries them. ' +
        'Give asset to narrow to one asset and kind to keep some kinds.',
      inputSchema: {
        asset: z.string().min(1).optional().describe('CODE:ISSUER or XLM. Omitted, every monitored asset.'),
        kind: z
          .array(z.enum(['transition', 'collapse_entry', 'collapse_exit']))
          .min(1)
          .optional()
          .describe('Keep only these kinds. Omitted, every kind.'),
      },
      annotations: { title: 'Band transitions and collapse events', ...READ_ONLY },
    },
    guard(async (args) => {
      const asset = args.asset === undefined ? undefined : normalizeAssetId(args.asset);
      const { data, provenance } = await api.feed({ asset, kind: args.kind });
      const events = data.events;

      const lines = [
        `${events.length} event(s) on the public feed${asset ? ` for ${asset}` : ''}` +
          `${args.kind ? `, kinds ${args.kind.join(', ')}` : ''}, newest first. Feed updated ${data.updated ?? 'never'}.`,
        ...events.slice(0, SHOWN).map(eventLine),
      ];
      if (events.length > SHOWN) lines.push(`${events.length - SHOWN} older event(s) are in the structured result.`);
      if (events.length === 0) lines.push('No band changed in the window the feed covers.');
      const block = headerProvenance(provenance, api.baseUrl, {
        methodologyVersion: events[0]?.methodologyVersion ?? provenance.methodologyVersion,
      });
      lines.push(provenanceLine(block));

      return ok(lines.join('\n'), { updated: data.updated, events, provenance: block });
    }),
  );
}
