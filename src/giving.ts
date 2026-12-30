import { nip19 } from "nostr-tools";
import { createDefinition, createRevocationList, issueAward, packCard, publicKeyOf, readCard, readRevocationFile, type CardCategory, type CardDefinition } from "./engine/protocol";
import { addStamp, extendIssuanceLog, readIssuanceFile } from "./engine/issuance";
import { isHex64, isStoredEvent, type StoredEvent } from "./engine/schema";
import { cardLink } from "./links";
import { albumKeys, albumWords, givingWords } from "./master";
import { finishStamp, inBlock, requestStamp } from "./ots";
import { RELAYS, assemble, gather, type PublicFiles, type SocketClass } from "./relays";
import { cleanWords, deriveKey, openWithWords, sealWithWords, wordsValid } from "./vault";

/**
 * Giving cards. The first half is the steps every issuer takes, shared by Album's Give section and the typed tool
 * (issuer/desk.mjs). The second half is what the Give section keeps, as one value that is changed all at once.
 */

/** The format allows 2,000, but many Nostr relays refuse an event that big. */
const PER_ENTRY = 500;
export type Fields = Pick<CardDefinition, "title" | "description" | "criteria"> & { category: CardCategory };
export type Person = { holder: string; claim: string };

/** A card key as Album shows it (npub…) or as 64 hex characters. */
export function readKey(text: string): string {
  const input = text.trim();
  if (/^[0-9a-f]{64}$/i.test(input)) return input.toLowerCase();
  try {
    const decoded = nip19.decode(input);
    if (decoded.type === "npub") return decoded.data;
  } catch {
    // Not a key.
  }
  // Not repeated back: someone may have pasted a secret by mistake.
  throw new Error("That isn't a card key. It should start with npub1.");
}
export function handleFrom(title: string): string {
  return title.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60).replace(/-+$/, "");
}
export const slugOf = (definition: StoredEvent) => definition.tags[0][1];
/** The last design with a given handle is the one in use. */
export function currentDesigns(designs: StoredEvent[]): StoredEvent[] {
  return [...new Map(designs.map((item) => [slugOf(item), item])).values()];
}
/** Signs a new design, or the next version of one that has the same handle. */
export function makeDesign(secretKey: string, before: StoredEvent[], issuer: { name: string; collection: string }, fields: Fields, now: number) {
  const slug = handleFrom(fields.title);
  if (!slug) throw new Error("The card's name needs at least one letter from a to z, or a number.");
  const version = String(before.filter((item) => slugOf(item) === slug).length + 1);
  const { title, description, category, criteria } = fields;
  const definition = createDefinition(secretKey, slug, { title, description, category, issuerName: issuer.name, collection: issuer.collection, criteria, criteriaVersion: version }, now);
  return { slug, version, definition };
}
/**
 * Works out which cards would be given, and refuses the whole list if any line is wrong. `has` is the holders who have
 * this card already. A card to one of the issuer's own Album keys is self-certified, but the format has no way to say so
 * yet, and it would look like someone else vouched for its holder. So it is refused.
 */
export function planAwards(people: Person[], has: Set<string>, ownKeys: Set<string>, again = false): Person[] {
  if (people.length < 1) throw new Error("Nobody to give a card to.");
  const taken = new Set(has);
  return people.map(({ holder, claim }, i) => {
    const where = people.length > 1 ? "Line " + (i + 1) + ": " : "";
    let key: string;
    try {
      key = readKey(holder);
    } catch (error) {
      throw new Error(where + (error as Error).message);
    }
    if (ownKeys.has(key)) throw new Error((where ? where + "that" : "That") + " card key is from your own Album. A card you give yourself has to say it's self-certified, and this one couldn't yet. Nothing was signed.");
    if (!claim?.trim()) throw new Error(where + "there is nothing for the card to say.");
    if (taken.has(key) && !again) throw new Error(where + "that person already has this card. Add --again to give another.");
    taken.add(key);
    return { holder: key, claim: claim.trim() };
  });
}
/** Signs every card and reads each back, before any is saved, so one that can't be a card stops everything. */
export function signAwards(secretKey: string, definition: StoredEvent, plan: Person[], now: number): StoredEvent[] {
  return plan.map(({ holder, claim }) => {
    const award = issueAward(secretKey, definition, holder, { claim }, now);
    const read = readCard(definition, award);
    if (!read.ok) throw new Error(read.reason);
    return award;
  });
}
/** Puts cards on the log, in as many entries as it takes. */
export function logAwards(secretKey: string, raw: string | null, awards: { id: string; def: string }[], now: number): string | null {
  let next = raw;
  for (let at = 0; at < awards.length; at += PER_ENTRY) {
    const groups = new Map<string, string[]>();
    for (const { id, def } of awards.slice(at, at + PER_ENTRY)) groups.set(def, [...(groups.get(def) ?? []), id]);
    // Sorted, so the order says nothing about who was given what.
    next = extendIssuanceLog(secretKey, next, [...groups].map(([def, ids]) => ({ def, awards: ids.sort() })), now);
  }
  return next;
}
export const CLOCK_BEHIND = "This device's clock is behind the last entry in the log. Put it right first.";

/** Everything the Give section keeps. It is stored locked with its own passcode, apart from the person's cards. */
export type Giver = {
  v: 1;
  /** The words for giving cards. Never the master, and never the Album's. */
  words: string;
  name: string;
  collection: string;
  /** The first card keys of the Album made from the same master, so a card to yourself is noticed. */
  ownKeys: string[];
  designs: StoredEvent[];
  awards: StoredEvent[];
  log: string | null;
  withdrawn: string | null;
  /** Changes since the last backup file. */
  unsaved: number;
};
export type GivenCard = { id: string; title: string; claim: string; holder: string; at: number; withdrawn: boolean; link: string };

const secretOf = (giver: Giver) => deriveKey(giver.words, 0).secretKey;
export const issuerOf = (giver: Giver) => deriveKey(giver.words, 0).publicKey;
export function startGiver(master: string, name: string, collection: string): Giver {
  const clean = cleanWords(master);
  if (!wordsValid(clean)) throw new Error("Those aren't 12 valid words.");
  return { v: 1, words: givingWords(clean), name: name.trim(), collection: collection.trim() || name.trim(), ownKeys: albumKeys(albumWords(clean)), designs: [], awards: [], log: null, withdrawn: null, unsaved: 0 };
}
export function parseGiver(x: unknown): Giver {
  const g = x as Partial<Giver> | null;
  const text = (value: unknown) => typeof value === "string" && value.length > 0;
  if (!g || g.v !== 1 || !text(g.words) || !wordsValid(g.words!) || !text(g.name) || !text(g.collection) || !Array.isArray(g.ownKeys) || !g.ownKeys.every(isHex64)) throw new Error("Invalid record.");
  const issuer = deriveKey(g.words!, 0).publicKey;
  const events = (list: unknown): list is StoredEvent[] => Array.isArray(list) && list.every((item) => isStoredEvent(item) && item.pubkey === issuer);
  if (!events(g.designs) || !events(g.awards)) throw new Error("Invalid record.");
  if (g.log !== null) {
    const read = readIssuanceFile(String(g.log));
    if (!read.ok || read.log.issuer !== issuer) throw new Error("Invalid record.");
  }
  if (g.withdrawn !== null) {
    const read = readRevocationFile(String(g.withdrawn));
    if (!read.ok || read.issuer !== issuer) throw new Error("Invalid record.");
  }
  return { v: 1, words: g.words!, name: g.name!, collection: g.collection!, ownKeys: g.ownKeys, designs: g.designs, awards: g.awards, log: g.log ?? null, withdrawn: g.withdrawn ?? null, unsaved: Number.isSafeInteger(g.unsaved) ? g.unsaved! : 0 };
}

function logOf(giver: Giver) {
  if (giver.log === null) return null;
  const read = readIssuanceFile(giver.log);
  if (!read.ok) throw new Error(read.reason);
  return read.log;
}
function withdrawnIds(giver: Giver): string[] {
  if (giver.withdrawn === null) return [];
  const read = readRevocationFile(giver.withdrawn);
  if (!read.ok) throw new Error(read.reason);
  return read.revoked;
}
const changed = (giver: Giver, change: Partial<Giver>): Giver => ({ ...giver, ...change, unsaved: giver.unsaved + 1 });
const defOf = (award: StoredEvent) => award.tags.find((tag) => tag[0] === "def")?.[1] ?? "";
const holderOf = (award: StoredEvent) => award.tags.find((tag) => tag[0] === "p")?.[1] ?? "";

export function addDesign(giver: Giver, fields: Fields, now: number): Giver {
  const { definition } = makeDesign(secretOf(giver), giver.designs, giver, fields, now);
  return changed(giver, { designs: [...giver.designs, definition] });
}
/** How many of each design are on the log. */
export function countGiven(giver: Giver, definition: StoredEvent): number {
  const log = logOf(giver);
  return giver.designs.filter((item) => slugOf(item) === slugOf(definition)).reduce((sum, item) => sum + (log?.counts.get(item.id) ?? 0), 0);
}
/** Every card given from here, newest first. `album` is the address card links open. */
export function givenCards(giver: Giver, album: string): GivenCard[] {
  const gone = new Set(withdrawnIds(giver));
  const cards: GivenCard[] = [];
  for (const award of giver.awards) {
    const definition = giver.designs.find((item) => item.id === defOf(award));
    const read = readCard(definition, award);
    if (!read.ok) continue;
    cards.push({ id: award.id, title: read.card.definition.title, claim: read.card.claims.claim, holder: read.card.holder, at: award.created_at, withdrawn: gone.has(award.id), link: cardLink(album, packCard(definition!, award)) });
  }
  return cards.reverse();
}
/** Checks a card before the person is asked to sign it. Throws with the reason if it can't be given. */
export function planCard(giver: Giver, definition: StoredEvent, person: Person, moreOwnKeys: string[] = []): Person {
  const gone = new Set(withdrawnIds(giver));
  const same = new Set(giver.designs.filter((item) => slugOf(item) === slugOf(definition)).map((item) => item.id));
  const has = new Set(giver.awards.filter((award) => same.has(defOf(award)) && !gone.has(award.id)).map(holderOf));
  if (has.has(readKey(person.holder))) throw new Error("That person already has this card. Withdraw it first if you want to give it again.");
  return planAwards([person], has, new Set([issuerOf(giver), ...giver.ownKeys, ...moreOwnKeys]))[0];
}
export function giveCard(giver: Giver, definition: StoredEvent, plan: Person, now: number): { giver: Giver; id: string } {
  const log = logOf(giver);
  if (log && now < log.headCreatedAt) throw new Error(CLOCK_BEHIND);
  const key = secretOf(giver);
  const [award] = signAwards(key, definition, [plan], now);
  const next = changed(giver, {
    awards: [...giver.awards, award],
    log: logAwards(key, giver.log, [{ id: award.id, def: definition.id }], now),
    // Signed again each time, so a card received today has a list as new as it is.
    withdrawn: createRevocationList(key, withdrawnIds(giver), now),
  });
  return { giver: next, id: award.id };
}
export function withdrawCard(giver: Giver, id: string, now: number): Giver {
  const ids = withdrawnIds(giver);
  if (ids.includes(id)) return giver;
  return changed(giver, { withdrawn: createRevocationList(secretOf(giver), [...ids, id], now) });
}
/** What gets posted. A design nobody has been given stays private. Null until a card has been given. */
export function publicFiles(giver: Giver): PublicFiles | null {
  const log = logOf(giver);
  if (!log || giver.log === null || giver.withdrawn === null) return null;
  return { log: giver.log, withdrawn: giver.withdrawn, cards: JSON.stringify({ definitions: giver.designs.filter((item) => log.counts.has(item.id)) }) };
}

/**
 * Catches up with what this issuer has on Nostr. Without this, a second phone or a phone set up again would start a
 * second version of the log, and Album would refuse both. So it is done before every card, and it needs most relays to answer.
 */
export async function catchUp(giver: Giver, now: number, relays = RELAYS, Socket: SocketClass = WebSocket): Promise<Giver> {
  const key = secretOf(giver);
  const { events, reached, asked } = await gather(publicKeyOf(key), relays, Socket);
  if (reached * 2 <= asked) throw new Error("Only " + reached + " of " + asked + " Nostr servers answered, which isn't enough to be sure your log is up to date. Nothing was signed. Try again later.");
  const ours: { entry: StoredEvent; stamp?: string }[] = giver.log === null ? [] : JSON.parse(giver.log).entries;
  const known = new Set(ours.map((link) => link.entry.id));
  let next = giver;
  if (events.some((event) => event.kind === 8111 && !known.has(event.id))) {
    let copy;
    try {
      copy = assemble([...events, ...ours.map((link) => link.entry)]);
    } catch (error) {
      throw new Error("Your log on Nostr doesn't match the one here. Nothing was signed. " + (error as Error).message);
    }
    let log = copy.log;
    for (const { entry, stamp } of ours) if (inBlock(entry.id, stamp)) log = addStamp(log, entry.id, stamp!);
    next = changed(next, { log });
  }
  const designs = new Set(giver.designs.map((item) => item.id));
  const newDesigns = events.filter((event) => event.kind === 30110 && !designs.has(event.id) && isStoredEvent(event));
  if (newDesigns.length > 0) next = changed(next, { designs: [...giver.designs, ...newDesigns].sort((a, b) => a.created_at - b.created_at) });
  const mine = withdrawnIds(giver);
  const theirs = events
    .filter((event) => event.kind === 30111)
    .map((list) => readRevocationFile(JSON.stringify({ format: "album-revocations", version: 1, list })))
    .flatMap((read) => (read.ok ? read.revoked : []));
  const all = [...new Set([...mine, ...theirs])];
  if (all.length > mine.length || (next.log !== null && next.withdrawn === null)) next = changed(next, { withdrawn: createRevocationList(key, all, now) });
  return next;
}
/** Asks for a date stamp for each entry without one, and finishes any that have reached a Bitcoin block. */
export async function stampLog(giver: Giver, fetcher: typeof fetch = fetch): Promise<{ log: string | null; waiting: number; problem?: string }> {
  let log = giver.log;
  let waiting = 0;
  let problem: string | undefined;
  for (const { entry, stamp } of log === null ? [] : (JSON.parse(log).entries as { entry: StoredEvent; stamp?: string }[])) {
    if (inBlock(entry.id, stamp)) continue;
    try {
      const next = stamp ? await finishStamp(entry.id, stamp, fetcher) : await requestStamp(entry.id, fetcher);
      if (next) log = addStamp(log!, entry.id, next);
      if (!stamp || !next) waiting++;
    } catch (error) {
      problem = (error as Error).message;
    }
  }
  return { log, waiting, ...(problem ? { problem } : {}) };
}
/** Puts stamps got while other things may have changed onto the log as it is now. */
export function takeStamps(giver: Giver, stamped: string | null): Giver {
  if (giver.log === null || stamped === null) return giver;
  const have = new Set((JSON.parse(giver.log).entries as { entry: StoredEvent }[]).map((link) => link.entry.id));
  let log = giver.log;
  for (const { entry, stamp } of JSON.parse(stamped).entries as { entry: StoredEvent; stamp?: string }[]) if (stamp && have.has(entry.id)) log = addStamp(log, entry.id, stamp);
  return { ...giver, log };
}

/** A backup of the Give section, which only the master or giving words open. The master doesn't bring any of this back. */
const BACKUP = "album-giving-backup";
export async function makeGiverBackup(giver: Giver): Promise<string> {
  return JSON.stringify({ format: BACKUP, version: 1, ...(await sealWithWords(giver.words, BACKUP, { ...giver, unsaved: 0 })) });
}
export async function readGiverBackup(raw: string, words: string): Promise<Giver> {
  let x: { format?: unknown; version?: unknown; iv?: unknown; data?: unknown } | null = null;
  try {
    x = JSON.parse(raw);
  } catch {
    // Not a backup.
  }
  if (x?.format !== BACKUP || x.version !== 1) throw new Error("That isn't a backup of a Give section.");
  let giver: Giver;
  try {
    giver = parseGiver(await openWithWords(words, BACKUP, String(x.iv), String(x.data)));
  } catch {
    throw new Error("This backup was made with different master words, or it's damaged.");
  }
  if (giver.words !== words) throw new Error("This backup was made with different master words.");
  return giver;
}
