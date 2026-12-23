import { finalizeEvent, serializeEvent, verifyEvent } from "nostr-tools";
import { copyEvent, isHex64, type StoredEvent } from "./schema";
import { readStamp } from "./stamp";

/**
 * The issuing log: an issuer's public list of every card it has given, without saying to whom.
 * Described in docs/card-format.md.
 *
 * It is a chain of signed entries. Each entry lists newly given award ids by card definition and names the entry
 * before it, so the past can't be changed without breaking the chain. Each entry can carry an OpenTimestamps proof.
 */
export const ISSUANCE_FORMAT = "album-issuance";
export const ISSUANCE_KIND = 8111;
export const MAX_ISSUANCE_FILE = 6_000_000;
const MAX_ENTRIES = 1_000;
const MAX_PER_ENTRY = 2_000;
const MAX_LISTED = 20_000;

/** New awards of one card definition. Both are event ids. */
export type IssuedGroup = { def: string; awards: string[] };
export type ListedAward = { def: string; listedAt: number; block?: number };
export type IssuanceLog = {
  issuer: string;
  /** Every entry's id, oldest first. The last one is the head. */
  entryIds: string[];
  headCreatedAt: number;
  awards: Map<string, ListedAward>;
  /** How many awards are listed for each definition id. */
  counts: Map<string, number>;
};
export type IssuanceReadResult = { ok: true; log: IssuanceLog } | { ok: false; reason: string };
type Link = { entry: StoredEvent; stamp?: string };

const MALFORMED = { ok: false, reason: "The issuing log is malformed." } as const;

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}
function readGroups(content: string): IssuedGroup[] | null {
  let x: unknown;
  try {
    x = JSON.parse(content);
  } catch {
    return null;
  }
  if (!isRecord(x) || x.v !== 1 || !Array.isArray(x.issued) || x.issued.length < 1) return null;
  let total = 0;
  const groups: IssuedGroup[] = [];
  for (const group of x.issued) {
    if (!isRecord(group) || !isHex64(group.def) || !Array.isArray(group.awards) || group.awards.length < 1) return null;
    total += group.awards.length;
    if (total > MAX_PER_ENTRY || !group.awards.every(isHex64)) return null;
    groups.push({ def: group.def, awards: group.awards as string[] });
  }
  return groups;
}
/** Checked by hand because an entry may be longer than a card event. Returns a clean copy. */
function readEntry(x: unknown): StoredEvent | null {
  if (!isRecord(x) || !isHex64(x.id) || !isHex64(x.pubkey) || typeof x.sig !== "string" || !/^[0-9a-f]{128}$/.test(x.sig)) return null;
  if (x.kind !== ISSUANCE_KIND || typeof x.content !== "string") return null;
  if (typeof x.created_at !== "number" || !Number.isSafeInteger(x.created_at) || x.created_at < 0 || x.created_at >= 100_000_000_000) return null;
  if (!Array.isArray(x.tags) || x.tags.length > 1) return null;
  const tag = x.tags[0] as unknown;
  if (tag !== undefined && !(Array.isArray(tag) && tag.length === 2 && tag[0] === "prev" && isHex64(tag[1]))) return null;
  return copyEvent(x as unknown as StoredEvent);
}

/** Fully checks a log: every signature, one issuer, an unbroken chain, no card listed twice, and that each stamp is about its entry. */
export function readIssuanceFile(raw: string): IssuanceReadResult {
  if (raw.length > MAX_ISSUANCE_FILE) return { ok: false, reason: "The issuing log is too large." };
  let x: unknown;
  try {
    x = JSON.parse(raw);
  } catch {
    x = undefined;
  }
  if (!isRecord(x) || x.format !== ISSUANCE_FORMAT || x.version !== 1) return { ok: false, reason: "This is not an issuing log." };
  if (!Array.isArray(x.entries) || x.entries.length < 1 || x.entries.length > MAX_ENTRIES) return MALFORMED;
  const entryIds: string[] = [];
  const awards = new Map<string, ListedAward>();
  const counts = new Map<string, number>();
  let issuer = "";
  let last = 0;
  for (const link of x.entries) {
    if (!isRecord(link) || (link.stamp !== undefined && typeof link.stamp !== "string")) return MALFORMED;
    const entry = readEntry(link.entry);
    const groups = entry && readGroups(entry.content);
    if (!entry || !groups) return MALFORMED;
    issuer ||= entry.pubkey;
    if (entry.pubkey !== issuer) return { ok: false, reason: "The issuing log mixes entries from different issuers." };
    if (entry.tags[0]?.[1] !== entryIds.at(-1) || entry.created_at < last) return { ok: false, reason: "The issuing log's entries don't follow on from each other. Some may be missing or changed." };
    let valid = false;
    try {
      valid = verifyEvent(copyEvent(entry));
    } catch {
      // Not valid.
    }
    if (!valid) return { ok: false, reason: "The issuing log's signature does not match." };
    let block: number | undefined;
    if (link.stamp !== undefined) {
      const stamp = readStamp(entry.id, link.stamp as string);
      if (!stamp.ok) return { ok: false, reason: "A date stamp in the issuing log is damaged or belongs to something else." };
      block = stamp.block;
    }
    for (const group of groups) {
      for (const id of group.awards) {
        if (awards.has(id)) return { ok: false, reason: "The issuing log lists the same card twice." };
        awards.set(id, { def: group.def, listedAt: entry.created_at, ...(block !== undefined ? { block } : {}) });
      }
      counts.set(group.def, (counts.get(group.def) ?? 0) + group.awards.length);
    }
    if (awards.size > MAX_LISTED) return { ok: false, reason: "The issuing log is too large." };
    entryIds.push(entry.id);
    last = entry.created_at;
  }
  return { ok: true, log: { issuer, entryIds, headCreatedAt: last, awards, counts } };
}

function linksOf(raw: string): Link[] {
  return (JSON.parse(raw) as { entries: Link[] }).entries;
}
function pack(entries: Link[]): string {
  return JSON.stringify({ format: ISSUANCE_FORMAT, version: 1, entries });
}
/** Issuer side: adds an entry to a log, or starts one when `raw` is null. Returns the new file. */
export function extendIssuanceLog(secretKey: string, raw: string | null, issued: IssuedGroup[], createdAt: number): string {
  let entries: Link[] = [];
  let tags: string[][] = [];
  if (raw !== null) {
    const read = readIssuanceFile(raw);
    if (!read.ok) throw new Error(read.reason);
    entries = linksOf(raw);
    tags = [["prev", read.log.entryIds[read.log.entryIds.length - 1]]];
  }
  if (!isHex64(secretKey)) throw new Error("Invalid key.");
  const key = Uint8Array.from({ length: 32 }, (_, i) => parseInt(secretKey.slice(i * 2, i * 2 + 2), 16));
  const entry = copyEvent(finalizeEvent({ kind: ISSUANCE_KIND, created_at: createdAt, tags, content: JSON.stringify({ v: 1, issued }) }, key));
  const next = pack([...entries, { entry }]);
  const check = readIssuanceFile(next);
  if (!check.ok) throw new Error(check.reason);
  return next;
}
/** The exact text to save as a file and give to `ots stamp`. Its SHA-256 is the entry's id. */
export function textToStamp(raw: string, entryId: string): string {
  const link = linksOf(raw).find((item) => item.entry.id === entryId);
  if (!link) throw new Error("No such entry.");
  return serializeEvent(copyEvent(link.entry));
}
/** Issuer side: puts an .ots proof (in base64) beside its entry, replacing an earlier one. */
export function addStamp(raw: string, entryId: string, stamp: string): string {
  if (!readStamp(entryId, stamp).ok) throw new Error("That date stamp isn't for this entry.");
  return pack(linksOf(raw).map((item) => (item.entry.id === entryId ? { entry: item.entry, stamp } : item)));
}
