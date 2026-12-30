import { sha256 } from "@noble/hashes/sha2.js";
import { ripemd160, sha1 } from "@noble/hashes/legacy.js";
import { readStamp } from "./engine/stamp";
import { b64, unb64 } from "./vault";

/**
 * Date stamps from OpenTimestamps (https://opentimestamps.org). A free public calendar takes the entry's hash, and some
 * hours later can show it was inside a Bitcoin block. Only the hash is sent.
 */
type Bytes = Uint8Array<ArrayBuffer>;
type Pending = { path: Bytes; message: Bytes; calendar: string };
const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const unhex = (text: string): Bytes => Uint8Array.from(text.match(/../g) ?? [], (pair) => parseInt(pair, 16));
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
function concat(...parts: Uint8Array[]): Bytes {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

export const CALENDARS = ["https://a.pool.opentimestamps.org", "https://b.pool.opentimestamps.org", "https://a.pool.eternitywall.com"];
/** A stamp names the calendar to go back to. Only these are asked. */
const KNOWN = /^https:\/\/[a-z0-9.-]+\.calendar\.(opentimestamps\.org|eternitywall\.com|catallaxy\.com)$/;
const EXPLORERS = ["https://mempool.space/api", "https://blockstream.info/api"];
const HEAD = unhex("004f70656e54696d657374616d7073000050726f6f6600bf89e2e884e8929401" + "08");
const PENDING = "83dfe30d2ef90c8e";
const HEADERS = { Accept: "application/vnd.opentimestamps.v1" };

async function ask(fetcher: typeof fetch, url: string, options: RequestInit = {}): Promise<Bytes> {
  const response = await fetcher(url, { ...options, redirect: "error", signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(url + " answered " + response.status);
  return new Uint8Array(await response.arrayBuffer());
}

export function inBlock(digest: string, stamp?: string): boolean {
  const read = stamp ? readStamp(digest, stamp) : null;
  return !!read?.ok && read.block !== undefined;
}

/** Sends a hash to the calendars. Returns a stamp (base64) that waits for a block. */
export async function requestStamp(digest: string, fetcher: typeof fetch = fetch): Promise<string> {
  const answers = await Promise.allSettled(
    CALENDARS.map(async (url) => {
      const body = await ask(fetcher, url + "/digest", { method: "POST", headers: HEADERS, body: unhex(digest) });
      if (!readStamp(digest, join(digest, [body])).ok) throw new Error(url + " sent something that isn't a stamp");
      return body;
    }),
  );
  const good = answers.filter((item) => item.status === "fulfilled").map((item) => item.value);
  if (good.length < 1) throw new Error("No calendar could be reached.");
  return join(digest, good);
}
/** Several branches under one hash: each but the last is marked with ff. */
function join(digest: string, branches: Uint8Array[]): string {
  const parts = branches.flatMap((branch, i) => (i < branches.length - 1 ? [Uint8Array.of(0xff), branch] : [branch]));
  return b64(concat(HEAD, unhex(digest), ...parts));
}

/** Every place in a stamp that is waiting on a calendar: the steps to it, the hash reached and the calendar. */
export function pendingIn(stamp: string): Pending[] {
  const bytes = unb64(stamp);
  const found: Pending[] = [];
  let at = HEAD.length + 32;
  const take = (n: number) => bytes.subarray(at, (at += n));
  const block = () => {
    let length = 0;
    for (let shift = 0; ; shift += 7) {
      const byte = take(1)[0];
      length += (byte & 0x7f) * 2 ** shift;
      if (byte < 0x80) return take(length);
    }
  };
  const step = (tag: number, message: Bytes, path: Bytes) => {
    if (tag === 0x00) {
      const kind = hex(take(8));
      const payload = block();
      if (kind === PENDING) found.push({ path, message, calendar: text(payload.subarray(1)) });
      return;
    }
    const from = at - 1;
    let next: Bytes;
    if (tag === 0xf0) next = concat(message, block());
    else if (tag === 0xf1) next = concat(block(), message);
    else next = concat((tag === 0x08 ? sha256 : tag === 0x03 ? ripemd160 : sha1)(message));
    walk(next, concat(path, bytes.subarray(from, at)));
  };
  const walk = (message: Bytes, path: Bytes) => {
    let tag = take(1)[0];
    for (; tag === 0xff; tag = take(1)[0]) step(take(1)[0], message, path);
    step(tag, message, path);
  };
  walk(bytes.subarray(HEAD.length, HEAD.length + 32), new Uint8Array(0));
  return found;
}

/** Looks the named block up on a public block explorer and compares it with what the stamp says. */
async function blockMatches(block: number, merkleRoot: string | undefined, fetcher: typeof fetch): Promise<boolean> {
  let problem = "";
  for (const base of EXPLORERS) {
    try {
      const hash = text(await ask(fetcher, base + "/block-height/" + block)).trim();
      if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error("bad answer");
      return JSON.parse(text(await ask(fetcher, base + "/block/" + hash))).merkle_root === merkleRoot;
    } catch (error) {
      problem = (error as Error).message;
    }
  }
  throw new Error("Couldn't look up block " + block + ". " + problem);
}

/** Asks the calendars whether a waiting stamp has reached a block. Returns the finished stamp, or null if not yet. */
export async function finishStamp(digest: string, stamp: string, fetcher: typeof fetch = fetch): Promise<string | null> {
  if (!readStamp(digest, stamp).ok) throw new Error("That date stamp isn't for this entry.");
  for (const { path, message, calendar } of pendingIn(stamp)) {
    if (!KNOWN.test(calendar)) continue;
    let answer: Bytes;
    try {
      answer = await ask(fetcher, calendar + "/timestamp/" + hex(message), { headers: HEADERS });
    } catch {
      continue; // Not in a block yet, or not reachable. Another calendar may do.
    }
    const next = join(digest, [concat(path, answer)]);
    const read = readStamp(digest, next);
    if (read.ok && read.block !== undefined && (await blockMatches(read.block, read.merkleRoot, fetcher))) return next;
  }
  return null;
}
