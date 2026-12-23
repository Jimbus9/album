import { sha256 } from "@noble/hashes/sha2.js";
import { ripemd160, sha1 } from "@noble/hashes/legacy.js";

/**
 * Reads an OpenTimestamps proof (.ots) without the network.
 *
 * It checks that the proof is about the given SHA-256 digest and works out which Bitcoin block it points to.
 * It does NOT check that block: that needs the block's header, and Album looks nothing up. Until someone runs the
 * standard `ots verify`, the block number is only what the proof says.
 */
export type StampReading = { ok: true; block?: number; merkleRoot?: string } | { ok: false };

const MAGIC = "004f70656e54696d657374616d7073000050726f6f6600bf89e2e884e89294";
const BITCOIN = "0588960d73d71901";
const MAX_STAMP = 10_000;
const MAX_MESSAGE = 4096;
const MAX_DEPTH = 256;

const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

export function readStamp(digest: string, base64: string): StampReading {
  let bytes: Uint8Array;
  try {
    if (base64.length > MAX_STAMP * 1.4) return { ok: false };
    bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
  } catch {
    return { ok: false };
  }
  if (bytes.length > MAX_STAMP) return { ok: false };
  let at = 0;
  const take = (n: number): Uint8Array => {
    if (n < 0 || at + n > bytes.length) throw new Error("short");
    at += n;
    return bytes.slice(at - n, at);
  };
  const number = (): number => {
    let value = 0;
    for (let shift = 0; shift < 35; shift += 7) {
      const byte = take(1)[0];
      value += (byte & 0x7f) * 2 ** shift;
      if (byte < 0x80) return value;
    }
    throw new Error("number");
  };
  const block = (max: number) => {
    const length = number();
    if (length > max) throw new Error("long");
    return take(length);
  };
  let best: { block: number; merkleRoot: string } | undefined;
  const step = (tag: number, message: Uint8Array, depth: number): void => {
    if (tag === 0x00) {
      const kind = hex(take(8));
      const payload = block(8192);
      if (kind !== BITCOIN) return;
      if (message.length !== 32) throw new Error("root");
      const end = at;
      at -= payload.length;
      const height = number();
      if (at !== end) throw new Error("height");
      // Bitcoin shows hashes back to front.
      if (!best || height < best.block) best = { block: height, merkleRoot: hex(message.slice().reverse()) };
      return;
    }
    let next: Uint8Array;
    if (tag === 0xf0) next = concat(message, block(MAX_MESSAGE));
    else if (tag === 0xf1) next = concat(block(MAX_MESSAGE), message);
    else if (tag === 0x08) next = sha256(message);
    else if (tag === 0x03) next = ripemd160(message);
    else if (tag === 0x02) next = sha1(message);
    else throw new Error("step");
    if (next.length > MAX_MESSAGE) throw new Error("long");
    walk(next, depth + 1);
  };
  const walk = (message: Uint8Array, depth: number): void => {
    if (depth > MAX_DEPTH) throw new Error("deep");
    let tag = take(1)[0];
    while (tag === 0xff) {
      step(take(1)[0], message, depth);
      tag = take(1)[0];
    }
    step(tag, message, depth);
  };
  try {
    if (hex(take(31)) !== MAGIC || number() !== 1 || take(1)[0] !== 0x08) return { ok: false };
    const start = take(32);
    if (hex(start) !== digest) return { ok: false };
    walk(start, 0);
    if (at !== bytes.length) return { ok: false };
  } catch {
    return { ok: false };
  }
  return { ok: true, ...best };
}
