// Shared by record-session.ts and record-agent-session.ts: the recording proxy that sits
// between the MCP server and the Keel API, and the byte-for-byte comparison of a tool's
// structured result with the body of the response that tool read.
//
// Why bytes and not parsed values. A JSON round trip can rewrite number text (1.0 becomes
// 1) and reorder nothing visibly, so a parsed comparison would pass a tool that rewrote a
// figure. The API side is always the raw bytes it sent; the tool side is the structured
// member rendered in the API's own layout. The JSON endpoints write through one encoder
// indented by two spaces (keel-backend internal/api/api.go, writeJSON), so a member at depth
// d is JSON.stringify(value, null, 2) with every line after the first indented 2*d more
// spaces. The feed's <content> is compact JSON, compared as JSON.stringify. Only the
// whitespace between tokens is the API's layout rather than the tool's.
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';

export const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
export const stamp = () => new Date().toISOString();

// ---- the recording proxy -------------------------------------------------------------

export interface Exchange {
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

export interface RecordingProxy {
  /** The URL to give the MCP server as KEEL_API_URL, with the upstream's base path. */
  url: string;
  exchanges: Exchange[];
  close(): void;
}

/**
 * Starts a proxy on 127.0.0.1 that forwards each GET to upstream and writes the body it
 * relayed to outDir/api/NN.body. The MCP server only issues GET; anything else is refused
 * rather than forwarded.
 */
export async function startRecordingProxy(upstream: string, outDir: string): Promise<RecordingProxy> {
  const exchanges: Exchange[] = [];

  async function relay(req: IncomingMessage, res: ServerResponse) {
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
    writeFileSync(join(outDir, 'api', `${String(n).padStart(2, '0')}.body`), body);
    const headers: Record<string, string> = {};
    answer.headers.forEach((value, key) => {
      if (key !== 'content-encoding' && key !== 'content-length' && key !== 'transfer-encoding') headers[key] = value;
    });
    res.writeHead(answer.status, headers).end(body);
  }

  // The MCP server is given the proxy with the upstream's base path (/v1), so a request
  // arrives as /v1/exposures; that prefix is cut before relaying to the upstream URL.
  const upstreamPath = new URL(upstream).pathname.replace(/\/+$/, '');
  const server = createServer((req, res) => {
    req.url = (req.url ?? '/').slice(upstreamPath.length) || '/';
    relay(req, res).catch((error) => {
      process.stderr.write(`proxy: ${error instanceof Error ? error.message : String(error)}\n`);
      res.writeHead(502).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}${upstreamPath}`,
    exchanges,
    close: () => server.close(),
  };
}

// ---- the comparison ------------------------------------------------------------------

export interface Check {
  member: string;
  match: boolean;
  toolSha256: string;
  apiSha256: string;
  note?: string;
}

export function check(member: string, toolBytes: string, apiBytes: string, note?: string): Check {
  return { member, match: toolBytes === apiBytes, toolSha256: sha256(toolBytes), apiSha256: sha256(apiBytes), ...(note ? { note } : {}) };
}

/** A value as the API's two-space encoder writes it at the given depth. */
export const rendered = (value: unknown, depth: number) =>
  JSON.stringify(value, null, 2).replace(/\n/g, `\n${'  '.repeat(depth)}`);

/** A top level member's value as the API's two-space encoder writes it. */
export const asMember = (value: unknown) => rendered(value, 1);

/** The API's bytes for one top level member of its indented body, located by its key. */
export function memberBytes(body: string, key: string, renderedValue: string): string {
  // The rendered value is used only for the length of the slice; the slice itself is cut
  // from the API's bytes, so a difference anywhere inside it shows as a mismatch.
  const start = body.indexOf(`\n  "${key}": `);
  if (start < 0) return '';
  const from = start + key.length + 7;
  return body.slice(from, from + renderedValue.length);
}

const ENTITY: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
export const unescapeXml = (text: string) =>
  text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-z]+);/g, (whole, name: string) =>
    name.startsWith('#x')
      ? String.fromCodePoint(parseInt(name.slice(2), 16))
      : name.startsWith('#')
        ? String.fromCodePoint(parseInt(name.slice(1), 10))
        : (ENTITY[name] ?? whole),
  );

/** The JSON inside each <content> of an Atom body, XML-unescaped, in feed order. */
export const feedContents = (body: string) =>
  [...body.matchAll(/<content type="application\/json">([\s\S]*?)<\/content>/g)].map((m) => unescapeXml(m[1]!));

/**
 * get_exposures. Unfiltered, the tool's `exposures` is the whole /exposures body. Filtered
 * (an asset or a coverage class), it is the body with `items` narrowed: every other member
 * is compared in place, and each kept row must appear in the body's `items` byte for byte.
 */
export function compareExposures(sc: Record<string, any>, body: string): Check[] {
  const exposures = (sc.exposures ?? {}) as Record<string, unknown>;
  if (!sc.filtered) return [check('exposures (the whole body)', JSON.stringify(exposures, null, 2), body.replace(/\n$/, ''))];
  const checks: Check[] = [];
  for (const [key, value] of Object.entries(exposures)) {
    if (key === 'items') continue;
    const r = asMember(value);
    checks.push(check(`exposures.${key}`, r, memberBytes(body, key, r)));
  }
  const items = (exposures.items ?? []) as unknown[];
  items.forEach((row, i) => {
    // A row of the top level `items` array sits at depth 2.
    const r = rendered(row, 2);
    const at = body.indexOf(`\n    ${r}`);
    checks.push(check(`exposures.items[${i}] (a row of the body's items)`, r, at < 0 ? '' : body.slice(at + 5, at + 5 + r.length)));
  });
  if (items.length === 0) checks.push(check('exposures.items (no row kept)', '[]', '[]', 'the filter matched no row'));
  return checks;
}

/** get_collapse_events: collapseEvents and collapseRule are members of the /history body. */
export function compareCollapse(sc: Record<string, any>, body: string): Check[] {
  return ['collapseEvents', 'collapseRule'].map((key) => {
    const r = asMember(sc[key]);
    return check(key, r, memberBytes(body, key, r));
  });
}

/** get_band_transitions: each events[i] is the JSON in the feed's i-th <content>. */
export function compareTransitions(sc: Record<string, any>, body: string): Check[] {
  const contents = feedContents(body);
  const events = (sc.events ?? []) as unknown[];
  return [
    check(
      `events (${events.length} tool, ${contents.length} feed)`,
      events.map((e) => JSON.stringify(e)).join('\n'),
      contents.join('\n'),
      'one line per entry, the feed side XML-unescaped',
    ),
  ];
}

/** The comparison for each tool this checks, and the API path its body comes from. */
export const COMPARED: Record<string, { path: RegExp; compare: (sc: Record<string, any>, body: string) => Check[] }> = {
  get_exposures: { path: /^\/exposures(\?|$)/, compare: compareExposures },
  get_collapse_events: { path: /^\/asset\/[^/]+\/history(\?|$)/, compare: compareCollapse },
  get_band_transitions: { path: /^\/feed\.atom(\?|$)/, compare: compareTransitions },
};
