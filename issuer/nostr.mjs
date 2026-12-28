import { createRequire } from "node:module";

/**
 * Copies of an issuer's public files on Nostr relays, and getting them back. The log's entries, the designs and the
 * withdrawn list are already signed Nostr events, so they are posted as they are. A finished date stamp goes in an
 * event of its own (NIP-03), signed by a throwaway key: what makes a stamp good is what's inside it, not who posts it.
 */
const require = createRequire(import.meta.url);
const { finalizeEvent, generateSecretKey, verifyEvent } = require("nostr-tools");
const { ISSUANCE_KIND, readIssuanceFile } = require("../.test-build/engine/issuance.js");
const { DEFINITION_KIND, REVOCATION_KIND, readRevocationFile } = require("../.test-build/engine/protocol.js");
const { copyEvent } = require("../.test-build/engine/schema.js");
const { inBlock } = await import("./ots.mjs");

export const RELAYS = ["wss://relay.damus.io", "wss://nos.lol", "wss://relay.primal.net"];
const STAMP_KIND = 1040;
const WAIT = 15_000;
const PAGE = 200;
/** Anyone can post date stamps about anything, so there is a limit to how many are read. */
const MOST = 5_000;

/** One relay, one connection. Every wait has a limit. */
function open(url, Socket) {
  const waiting = new Map();
  const socket = new Socket(url);
  const failAll = (reason) => {
    for (const item of waiting.values()) item.fail(new Error(reason));
    waiting.clear();
  };
  const wait = (key, begin, onEvent) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => waiting.get(key)?.fail(new Error("no answer in time")), WAIT);
      const end = (act) => (value) => {
        clearTimeout(timer);
        waiting.delete(key);
        act(value);
      };
      waiting.set(key, { done: end(resolve), fail: end(reject), onEvent });
      try {
        begin();
      } catch (error) {
        waiting.get(key)?.fail(error);
      }
    });
  const ready = wait("open", () => {});
  socket.addEventListener("open", () => waiting.get("open")?.done());
  socket.addEventListener("error", () => failAll("couldn't connect"));
  socket.addEventListener("close", () => failAll("closed the connection"));
  socket.addEventListener("message", ({ data }) => {
    let message;
    try {
      message = JSON.parse(data);
    } catch {
      return;
    }
    if (!Array.isArray(message)) return;
    const [type, id, body, why] = message;
    const item = waiting.get(id);
    if (type === "EVENT") item?.onEvent?.(body);
    else if (type === "EOSE") item?.done();
    else if (type === "CLOSED") item?.fail(new Error(String(body).slice(0, 200)));
    else if (type === "OK") body === true || /^duplicate/.test(why) ? item?.done() : item?.fail(new Error(String(why).slice(0, 200)));
  });
  let count = 0;
  return {
    ready,
    send: (event) => wait(event.id, () => socket.send(JSON.stringify(["EVENT", event]))),
    /** Everything that matches, a page at a time. Only events with good signatures are kept. */
    async find(filter) {
      const found = new Map();
      for (let until; ; ) {
        const id = "album" + ++count;
        const page = [];
        await wait(id, () => socket.send(JSON.stringify(["REQ", id, { ...filter, limit: PAGE, ...(until === undefined ? {} : { until }) }])), (event) => page.push(event));
        socket.send(JSON.stringify(["CLOSE", id]));
        let fresh = 0;
        let oldest = Infinity;
        for (const raw of page) {
          let event;
          try {
            event = copyEvent(raw);
            if (found.has(event.id) || !filter.kinds.includes(event.kind) || (filter.authors && !filter.authors.includes(event.pubkey)) || !verifyEvent(event)) continue;
          } catch {
            continue;
          }
          found.set(event.id, copyEvent(event));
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
async function withRelay(url, Socket, work) {
  const relay = open(url, Socket);
  try {
    await relay.ready;
    return await work(relay);
  } finally {
    relay.close();
  }
}
const stampedId = (event) => event.tags.find((tag) => tag[0] === "e")?.[1];
const findStamps = async (relay, ids) => {
  const found = [];
  for (let at = 0; at < ids.length; at += 50) found.push(...(await relay.find({ kinds: [STAMP_KIND], "#e": ids.slice(at, at + 50) })));
  return found.filter((event) => ids.includes(stampedId(event)) && inBlock(stampedId(event), event.content));
};

/** Posts whatever each relay doesn't have yet. `files` holds the text of the public files. Says how each relay went. */
export async function post(files, relays = RELAYS, Socket = WebSocket) {
  const read = readIssuanceFile(files.log);
  if (!read.ok) throw new Error(read.reason);
  const { issuer } = read.log;
  const links = JSON.parse(files.log).entries;
  const events = [...JSON.parse(files.cards).definitions, ...links.map((link) => link.entry), JSON.parse(files.withdrawn).list];
  const stamps = links
    .filter((link) => inBlock(link.entry.id, link.stamp))
    .map((link) =>
      finalizeEvent({ kind: STAMP_KIND, created_at: Math.floor(Date.now() / 1000), tags: [["e", link.entry.id], ["k", String(ISSUANCE_KIND)]], content: link.stamp }, generateSecretKey()),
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
        return { url, ok: true, sent };
      } catch (error) {
        return { url, ok: false, reason: error.message };
      }
    }),
  );
}

/** Puts an issuer's public files back together from whatever the relays still have. Any relay may be missing some. */
export async function fetchCopy(issuer, relays = RELAYS, Socket = WebSocket) {
  const all = new Map();
  const reached = [];
  await Promise.all(
    relays.map((url) =>
      withRelay(url, Socket, async (relay) => {
        const events = await relay.find({ kinds: [DEFINITION_KIND, ISSUANCE_KIND, REVOCATION_KIND], authors: [issuer] });
        const stamps = await findStamps(relay, events.filter((event) => event.kind === ISSUANCE_KIND).map((event) => event.id));
        for (const event of [...events, ...stamps]) all.set(event.id, event);
        reached.push(url);
      }).catch(() => {}),
    ),
  );
  if (reached.length < 1) throw new Error("No relay could be reached.");
  const events = [...all.values()];
  const entries = events.filter((event) => event.kind === ISSUANCE_KIND);
  if (entries.length < 1) throw new Error("The relays have no log from this issuer.");

  const after = new Map();
  for (const entry of entries) {
    const before = entry.tags[0]?.[1] ?? "start";
    if (after.has(before)) throw new Error("This issuer has signed two different versions of its log. Ask them why before you rely on their cards.");
    after.set(before, entry);
  }
  const chain = [];
  for (let next = after.get("start"); next; next = after.get(next.id)) chain.push(next);
  if (chain.length < entries.length) throw new Error("The relays have only part of this log. Some entries are missing.");
  const stampOf = new Map(events.filter((event) => event.kind === STAMP_KIND).map((event) => [stampedId(event), event.content]));
  const log = JSON.stringify({ format: "album-issuance", version: 1, entries: chain.map((entry) => ({ entry, ...(stampOf.has(entry.id) ? { stamp: stampOf.get(entry.id) } : {}) })) });
  const read = readIssuanceFile(log);
  if (!read.ok) throw new Error(read.reason);

  const lists = events.filter((event) => event.kind === REVOCATION_KIND).sort((a, b) => b.created_at - a.created_at);
  const withdrawn = lists.map((list) => JSON.stringify({ format: "album-revocations", version: 1, list })).find((text) => readRevocationFile(text).ok) ?? null;
  const definitions = events.filter((event) => event.kind === DEFINITION_KIND && read.log.counts.has(event.id)).sort((a, b) => a.created_at - b.created_at);
  return { log, withdrawn, definitions, cards: read.log.awards.size, entries: chain.length, reached: reached.length };
}
