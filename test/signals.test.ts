import { readFileSync } from 'node:fs';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { beforeEach, describe, expect, it } from 'vitest';

import { parseFeed } from '../src/api/atom.js';
import { createKeelMcpServer } from '../src/server.js';
import { USTRY } from './helpers.js';

/**
 * Two real responses, served as the exact bytes on disk.
 *
 * history-ustry-collapse-2026-12-03.json: GET /v1/asset/USTRY:.../history?from=65734606
 * &to=65769386&resolution=day&limit=1 from `keel serve` at keel-backend 35164d9e, the
 * first commit carrying the collapse markers, over the local store on 3 December 2026.
 * Its two events are the hand verified USTRY fixture's E1 and E2, as the store held them.
 *
 * feed-2026-12-03.atom: GET https://api.keels.app/v1/feed.atom on 3 December 2026.
 */
const HISTORY = readFileSync(new URL('./fixtures/history-ustry-collapse-2026-12-03.json', import.meta.url), 'utf8');
const FEED = readFileSync(new URL('./fixtures/feed-2026-12-03.atom', import.meta.url), 'utf8');

let client: Client;
let requests: URL[];
let feedAnswer: { status: number; body: string; type: string };

beforeEach(async () => {
  requests = [];
  feedAnswer = { status: 200, body: FEED, type: 'application/atom+xml; charset=utf-8' };
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(request.url);
    requests.push(url);
    const headers = { 'x-keel-methodology-version': '1.0.8-draft' };
    if (url.pathname.endsWith('/feed.atom')) {
      return new Response(feedAnswer.body, { status: feedAnswer.status, headers: { ...headers, 'content-type': feedAnswer.type } });
    }
    return new Response(HISTORY, { status: 200, headers: { ...headers, 'content-type': 'application/json' } });
  };
  const server = createKeelMcpServer({ baseUrl: 'https://api.test/v1', fetch: fetchImpl as typeof fetch });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 'test', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
});

async function call(name: string, args: Record<string, unknown> = {}) {
  const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
  const text = result.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n');
  return { result, text, data: result.structuredContent as Record<string, any> };
}

describe('get_collapse_events', () => {
  it('returns the events and the rule exactly as /history sent them', async () => {
    const { result, data, text } = await call('get_collapse_events', { assetId: USTRY, from: 65734606, to: 65769386 });
    const body = JSON.parse(HISTORY);
    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(data.collapseEvents)).toBe(JSON.stringify(body.collapseEvents));
    expect(data.collapseRule).toEqual(body.collapseRule);
    expect(data.collapseEvents).toHaveLength(2);
    // E1 of the verified fixture: after U24, by U25; left after U25, by U26; qualified at U30.
    expect(text).toContain('after ledger 65739220 (2026-11-29T19:56:36Z) and by ledger 65739398');
    expect(text).toContain('known to have ended at ledger 65740298');
    expect(text).toContain('Provenance: source horizon, methodology 1.0.8-draft');
  });

  it('asks for one point in a window and the default 2000 rows without one', async () => {
    await call('get_collapse_events', { assetId: USTRY, from: 65734606, to: 65769386 });
    await call('get_collapse_events', { assetId: USTRY });
    expect(requests.map((u) => u.searchParams.get('limit'))).toEqual(['1', '2000']);
    expect(requests[1]!.searchParams.has('from')).toBe(false);
  });

  it('refuses one bound alone', async () => {
    const { result } = await call('get_collapse_events', { assetId: USTRY, from: 65734606 });
    expect(result.isError).toBe(true);
    expect(requests).toHaveLength(0);
  });
});

describe('get_band_transitions', () => {
  it('returns every feed entry as the JSON the feed carries', async () => {
    const { data, result } = await call('get_band_transitions');
    expect(result.isError).toBeFalsy();
    const entries = [...FEED.matchAll(/<content type="application\/json">([\s\S]*?)<\/content>/g)];
    expect(data.events).toHaveLength(entries.length);
    expect(entries.length).toBeGreaterThan(100);
    const first = JSON.parse(entries[0]![1]!.replaceAll('&#34;', '"'));
    expect(data.events[0]).toEqual(first);
    expect(data.updated).toBe('2026-12-03T01:34:55Z');
  });

  it('passes the asset and the kinds to the API', async () => {
    await call('get_band_transitions', { asset: USTRY, kind: ['collapse_entry', 'collapse_exit'] });
    expect(requests[0]!.searchParams.get('asset')).toBe(USTRY);
    expect(requests[0]!.searchParams.get('kind')).toBe('collapse_entry,collapse_exit');
  });

  it('reports a Keel error body as the API code', async () => {
    feedAnswer = {
      status: 404,
      body: JSON.stringify({ error: { code: 'ASSET_NOT_MONITORED', message: 'not monitored' } }),
      type: 'application/json',
    };
    const { result, data } = await call('get_band_transitions', { asset: USTRY });
    expect(result.isError).toBe(true);
    expect(data.error.code).toBe('ASSET_NOT_MONITORED');
  });

  it('reports a feed it cannot read, rather than a shorter list', async () => {
    feedAnswer = { status: 200, body: '<feed><entry><title>x</title></entry></feed>', type: 'application/atom+xml' };
    const { result, data } = await call('get_band_transitions');
    expect(result.isError).toBe(true);
    expect(data.error.code).toBe('UNEXPECTED_RESPONSE');
  });
});

describe('parseFeed', () => {
  it('unescapes numeric and named entities', () => {
    const xml = '<feed><updated>u</updated><entry><content type="application/json">{&#34;a&#34;:&quot;&lt;b&gt;&amp;&quot;}</content></entry></feed>';
    expect(parseFeed(xml).events).toEqual([{ a: '<b>&' }]);
  });
});

describe('get_collapse_events against an older deployment', () => {
  it('says the API serves no markers, rather than that there were no collapses', async () => {
    const old = JSON.parse(HISTORY);
    delete old.collapseEvents;
    delete old.collapseRule;
    const fetchImpl = async () =>
      new Response(JSON.stringify(old), { status: 200, headers: { 'content-type': 'application/json' } });
    const server = createKeelMcpServer({ baseUrl: 'https://api.test/v1', fetch: fetchImpl as typeof fetch });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const c = new Client({ name: 'test', version: '0.0.0' });
    await Promise.all([server.connect(st), c.connect(ct)]);
    const result = (await c.callTool({ name: 'get_collapse_events', arguments: { assetId: USTRY } })) as CallToolResult;
    expect(result.isError).toBe(true);
    expect((result.structuredContent as any).error.code).toBe('UNEXPECTED_RESPONSE');
    expect(result.content[0]!.type === 'text' && result.content[0]!.text).toContain('not evidence that no collapse occurred');
  });
});
