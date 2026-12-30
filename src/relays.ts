import { finalizeEvent, generateSecretKey, verifyEvent } from "nostr-tools";
import { ISSUANCE_FORMAT, ISSUANCE_KIND, readIssuanceFile } from "./engine/issuance";
import { DEFINITION_KIND, REVOCATION_FORMAT, REVOCATION_KIND, readRevocationFile } from "./engine/protocol";
import { copyEvent, isHex64, type StoredEvent } from "./engine/schema";
import { readStamp } from "./engine/stamp";

/**
 * An issuer's public files on Nostr relays: posting them (the issuer's tool) and looking them up (Album, the check
 * page). The log's entries, the designs and the withdrawn list are already signed Nostr events, so they are posted as
 * they are. A finished date stamp goes in an event of its own (NIP-03), signed by a throwaway key: what makes a stamp
 * good is what's inside it, not who posts it.
 *
 * A look-up asks for everything from one issuer, never for one card, so a relay can't tell which card is being checked.
 */
/** Chosen for how long they keep records like these. See docs/issuing.md before changing them. */
export const RELAYS = ["wss://relay.ditto.pub", "wss://nos.lol", "wss://relay.nostr.net"];
export type SocketClass = new (url: string) => WebSocket;
type Filter = { kinds: number[]; authors?: string[]; "#e"?: string[] };
type Relay = { ready: Promise<void>; send: (event: StoredEvent) => Promise<void>; find: (filter: Filter) => Promise<StoredEvent[]>; close: () => void };
type Waiting = { done: () => void; fail: (error: Error) => void; onEvent?: (event: unknown) => void };
type Link = { entry: StoredEvent; stamp?: string };
export type PublicFiles = { log: string; cards: string; withdrawn: string };
export type PostResult = { url: string; ok: true; sent: number } | { url: string; ok: false; reason: string };
export type IssuerCopy = {
  log: string;
  withdrawn: string | null;
  definitions: StoredEvent[];
  cards: number;
  entries: number;
  /** How many relays answered, out of how many asked. */
  reached: number;
  asked: number;
};

const STAMP_KIND = 1040;
const WAIT = 10_000;
const PAGE = 200;
/** Anyone can post date stamps about anything, so there is a limit to how many are read. */
const MOST = 5_000;

/** One relay, one connection. Every wait has a limit. */
function open(url: string, Socket: SocketClass): Relay {
  const waiting = new Map<string, Waiting>();
  const socket = new Socket(url);
  const failAll = (reason: string) => {
    for (const item of waiting.values()) item.fail(new Error(reason));
    waiting.clear();
  };
  const wait = (key: string, begin: () => void, onEvent?: Waiting["onEvent"]) =>
    new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => waiting.get(key)?.fail(new Error("no answer in time")), WAIT);
      const end = () => {
        clearTimeout(timer);
        waiting.delete(key);
      };
      waiting.set(key, { done: () => { end(); resolve(); }, fail: (error) => { end(); reject(error); }, onEvent });
      try {
        begin();
      } catch (error) {
        waiting.get(key)?.fail(error as Error);
      }
    });
  const ready = wait("open", () => {});
  socket.addEventListener("open", () => waiting.get("open")?.done());
  socket.addEventListener("error", () => failAll("couldn't connect"));
  socket.addEventListener("close", () => failAll("closed the connection"));
  socket.addEventListener("message", ({ data }) => {
    let message: unknown;
    try {
      message = JSON.parse(data);
    } catch {
      return;
    }
    if (!Array.isArray(message)) return;
    const [type, id, body, why] = message as [unknown, string, unknown, unknown];
    const item = waiting.get(id);
    if (type === "EVENT") item?.onEvent?.(body);
    else if (type === "EOSE") item?.done();
    else if (type === "CLOSED") item?.fail(new Error(String(body).slice(0, 200)));
    else if (type === "OK") body === true || /^duplicate/.test(String(why)) ? item?.done() : item?.fail(new Error(String(why).slice(0, 200)));
  });
  let count = 0;
  return {
    ready,
    send: (event) => wait(event.id, () => socket.send(JSON.stringify(["EVENT", event]))),
    /** Everything that matches, a page at a time. Only events with good signatures are kept. */
    async find(filter) {
      const found = new Map<string, StoredEvent>();
      for (let until: number | undefined; ; ) {
        const id = "album" + ++count;
        const page: unknown[] = [];
        await wait(id, () => socket.send(JSON.stringify(["REQ", id, { ...filter, limit: PAGE, ...(until === undefined ? {} : { until }) }])), (event) => page.push(event));
        socket.send(JSON.stringify(["CLOSE", id]));
        let fresh = 0;
        let oldest = Infinity;
        for (const raw of page) {
          let event: StoredEvent;
          try {
            event = copyEvent(raw as StoredEvent);
            if (found.has(event.id) || !filter.kinds.includes(event.kind) || (filter.authors && !filter.authors.includes(event.pubkey)) || !verifyEvent(copyEvent(event))) continue;
          } catch {
            continue;
          }
          found.set(event.id, event);
          oldest = Math.min(oldest, event.created_at);
          fresh++;
        }
        // Relays may give fewer than asked for, so stop only when a page brings nothing new.
        if (fresh === 0 || found.size >= MOST) return [...found.values()];
        until = oldest;
      }
    },
    close: () => socket.close(),
  };
}
async function withRelay<T>(url: string, Socket: SocketClass, work: (relay: Relay) => Promise<T>): Promise<T> {
  const relay = open(url, Socket);
  try {
    await relay.ready;
    return await work(relay);
  } finally {
    relay.close();
  }
}
const stampedId = (event: StoredEvent) => event.tags.find((tag) => tag[0] === "e")?.[1] ?? "";
const inBlock = (id: string, stamp: string | undefined) => {
  const read = stamp ? readStamp(id, stamp) : null;
  return !!read?.ok && read.block !== undefined;
};
const findStamps = async (relay: Relay, ids: string[]) => {
  const found: StoredEvent[] = [];
  for (let at = 0; at < ids.length; at += 50) found.push(...(await relay.find({ kinds: [STAMP_KIND], "#e": ids.slice(at, at + 50) })));
  return found.filter((event) => ids.includes(stampedId(event)) && inBlock(stampedId(event), event.content));
};

/** Posts whatever each relay doesn't have yet. `files` holds the text of the public files. Says how each relay went. */
export async function postFiles(files: PublicFiles, relays = RELAYS, Socket: SocketClass = WebSocket): Promise<PostResult[]> {
  const read = readIssuanceFile(files.log);
  if (!read.ok) throw new Error(read.reason);
  const { issuer } = read.log;
  const links: Link[] = JSON.parse(files.log).entries;
  const events: StoredEvent[] = [...JSON.parse(files.cards).definitions, ...links.map((link) => link.entry), JSON.parse(files.withdrawn).list];
  const stamps = links
    .filter((link) => inBlock(link.entry.id, link.stamp))
    .map((link) =>
      finalizeEvent({ kind: STAMP_KIND, created_at: Math.floor(Date.now() / 1000), tags: [["e", link.entry.id], ["k", String(ISSUANCE_KIND)]], content: link.stamp as string }, generateSecretKey()),
    );
  return Promise.all(
    relays.map(async (url) => {
      try {
        const sent = await withRelay(url, Socket, async (relay) => {
          const has = new Set((await relay.find({ kinds: [DEFINITION_KIND, ISSUANCE_KIND, REVOCATION_KIND], authors: [issuer] })).map((event) => event.id));
          const stamped = new Set((await findStamps(relay, stamps.map(stampedId))).map(stampedId));
          // A relay keeps only the newest design with each handle, so an older version it dropped isn't sent again.
          const newest = new Map(events.filter((event) => event.kind === DEFINITION_KIND).map((event) => [event.tags[0][1], event.id]));
          const missing = events.filter((event) => !has.has(event.id) && (event.kind !== DEFINITION_KIND || newest.get(event.tags[0][1]) === event.id));
          const todo = [...missing, ...stamps.filter((event) => !stamped.has(stampedId(event)))];
          for (const event of todo) await relay.send(event);
          return todo.length;
        });
        return { url, ok: true as const, sent };
      } catch (error) {
        return { url, ok: false as const, reason: (error as Error).message };
      }
    }),
  );
}

/** Everything the relays have from one issuer, with finished date stamps for its log. */
export async function gather(issuer: string, relays = RELAYS, Socket: SocketClass = WebSocket): Promise<{ events: StoredEvent[]; reached: number; asked: number }> {
  if (!isHex64(issuer)) throw new Error("Invalid key.");
  const all = new Map<string, StoredEvent>();
  let reached = 0;
  await Promise.all(
    relays.map((url) =>
      withRelay(url, Socket, async (relay) => {
        const events = await relay.find({ kinds: [DEFINITION_KIND, ISSUANCE_KIND, REVOCATION_KIND], authors: [issuer] });
        const stamps = await findStamps(relay, events.filter((event) => event.kind === ISSUANCE_KIND).map((event) => event.id));
        for (const event of [...events, ...stamps]) all.set(event.id, event);
        reached++;
      }).catch(() => {}),
    ),
  );
  if (reached < 1) throw new Error("None of the Nostr servers could be reached. Try again later.");
  return { events: [...all.values()], reached, asked: relays.length };
}
/** Puts an issuer's public files back together from whatever the relays still have. Any relay may be missing some. */
export async function fetchCopy(issuer: string, relays = RELAYS, Socket: SocketClass = WebSocket): Promise<IssuerCopy> {
  const { events, reached, asked } = await gather(issuer, relays, Socket);
  return { ...assemble(events), reached, asked };
}
/** Orders the log's entries and checks that none is missing or signed twice over. */
export function assemble(events: StoredEvent[]): Omit<IssuerCopy, "reached" | "asked"> {
  const entries = events.filter((event) => event.kind === ISSUANCE_KIND);
  if (entries.length < 1) throw new Error("The Nostr servers have no log from this issuer.");

  const after = new Map<string, StoredEvent>();
  for (const entry of new Map(entries.map((item) => [item.id, item])).values()) {
    const before = entry.tags[0]?.[1] ?? "start";
    if (after.has(before)) throw new Error("This issuer has signed two different versions of its log. Ask them why before you rely on their cards.");
    after.set(before, entry);
  }
  const chain: StoredEvent[] = [];
  for (let next = after.get("start"); next; next = after.get(next.id)) chain.push(next);
  if (chain.length < after.size) throw new Error("The Nostr servers have only part of this issuer's log. Some entries are missing.");
  const stampOf = new Map(events.filter((event) => event.kind === STAMP_KIND).map((event) => [stampedId(event), event.content]));
  const log = JSON.stringify({ format: ISSUANCE_FORMAT, version: 1, entries: chain.map((entry) => ({ entry, ...(stampOf.has(entry.id) ? { stamp: stampOf.get(entry.id) } : {}) })) });
  const read = readIssuanceFile(log);
  if (!read.ok) throw new Error(read.reason);

  const lists = events.filter((event) => event.kind === REVOCATION_KIND).sort((a, b) => b.created_at - a.created_at);
  const withdrawn = lists.map((list) => JSON.stringify({ format: REVOCATION_FORMAT, version: 1, list })).find((text) => readRevocationFile(text).ok) ?? null;
  const definitions = events.filter((event) => event.kind === DEFINITION_KIND && read.log.counts.has(event.id)).sort((a, b) => a.created_at - b.created_at);
  return { log, withdrawn, definitions, cards: read.log.awards.size, entries: chain.length };
}
