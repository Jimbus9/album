import { createRequire } from "node:module";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { renderPage } from "./page.mjs";

/**
 * The issuer's folder and what can be done with it. Everything is signed by the card engine; this only keeps the files.
 *
 *   private/   never publish: the locked issuer key, the card designs, and every card given (which names its holder)
 *   public/    publish all of it: the issuing log, the withdrawn list, the designs of cards given, and a page showing them
 */
const require = createRequire(import.meta.url);
const { createDefinition, createRevocationList, issueAward, packCard, publicKeyOf, readCard, readCardFile, readRevocationFile } = require("../.test-build/engine/protocol.js");
const { extendIssuanceLog, readIssuanceFile } = require("../.test-build/engine/issuance.js");
const { createVault, deriveKey, isStored, unlockVault } = require("../.test-build/vault.js");
const { albumKeys, albumWords, givingWords } = require("../.test-build/master.js");
const { cardLink } = require("../.test-build/links.js");
const { nip19 } = require("nostr-tools");

/** The format allows 2,000, but many Nostr relays refuse an event that big. */
const PER_ENTRY = 500;
export const npub = (key) => nip19.npubEncode(key);

export function paths(dir) {
  return {
    key: join(dir, "private", "issuer-key.json"),
    about: join(dir, "private", "issuer.json"),
    designs: join(dir, "private", "designs.json"),
    given: join(dir, "private", "given"),
    head: join(dir, "private", "log-head.txt"),
    log: join(dir, "public", "issuing-log.json"),
    withdrawn: join(dir, "public", "withdrawn.json"),
    cards: join(dir, "public", "cards.json"),
    page: join(dir, "public", "index.html"),
  };
}
/** Written beside the old file and then swapped in, so a crash can't leave half a file. */
export function save(file, text, mode = 0o644) {
  writeFileSync(file + ".new", text, { mode });
  renameSync(file + ".new", file);
}
const readOr = (file, other) => (existsSync(file) ? readFileSync(file, "utf8") : other);

/** A card key as Album shows it (npub…) or as 64 hex characters. */
export function readKey(text) {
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
export function handleFrom(title) {
  return title.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60).replace(/-+$/, "");
}

/** Keeps only the words for giving cards, worked out from the master. The master itself is never saved. */
export async function start(dir, { master, passcode, name, collection, album }) {
  const p = paths(dir);
  if (existsSync(p.key)) throw new Error("There is already an issuer in this folder.");
  const words = givingWords(master);
  const issuer = deriveKey(words, 0).publicKey;
  const old = readOr(p.log, null);
  if (old !== null) {
    const read = readIssuanceFile(old);
    if (!read.ok) throw new Error(read.reason);
    if (read.log.issuer !== issuer) throw new Error("The issuing log in this folder belongs to a different issuer key.");
  }
  mkdirSync(p.given, { recursive: true, mode: 0o700 });
  mkdirSync(join(dir, "public"), { recursive: true });
  save(p.about, JSON.stringify({ name, collection, album, issuer, ownKeys: albumKeys(albumWords(master)) }, null, 2), 0o600);
  // Last, because a folder with a key in it counts as set up.
  save(p.key, JSON.stringify((await createVault(words, passcode)).envelope), 0o600);
  return issuer;
}
export async function unlock(dir, passcode) {
  const envelope = JSON.parse(readOr(paths(dir).key, "null"));
  if (!isStored(envelope)) throw new Error("This folder has no issuer key. Run start first.");
  let words;
  try {
    words = (await unlockVault(envelope, passcode)).vault.words;
  } catch {
    throw new Error("That passcode doesn't open the issuer key.");
  }
  const { secretKey, publicKey } = deriveKey(words, 0);
  if (publicKey !== about(dir).issuer) throw new Error("The key in this folder doesn't match private/issuer.json.");
  return secretKey;
}
export function isMaster(dir, master) {
  return deriveKey(givingWords(master), 0).publicKey === about(dir).issuer;
}
export function about(dir) {
  const text = readOr(paths(dir).about, null);
  if (text === null) throw new Error("This folder isn't set up. Run start first.");
  return JSON.parse(text);
}

const slugOf = (definition) => definition.tags[0][1];
/** Every design signed so far, oldest first. The last with a given handle is the one in use. */
export function designs(dir) {
  return JSON.parse(readOr(paths(dir).designs, "[]"));
}
export function currentDesigns(dir) {
  return [...new Map(designs(dir).map((item) => [slugOf(item), item])).values()];
}
export function addDesign(dir, secretKey, fields, now) {
  const { name, collection } = about(dir);
  const slug = handleFrom(fields.title);
  if (!slug) throw new Error("The card's name needs at least one letter from a to z, or a number.");
  const before = designs(dir);
  const version = String(before.filter((item) => slugOf(item) === slug).length + 1);
  const { title, description, category, criteria } = fields;
  const definition = createDefinition(secretKey, slug, { title, description, category, issuerName: name, collection, criteria, criteriaVersion: version }, now);
  save(paths(dir).designs, JSON.stringify([...before, definition], null, 2), 0o600);
  return { slug, version, definition };
}

/** Every card given, read back and checked. */
export function givenCards(dir) {
  const { given } = paths(dir);
  const { issuer } = about(dir);
  return readdirSync(given)
    .filter((file) => file.endsWith(".json"))
    .sort()
    .map((file) => {
      const read = readCardFile(readFileSync(join(given, file), "utf8"));
      if (!read.ok || read.card.issuer !== issuer) throw new Error("private/given/" + file + " isn't a card from this issuer. " + (read.ok ? "" : read.reason));
      return { ...read.card, file };
    });
}
export function readLog(dir) {
  const raw = readOr(paths(dir).log, null);
  const head = readOr(paths(dir).head, null);
  const lost = "Put back the newest copy: carrying on without it would look like hiding cards, and Album would refuse the log.";
  if (raw === null) {
    if (head !== null) throw new Error("public/issuing-log.json is missing. " + lost);
    return { raw, log: null };
  }
  const read = readIssuanceFile(raw);
  if (!read.ok) throw new Error(read.reason);
  if (read.log.issuer !== about(dir).issuer) throw new Error("The issuing log in this folder belongs to a different issuer key.");
  if (head !== null && !read.log.entryIds.includes(head)) throw new Error("public/issuing-log.json is an old copy. " + lost);
  return { raw, log: read.log };
}
export function withdrawnIds(dir) {
  const raw = readOr(paths(dir).withdrawn, null);
  if (raw === null) return [];
  const read = readRevocationFile(raw);
  if (!read.ok) throw new Error(read.reason);
  if (read.issuer !== about(dir).issuer) throw new Error("The withdrawn list in this folder belongs to a different issuer key.");
  return read.revoked;
}

/** Remembers the newest entry in private/, so a missing or old log is noticed. */
export function saveLog(dir, raw) {
  save(paths(dir).log, raw);
  save(paths(dir).head, readIssuanceFile(raw).log.entryIds.at(-1), 0o600);
}

/**
 * Works out which cards would be given, and refuses the whole list if any line is wrong.
 * A card to one of the issuer's own Album keys is self-certified, but the format has no way to say so yet, and it would
 * look like someone else vouched for its holder. So it is refused.
 */
export function planCards(dir, slug, people, { again = false } = {}) {
  const definition = currentDesigns(dir).find((item) => slugOf(item) === slug);
  if (!definition) throw new Error('There is no card called "' + slug + '". Make it with design first.');
  if (people.length < 1) throw new Error("Nobody to give a card to.");
  const withdrawn = new Set(withdrawnIds(dir));
  const ownKeys = new Set(about(dir).ownKeys);
  const has = new Set(givenCards(dir).filter((card) => card.slug === slug && !withdrawn.has(card.id)).map((card) => card.holder));
  const plan = people.map(({ holder, claim }, i) => {
    const where = people.length > 1 ? "Line " + (i + 1) + ": " : "";
    let key;
    try {
      key = readKey(holder);
    } catch (error) {
      throw new Error(where + error.message);
    }
    if (ownKeys.has(key)) throw new Error(where + "that card key is from your own Album. A card you give yourself has to say it's self-certified, and this one couldn't yet. Nothing was signed.");
    if (!claim?.trim()) throw new Error(where + "there is nothing for the card to say.");
    if (has.has(key) && !again) throw new Error(where + "that person already has this card. Add --again to give another.");
    has.add(key);
    return { holder: key, claim: claim.trim() };
  });
  return { definition, plan };
}
/**
 * Signs the cards, saves them, then puts every card not yet on the log onto it. If it stops half way, the cards that
 * were saved go onto the log next time, so no saved card is left off.
 */
export function giveCards(dir, secretKey, { definition, plan }, now) {
  const { log } = readLog(dir);
  if (log && now < log.headCreatedAt) throw new Error("This computer's clock is behind the last entry in the log. Put it right first.");
  const p = paths(dir);
  const { album } = about(dir);
  // All signed and read back before any is saved, so a line that can't be a card stops everything.
  const signed = plan.map(({ holder, claim }) => {
    const award = issueAward(secretKey, definition, holder, { claim }, now);
    const read = readCard(definition, award);
    if (!read.ok) throw new Error(read.reason);
    return award;
  });
  const cards = signed.map((award, i) => {
    const file = packCard(definition, award);
    const name = slugOf(definition) + "-" + award.id.slice(0, 16);
    const link = cardLink(album, file);
    save(join(p.given, name + ".txt"), link + "\n", 0o600);
    save(join(p.given, name + ".json"), file, 0o600);
    return { id: award.id, name, link, holder: plan[i].holder, claim: plan[i].claim };
  });
  logMissing(dir, secretKey, now);
  // Signed again each time, so a card received today has a list as new as it is.
  writeWithdrawn(dir, secretKey, withdrawnIds(dir), now);
  publish(dir, now);
  return cards;
}
export function missingFromLog(dir) {
  const { log } = readLog(dir);
  return givenCards(dir).filter((card) => !log?.awards.has(card.id));
}
function logMissing(dir, secretKey, now) {
  const missing = missingFromLog(dir);
  let { raw } = readLog(dir);
  for (let at = 0; at < missing.length; at += PER_ENTRY) {
    const groups = new Map();
    for (const card of missing.slice(at, at + PER_ENTRY)) {
      const def = card.events.definition.id;
      groups.set(def, [...(groups.get(def) ?? []), card.id]);
    }
    // Sorted, so the order says nothing about who was given what.
    raw = extendIssuanceLog(secretKey, raw, [...groups].map(([def, awards]) => ({ def, awards: awards.sort() })), now);
  }
  if (missing.length > 0) saveLog(dir, raw);
}
function writeWithdrawn(dir, secretKey, ids, now) {
  save(paths(dir).withdrawn, createRevocationList(secretKey, ids, now));
}
/** Finds a given card from its id, the start of its id, or its file name. */
export function findCard(dir, text) {
  const wanted = text.trim().replace(/^.*[\\/]/, "").replace(/\.(json|txt)$/, "");
  const found = givenCards(dir).filter((card) => card.file === wanted + ".json" || (/^[0-9a-f]{8,64}$/.test(wanted) && card.id.startsWith(wanted)));
  if (found.length !== 1) throw new Error(found.length ? "More than one card starts like that." : "No card given from this folder matches that.");
  return found[0];
}
export function withdraw(dir, secretKey, id, now) {
  const ids = withdrawnIds(dir);
  if (ids.includes(id)) throw new Error("That card is already withdrawn.");
  writeWithdrawn(dir, secretKey, [...ids, id], now);
  publish(dir, now);
}

/** Rewrites the page and the designs of cards given. A design nobody has been given stays private. */
export function publish(dir, now) {
  const p = paths(dir);
  const { log } = readLog(dir);
  if (!log) return;
  const used = designs(dir).filter((item) => log.counts.has(item.id));
  save(p.cards, JSON.stringify({ format: "album-designs", version: 1, definitions: used }));
  const withdrawn = withdrawnIds(dir);
  const { name, issuer } = about(dir);
  const cards = used.map((item) => ({
    ...JSON.parse(item.content),
    id: item.id,
    given: log.counts.get(item.id),
    withdrawn: withdrawn.filter((id) => log.awards.get(id)?.def === item.id).length,
  }));
  save(p.page, renderPage({ name, npub: npub(issuer), cards, total: log.awards.size, entries: log.entryIds.length, last: log.headCreatedAt, now }));
}
