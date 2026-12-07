import { describe, expect, it } from 'vitest';

import { compareCollapse, compareExposures, compareTransitions } from '../scripts/recording.js';

// A body as the API's encoder writes it: two-space indent, trailing newline.
const asApi = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

const exposures = {
  methodologyVersion: '1.0.8-draft',
  coverageCounts: { monitored: 2, quoteAsset: 1, notMonitored: 0 },
  items: [
    { asset: { code: 'AQUA' }, verdict: 'EXCEEDS', ratioA: '12.5', pools: [{ suppliedUnits: '100.0000000' }] },
    { asset: { code: 'XLM' }, verdict: 'WITHIN', ratioA: '0.01', pools: [] },
  ],
};

describe('compareExposures', () => {
  it('matches an unfiltered result against the whole body', () => {
    const checks = compareExposures({ exposures, filtered: false }, asApi(exposures));
    expect(checks).toHaveLength(1);
    expect(checks[0]!.match).toBe(true);
  });

  it('matches a filtered result row by row and member by member', () => {
    const sc = { exposures: { ...exposures, items: [exposures.items[1]] }, filtered: true };
    const checks = compareExposures(sc, asApi(exposures));
    expect(checks.map((k) => k.member)).toEqual([
      'exposures.methodologyVersion',
      'exposures.coverageCounts',
      'exposures.items[0] (a row of the body\'s items)',
    ]);
    expect(checks.every((k) => k.match)).toBe(true);
  });

  it('fails a filtered row whose figure was rewritten', () => {
    const tampered = { ...exposures.items[0], ratioA: '12.50' };
    const checks = compareExposures({ exposures: { ...exposures, items: [tampered] }, filtered: true }, asApi(exposures));
    expect(checks.at(-1)!.match).toBe(false);
  });

  it('fails when number text differs, which a parsed comparison would pass', () => {
    // The API wrote 1.0; a tool that parsed and re-serialised it would send 1.
    const body = '{\n  "ratio": 1.0\n}\n';
    expect(compareExposures({ exposures: { ratio: 1 }, filtered: false }, body)[0]!.match).toBe(false);
  });
});

describe('compareCollapse', () => {
  const history = {
    asset: { code: 'USTRY' },
    collapseRule: { minCleanReadings: 4, minCleanSpanSeconds: 3600 },
    collapseEvents: [{ entry: { atLedgerSeq: 65838014 }, exit: { atLedgerSeq: 65838194 } }],
    points: [],
  };

  it('matches both members in place', () => {
    const checks = compareCollapse(history, asApi(history));
    expect(checks.map((k) => [k.member, k.match])).toEqual([
      ['collapseEvents', true],
      ['collapseRule', true],
    ]);
  });

  it('fails a changed ledger', () => {
    const sc = { ...history, collapseEvents: [{ entry: { atLedgerSeq: 65838015 }, exit: { atLedgerSeq: 65838194 } }] };
    expect(compareCollapse(sc, asApi(history))[0]!.match).toBe(false);
  });
});

describe('compareTransitions', () => {
  const events = [
    { id: 'a', kind: 'transition', note: 'R&D <x>' },
    { id: 'b', kind: 'collapse_exit' },
  ];
  const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const feed = `<feed>${events.map((e) => `<entry><content type="application/json">${escape(JSON.stringify(e))}</content></entry>`).join('')}</feed>`;

  it('matches each event to the unescaped content of its entry', () => {
    expect(compareTransitions({ events }, feed)[0]!.match).toBe(true);
  });

  it('fails a dropped event', () => {
    const k = compareTransitions({ events: events.slice(0, 1) }, feed)[0]!;
    expect(k.match).toBe(false);
    expect(k.member).toBe('events (1 tool, 2 feed)');
  });
});
