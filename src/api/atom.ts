import type { components } from './schema.js';

export type SignalEvent = components['schemas']['SignalEvent'];
export type SignalKind = components['schemas']['SignalKind'];

/** The parts of GET /feed.atom an agent needs: the feed's own date and every entry's event. */
export interface SignalFeed {
  updated: string | null;
  events: SignalEvent[];
}

const ENTITY: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function unescapeXml(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-z]+);/g, (whole, name: string) => {
    if (name.startsWith('#x')) return String.fromCodePoint(parseInt(name.slice(2), 16));
    if (name.startsWith('#')) return String.fromCodePoint(parseInt(name.slice(1), 10));
    return ENTITY[name] ?? whole;
  });
}

/**
 * Reads the events out of the API's Atom feed.
 *
 * Each entry's `content` holds the SignalEvent as JSON (contract 1.15.0), so that is
 * the only part read: the title is a convenience line that carries nothing the content
 * does not. The JSON is parsed and never edited, so the figures are the API's.
 *
 * Not a general XML parser. The feed is the API's own output, written by encoding/xml,
 * and an entry with no JSON content is an UNEXPECTED_RESPONSE rather than skipped,
 * because a silently shorter list would read as fewer transitions.
 */
export function parseFeed(xml: string): SignalFeed {
  const updated = xml.match(/<feed\b[^>]*>[\s\S]*?<updated>([^<]*)<\/updated>/)?.[1] ?? null;
  const events: SignalEvent[] = [];
  for (const [entry] of xml.matchAll(/<entry>[\s\S]*?<\/entry>/g)) {
    const content = entry.match(/<content type="application\/json">([\s\S]*?)<\/content>/)?.[1];
    if (content === undefined) throw new Error('a feed entry carries no application/json content');
    events.push(JSON.parse(unescapeXml(content)) as SignalEvent);
  }
  return { updated, events };
}
