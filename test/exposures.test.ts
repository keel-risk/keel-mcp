import { readFileSync } from 'node:fs';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { beforeEach, describe, expect, it } from 'vitest';

import { createKeelMcpServer } from '../src/server.js';

/**
 * A real GET /v1/exposures body, captured from keel serve on 1 December 2026 and
 * stored as evidence in keel-backend
 * (docs/evidences/2026-12-01-blend-exposure-sprint-start/raw/exposures.json).
 * It is served here as the exact bytes on disk, not re-serialized, so the test
 * compares the tool's figures with what the API actually sent.
 */
const RAW = readFileSync(new URL('./fixtures/exposures-2026-12-01.json', import.meta.url), 'utf8');
const BODY = JSON.parse(RAW);

const EURC = 'EURC:GDHU6WRG4IEQXM5NZ4BMPKOXHW76MZM4Y2IEMFDVXBSDP6SJY4ITNPP2';
const USTRY_CONTRACT = 'CBLV4ATSIWU67CFSQU2NVRKINQIKUZ2ODSZBUJTJ43VJVRSBTZYOPNUR';

let client: Client;
let calls: string[];

beforeEach(async () => {
  calls = [];
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    calls.push(`${request.method} ${new URL(request.url).pathname}`);
    return new Response(RAW, {
      status: 200,
      headers: { 'content-type': 'application/json', 'x-keel-methodology-version': '1.0.8-draft' },
    });
  };
  const server = createKeelMcpServer({ baseUrl: 'https://api.test/v1', fetch: fetchImpl as typeof fetch });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 'test', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
});

async function call(args: Record<string, unknown> = {}) {
  const result = (await client.callTool({ name: 'get_exposures', arguments: args })) as CallToolResult;
  const text = result.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n');
  return { result, text, data: result.structuredContent as Record<string, any> };
}

/** Every decimal string in a value, with the path it sits at. */
function strings(value: unknown, path = '$'): [string, string][] {
  if (typeof value === 'string') return [[path, value]];
  if (Array.isArray(value)) return value.flatMap((v, i) => strings(v, `${path}[${i}]`));
  if (value && typeof value === 'object') {
    return Object.entries(value).flatMap(([k, v]) => strings(v, `${path}.${k}`));
  }
  return [];
}

describe('get_exposures', () => {
  it('returns the API response unchanged, figure for figure', async () => {
    const { result, data } = await call();
    expect(result.isError).toBeFalsy();
    expect(calls).toEqual(['GET /v1/exposures']);
    expect(data.filtered).toBe(false);
    expect(data.exposures).toEqual(BODY);
    // Every string in the response, decimals included, is the same characters the API sent.
    expect(strings(data.exposures)).toEqual(strings(BODY));
    expect(JSON.stringify(data.exposures)).toBe(JSON.stringify(BODY));
  });

  it('states each monitored verdict with its ledgers and quotes the caveats', async () => {
    const { text } = await call();
    expect(text).toContain('5 monitored, 1 quote asset, 11 not monitored');
    expect(text).toContain(`${EURC} (contract CDTKPWPLOURQA2SGTKTUQOWRCBZEORB4BWBOMJ3D3ZTQQSGE5F6JBQLV): EXCEEDS.`);
    expect(text).toContain('ratioA 1.305125, binding term MANIPULATION.');
    expect(text).toContain('Keel ledger 65761897, pool ledgers 65761901 to 65761906, gap 9 ledger(s).');
    expect(text).toContain('PATH_PAYMENTS_AND_CEX_NOT_COUNTED: Path payments and centralised exchange liquidity');
    expect(text).toContain('an upper bound on collateral');
    expect(text).toContain('methodology 1.0.8-draft');
  });

  it('names an unmonitored reserve by contract address and never calls it safe or zero', async () => {
    const { text } = await call({ coverage: 'NOT_MONITORED' });
    expect(text).toContain('neither safe nor zero exposure');
    expect(text).not.toMatch(/WITHIN|EXCEEDS/);
  });

  it('narrows to one asset by CODE:ISSUER or by contract, leaving the row untouched', async () => {
    const byId = await call({ asset: EURC });
    const row = BODY.items.find((r: any) => r.asset?.code === 'EURC');
    expect(byId.data.filtered).toBe(true);
    expect(byId.data.exposures.items).toEqual([row]);
    expect(byId.data.exposures.coverageCounts).toEqual(BODY.coverageCounts);

    const byContract = await call({ asset: USTRY_CONTRACT });
    expect(byContract.data.exposures.items).toHaveLength(1);
    expect(byContract.data.exposures.items[0].verdict).toBe('EXCEEDS');
    expect(byContract.text).toContain('ratioA 37.651563');
  });

  it('says so when nothing matches rather than returning an empty success silently', async () => {
    const { result, text } = await call({ asset: `C${'A'.repeat(55)}` });
    expect(result.isError).toBeFalsy();
    expect(text).toContain('No Blend reserve matches');
  });
});
