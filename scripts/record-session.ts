// Records an MCP session against the Keel API and proves, byte for byte, that the
// figures the Deliverable 1, 2 and 3 tools return are the ones the API sent.
//
//   npm run record:session -- --out sessions/2026-12-04
//   npm run record:session -- --out DIR --server "npx -y @keel-official/mcp@0.3.0"
//     (run that one outside this checkout, see the README: inside it npx resolves the
//     package to the checkout itself and the server does not start)
//   npm run record:session -- --out DIR --asset CODE:ISSUER --from 65734606 --to 65769386
//
// How. The MCP server runs as a child process over stdio, exactly as an agent runs it,
// but with KEEL_API_URL pointed at a recording proxy on 127.0.0.1. The proxy forwards
// each request to the real API (default https://api.keels.app/v1) and keeps the body it
// relayed. So the comparison is against the bytes of the very response the tool read,
// not a second request made a moment later, which for a live endpoint could differ.
//
// What is compared, per tool:
//   get_exposures         structuredContent.exposures   == the whole /exposures body
//   get_collapse_events   collapseEvents, collapseRule  == those members of the /history body
//   get_band_transitions  each events[i]                == the JSON in the feed's i-th <content>
// The API side is always the raw bytes it sent, trailing newline removed. The tool side is
// the structured member rendered in the API's own layout: the JSON endpoints write through
// one encoder indented by two spaces (keel-backend internal/api/api.go, writeJSON), so a
// /exposures body is JSON.stringify(value, null, 2), and a top level /history member is
// that with every line after the first indented two more spaces. The feed's <content> is
// compact JSON, compared as JSON.stringify. Field order, number text and every value carry
// through unchanged, so any edit, reordering or rewritten number shows as a mismatch; only
// the whitespace between tokens is the API's layout rather than the tool's. Both sides are
// hashed with SHA-256 and the report lists both hashes.
//
// Writes, under --out:
//   session.jsonl   every JSON-RPC message in both directions, timestamped
//   api/NN.body     every body the API sent, verbatim, and api/index.json describing them
//   tools/NN-<tool>.json   every tool result in full
//   report.json, REPORT.md the comparison
// Exits 1 if any comparison fails or any tool call errors, so a failed run cannot be
// mistaken for evidence.
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';

import { DEFAULT_API_URL } from '../src/api/client.js';
import { type Check, compareCollapse, compareExposures, compareTransitions, stamp, startRecordingProxy } from './recording.js';

const USTRY = 'USTRY:GCRYUGD5NVARGXT56XEZI5CIFCQETYHAPQQTHO2O3IQZTHDH4LATMYWC';

function option(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

const outDir = option('out');
if (!outDir) {
  process.stderr.write('usage: record-session --out DIR [--api URL] [--server CMD] [--asset ID] [--from N --to N]\n');
  process.exit(2);
}
const upstream = (option('api', process.env.KEEL_API_URL || DEFAULT_API_URL) as string).replace(/\/+$/, '');
const serverCmd = (option('server', `${process.execPath} dist/index.js`) as string).split(' ').filter(Boolean);
const asset = option('asset', USTRY) as string;
const from = option('from');
const to = option('to');
if ((from === undefined) !== (to === undefined)) {
  process.stderr.write('give both --from and --to, or neither\n');
  process.exit(2);
}

mkdirSync(join(outDir, 'api'), { recursive: true });
mkdirSync(join(outDir, 'tools'), { recursive: true });

// ---- the recording proxy -------------------------------------------------------------

const proxy = await startRecordingProxy(upstream, outDir);
const exchanges = proxy.exchanges;
const proxyUrl = proxy.url;

// ---- the MCP session -----------------------------------------------------------------

const session: string[] = [];
const transport = new StdioClientTransport({
  command: serverCmd[0]!,
  args: serverCmd.slice(1),
  env: { ...(process.env as Record<string, string>), KEEL_API_URL: proxyUrl, KEEL_TIMEOUT_MS: '60000' },
  stderr: 'inherit',
});
const send = transport.send.bind(transport);
transport.send = (message: JSONRPCMessage) => {
  session.push(JSON.stringify({ at: stamp(), dir: 'client->server', message }));
  return send(message);
};
let onmessage: ((message: JSONRPCMessage) => void) | undefined;
Object.defineProperty(transport, 'onmessage', {
  get: () => onmessage,
  set: (handler: (message: JSONRPCMessage) => void) => {
    onmessage = (message) => {
      session.push(JSON.stringify({ at: stamp(), dir: 'server->client', message }));
      handler(message);
    };
  },
});

const client = new Client({ name: 'keel-record-session', version: '1.0.0' });
await client.connect(transport);
const serverInfo = client.getServerVersion();

interface CallRecord {
  n: number;
  tool: string;
  args: Record<string, unknown>;
  isError: boolean;
  apiExchanges: number[];
  checks: Check[];
}
const calls: CallRecord[] = [];

async function callTool(tool: string, args: Record<string, unknown>) {
  const before = exchanges.length;
  const result = await client.callTool({ name: tool, arguments: args });
  const n = calls.length + 1;
  writeFileSync(join(outDir!, 'tools', `${String(n).padStart(2, '0')}-${tool}.json`), `${JSON.stringify(result, null, 2)}\n`);
  const used = exchanges.slice(before);
  const record: CallRecord = { n, tool, args, isError: Boolean(result.isError), apiExchanges: used.map((e) => e.n), checks: [] };
  calls.push(record);
  return { result, sc: (result.structuredContent ?? {}) as Record<string, any>, record, used };
}

// D1: the exposures, unfiltered, so the tool's member is the whole body.
{
  const { sc, record, used } = await callTool('get_exposures', {});
  const body = used.at(-1)?.body ?? '';
  if (!record.isError) record.checks.push(...compareExposures(sc, body));
}

// D2: the collapse events, in a window when one is given, and over the newest readings.
for (const window of from !== undefined ? [{ from: Number(from), to: Number(to) }, {}] : [{}]) {
  const { sc, record, used } = await callTool('get_collapse_events', { assetId: asset, ...window });
  const body = used.at(-1)?.body ?? '';
  if (!record.isError) record.checks.push(...compareCollapse(sc, body));
}

// D3: the feed, for the asset and for every asset.
for (const args of [{ asset }, {}]) {
  const { sc, record, used } = await callTool('get_band_transitions', args);
  const body = used.at(-1)?.body ?? '';
  if (!record.isError) record.checks.push(...compareTransitions(sc, body));
}

await client.close();
proxy.close();

// ---- the report ----------------------------------------------------------------------

const failed = calls.some((c) => c.isError || c.checks.length === 0 || c.checks.some((k) => !k.match));
const git = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim() || null;
const report = {
  recordedAt: stamp(),
  api: upstream,
  server: { command: serverCmd.join(' '), name: serverInfo?.name, version: serverInfo?.version, repositoryHead: git },
  asset,
  window: from !== undefined ? { from: Number(from), to: Number(to) } : null,
  result: failed ? 'FAIL' : 'PASS',
  calls,
  api_exchanges: exchanges.map(({ body: _body, ...e }) => e),
};
writeFileSync(join(outDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
writeFileSync(join(outDir, 'api', 'index.json'), `${JSON.stringify(report.api_exchanges, null, 2)}\n`);
writeFileSync(join(outDir, 'session.jsonl'), `${session.join('\n')}\n`);

const md = [
  `# keel-mcp session against ${upstream}`,
  '',
  `Recorded ${report.recordedAt} with \`${report.server.command}\` (${report.server.name} ${report.server.version}). Result: **${report.result}**.`,
  '',
  '| # | Tool | Arguments | API body | Member | Match | Tool SHA-256 | API SHA-256 |',
  '|---|---|---|---|---|---|---|---|',
  ...calls.flatMap((c) =>
    c.checks.length === 0
      ? [`| ${c.n} | ${c.tool} | \`${JSON.stringify(c.args)}\` | ${c.apiExchanges.join(', ')} | (none) | ${c.isError ? 'tool error' : 'not compared'} | | |`]
      : c.checks.map(
          (k) =>
            `| ${c.n} | ${c.tool} | \`${JSON.stringify(c.args)}\` | ${c.apiExchanges.join(', ')} | ${k.member} | ${k.match ? 'yes' : '**NO**'} | \`${k.toolSha256.slice(0, 16)}\` | \`${k.apiSha256.slice(0, 16)}\` |`,
        ),
  ),
  '',
  'API bodies (`api/NN.body`, verbatim):',
  '',
  '| # | Path | Status | Methodology | Bytes | SHA-256 |',
  '|---|---|---|---|---|---|',
  ...report.api_exchanges.map((e) => `| ${e.n} | \`${e.path}\` | ${e.status} | ${e.methodologyVersion ?? ''} | ${e.bytes} | \`${e.sha256}\` |`),
  '',
];
writeFileSync(join(outDir, 'REPORT.md'), md.join('\n'));
process.stdout.write(md.join('\n'));
process.exit(failed ? 1 : 0);
