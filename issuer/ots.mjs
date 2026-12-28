import { createRequire } from "node:module";

/**
 * Date stamps from OpenTimestamps (https://opentimestamps.org). A free public calendar takes the entry's hash, and some
 * hours later can show it was inside a Bitcoin block. Only the hash is sent.
 */
const require = createRequire(import.meta.url);
const { readStamp } = require("../.test-build/engine/stamp.js");
const { sha256 } = require("@noble/hashes/sha2.js");
const { ripemd160, sha1 } = require("@noble/hashes/legacy.js");

export const CALENDARS = ["https://a.pool.opentimestamps.org", "https://b.pool.opentimestamps.org", "https://a.pool.eternitywall.com"];
/** A stamp names the calendar to go back to. Only these are asked. */
const KNOWN = /^https:\/\/[a-z0-9.-]+\.calendar\.(opentimestamps\.org|eternitywall\.com|catallaxy\.com)$/;
const EXPLORERS = ["https://mempool.space/api", "https://blockstream.info/api"];
const HEAD = Buffer.from("004f70656e54696d657374616d7073000050726f6f6600bf89e2e884e8929401" + "08", "hex");
const PENDING = "83dfe30d2ef90c8e";
const HEADERS = { Accept: "application/vnd.opentimestamps.v1" };

async function ask(fetcher, url, options = {}) {
  const response = await fetcher(url, { ...options, redirect: "error", signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(url + " answered " + response.status);
  return Buffer.from(await response.arrayBuffer());
}

export function inBlock(digest, stamp) {
  return !!stamp && readStamp(digest, stamp).block !== undefined;
}

/** Sends a hash to the calendars. Returns a stamp (base64) that waits for a block. */
export async function requestStamp(digest, fetcher = fetch) {
  const answers = await Promise.allSettled(
    CALENDARS.map(async (url) => {
      const body = await ask(fetcher, url + "/digest", { method: "POST", headers: HEADERS, body: Buffer.from(digest, "hex") });
      if (!readStamp(digest, join(digest, [body])).ok) throw new Error(url + " sent something that isn't a stamp");
      return body;
    }),
  );
  const good = answers.filter((item) => item.status === "fulfilled").map((item) => item.value);
  if (good.length < 1) throw new Error("No calendar could be reached.");
  return join(digest, good);
}
/** Several branches under one hash: each but the last is marked with ff. */
function join(digest, branches) {
  const parts = branches.flatMap((branch, i) => (i < branches.length - 1 ? [Buffer.from([0xff]), branch] : [branch]));
  return Buffer.concat([HEAD, Buffer.from(digest, "hex"), ...parts]).toString("base64");
}

/** Every place in a stamp that is waiting on a calendar: the steps to it, the hash reached and the calendar. */
export function pendingIn(stamp) {
  const bytes = Buffer.from(stamp, "base64");
  const found = [];
  let at = HEAD.length + 32;
  const take = (n) => bytes.subarray(at, (at += n));
  const block = () => {
    let length = 0;
    for (let shift = 0; ; shift += 7) {
      const byte = take(1)[0];
      length += (byte & 0x7f) * 2 ** shift;
      if (byte < 0x80) return take(length);
    }
  };
  const step = (tag, message, path) => {
    if (tag === 0x00) {
      const kind = take(8).toString("hex");
      const payload = block();
      if (kind === PENDING) found.push({ path, message, calendar: payload.subarray(1).toString("utf8") });
      return;
    }
    const from = at - 1;
    let next;
    if (tag === 0xf0) next = Buffer.concat([message, block()]);
    else if (tag === 0xf1) next = Buffer.concat([block(), message]);
    else next = Buffer.from((tag === 0x08 ? sha256 : tag === 0x03 ? ripemd160 : sha1)(message));
    walk(next, Buffer.concat([path, bytes.subarray(from, at)]));
  };
  const walk = (message, path) => {
    let tag = take(1)[0];
    for (; tag === 0xff; tag = take(1)[0]) step(take(1)[0], message, path);
    step(tag, message, path);
  };
  walk(bytes.subarray(HEAD.length, HEAD.length + 32), Buffer.alloc(0));
  return found;
}

/** Looks the named block up on a public block explorer and compares it with what the stamp says. */
async function blockMatches({ block, merkleRoot }, fetcher) {
  let problem;
  for (const base of EXPLORERS) {
    try {
      const hash = (await ask(fetcher, base + "/block-height/" + block)).toString("utf8").trim();
      if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error("bad answer");
      return JSON.parse((await ask(fetcher, base + "/block/" + hash)).toString("utf8")).merkle_root === merkleRoot;
    } catch (error) {
      problem = error;
    }
  }
  throw new Error("Couldn't look up block " + block + ". " + problem.message);
}

/** Asks the calendars whether a waiting stamp has reached a block. Returns the finished stamp, or null if not yet. */
export async function finishStamp(digest, stamp, fetcher = fetch) {
  if (!readStamp(digest, stamp).ok) throw new Error("That date stamp isn't for this entry.");
  for (const { path, message, calendar } of pendingIn(stamp)) {
    if (!KNOWN.test(calendar)) continue;
    let answer;
    try {
      answer = await ask(fetcher, calendar + "/timestamp/" + Buffer.from(message).toString("hex"), { headers: HEADERS });
    } catch {
      continue; // Not in a block yet, or not reachable. Another calendar may do.
    }
    const next = join(digest, [Buffer.concat([path, answer])]);
    const read = readStamp(digest, next);
    if (read.ok && read.block !== undefined && (await blockMatches(read, fetcher))) return next;
  }
  return null;
}
