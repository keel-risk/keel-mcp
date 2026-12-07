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
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';

import { DEFAULT_API_URL } from '../src/api/client.js';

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

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const stamp = () => new Date().toISOString();

mkdirSync(join(outDir, 'api'), { recursive: true });
mkdirSync(join(outDir, 'tools'), { recursive: true });

// ---- the recording proxy -------------------------------------------------------------

interface Exchange {
  n: number;
  at: string;
  path: string;
  status: number;
  contentType: string | null;
  methodologyVersion: string | null;
  bytes: number;
  sha256: string;
  body: string;
}
const exchanges: Exchange[] = [];

async function relay(req: IncomingMessage, res: ServerResponse) {
  // The MCP server only issues GET. Anything else is refused rather than forwarded.
  if (req.method !== 'GET') {
    res.writeHead(405).end();
    return;
  }
  const path = req.url ?? '/';
  const answer = await fetch(`${upstream}${path}`, {
    headers: { accept: req.headers.accept ?? '*/*', 'user-agent': 'keel-mcp-record-session' },
  });
  // fetch has already decoded any content-encoding, so these bytes are the body as a
  // client sees it; the encoding and length headers are dropped because they no longer hold.
  const body = await answer.text();
  const n = exchanges.length + 1;
  exchanges.push({
    n,
    at: stamp(),
    path,
    status: answer.status,
    contentType: answer.headers.get('content-type'),
    methodologyVersion: answer.headers.get('x-keel-methodology-version'),
    bytes: Buffer.byteLength(body, 'utf8'),
    sha256: sha256(body),
    body,
  });
  writeFileSync(join(outDir!, 'api', `${String(n).padStart(2, '0')}.body`), body);
  const headers: Record<string, string> = {};
  answer.headers.forEach((value, key) => {
    if (key !== 'content-encoding' && key !== 'content-length' && key !== 'transfer-encoding') headers[key] = value;
  });
  res.writeHead(answer.status, headers).end(body);
}

// The MCP server is given the proxy with the upstream's base path (/v1), so a request
// arrives as /v1/exposures; that prefix is cut before relaying to the upstream URL.
const upstreamPath = new URL(upstream).pathname.replace(/\/+$/, '');
const proxy = createServer((req, res) => {
  req.url = (req.url ?? '/').slice(upstreamPath.length) || '/';
  relay(req, res).catch((error) => {
    process.stderr.write(`proxy: ${error instanceof Error ? error.message : String(error)}\n`);
    res.writeHead(502).end();
  });
});
await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
const proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}${upstreamPath}`;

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

interface Check {
  member: string;
  match: boolean;
  toolSha256: string;
  apiSha256: string;
  note?: string;
}
interface CallRecord {
  n: number;
  tool: string;
  args: Record<string, unknown>;
  isError: boolean;
  apiExchanges: number[];
  checks: Check[];
}
const calls: CallRecord[] = [];

function check(member: string, toolBytes: string, apiBytes: string, note?: string): Check {
  return { member, match: toolBytes === apiBytes, toolSha256: sha256(toolBytes), apiSha256: sha256(apiBytes), ...(note ? { note } : {}) };
}

/** A top level member's value as the API's two-space encoder writes it. */
const asMember = (value: unknown) => JSON.stringify(value, null, 2).replace(/\n/g, '\n  ');

/** The API's bytes for one top level member of its indented body, located by its key. */
function memberBytes(body: string, key: string, rendered: string): string {
  // The rendered value is used only for the length of the slice; the slice itself is cut
  // from the API's bytes, so a difference anywhere inside it shows as a mismatch.
  const start = body.indexOf(`\n  "${key}": `);
  if (start < 0) return '';
  const from = start + key.length + 7;
  return body.slice(from, from + rendered.length);
}

const ENTITY: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unescapeXml = (text: string) =>
  text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-z]+);/g, (whole, name: string) =>
    name.startsWith('#x')
      ? String.fromCodePoint(parseInt(name.slice(2), 16))
      : name.startsWith('#')
        ? String.fromCodePoint(parseInt(name.slice(1), 10))
        : (ENTITY[name] ?? whole),
  );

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
  const body = used.at(-1)?.body.replace(/\n$/, '') ?? '';
  if (!record.isError) record.checks.push(check('exposures (the whole body)', JSON.stringify(sc.exposures, null, 2), body));
}

// D2: the collapse events, in a window when one is given, and over the newest readings.
for (const window of from !== undefined ? [{ from: Number(from), to: Number(to) }, {}] : [{}]) {
  const { sc, record, used } = await callTool('get_collapse_events', { assetId: asset, ...window });
  const body = used.at(-1)?.body ?? '';
  if (!record.isError) {
    for (const key of ['collapseEvents', 'collapseRule']) {
      const rendered = asMember(sc[key]);
      record.checks.push(check(key, rendered, memberBytes(body, key, rendered)));
    }
  }
}

// D3: the feed, for the asset and for every asset.
for (const args of [{ asset }, {}]) {
  const { sc, record, used } = await callTool('get_band_transitions', args);
  const body = used.at(-1)?.body ?? '';
  if (!record.isError) {
    const contents = [...body.matchAll(/<content type="application\/json">([\s\S]*?)<\/content>/g)].map((m) => unescapeXml(m[1]!));
    const events = (sc.events ?? []) as unknown[];
    record.checks.push(
      check(
        `events (${events.length} tool, ${contents.length} feed)`,
        events.map((e) => JSON.stringify(e)).join('\n'),
        contents.join('\n'),
        'one line per entry, the feed side XML-unescaped',
      ),
    );
  }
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
