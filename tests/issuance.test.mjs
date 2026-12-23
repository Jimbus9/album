import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { createDefinition, generateKey, issueAward, packCard } = require("../.test-build/engine/protocol.js");
const { addStamp, extendIssuanceLog, readIssuanceFile, textToStamp } = require("../.test-build/engine/issuance.js");
const { readStamp } = require("../.test-build/engine/stamp.js");
const { emptyHolder, parseHolder } = require("../.test-build/engine/schema.js");
const { acceptCard, addKey, importFile, viewCards } = require("../.test-build/engine/holder.js");

// Synthetic only, apart from the OpenTimestamps project's own published example proofs.
const NOW = "2026-01-01T12:00:00.000Z";
const LATER = "2026-01-02T12:00:00.000Z";
const T = Date.parse(NOW) / 1000;
const HELLO_DIGEST = createHash("sha256").update("Hello World!\n").digest("hex");
const HELLO_STAMP = "AE9wZW5UaW1lc3RhbXBzAABQcm9vZgC/ieLohOiSlAEIA7ogTlDRJuRnTABeBNguhMITZngK8fQ71Uo3gWtqs0AD8cgBAQAAAAHkgvnTLsw7ple2nYmAEIV7VEV6kEl5gv9W+XxOxY5vmAEAAABrSDBFAiEAslOt0dHPkIRDOKR1oE/xP8nnvSQrB3Yt6gf1YIst42cCIACyaMqcM0KzdpzdBiiRMXzc74eqwxC2hV6dk4mOu+jsASECDY5NEH0rM5sAUO/dS0oJJFqgVgSPElOWN06moqsHCcb/////AmUz5gUAAAAAGXapFAvwV9QPu6Z0SGJRX1tVojEN5XcviKyghgEAAAAAABl2qRTwBoisAAAAAAgI8SCph/cWxTORPDFMeONdNYhMrJQ/pCysSdKyxp9AA/hfiAgI8SDexVs0h+Hj9yKkm1WneDIVhieF9KOss5KEYBn3HcZKnQgI8SCyyhj0heCAR44CXas9RktBbA4ey2Ypya786MghTQQkMggI8CARsOkGYRlv9LCBPD7aFBurXpFgSDe996DJ3zfbDjoRmAgI8CDDS8GkoQk//RSMAWseZkdCkU6Tnvq+TT01ZRWRSybZ4ggI8CDD5ufDjGn2ryTCvjTrrEglft5h7AohuVNeREMne+MGRggI8SAHmL+GBuAAJOXV1UvwyWD2Kd+52taRV0VbbyZSwOjegQgI8CA/mtptYLqiRABrsKrVFEitL6+51LZIegmZz/JrkfD1NggI8SDHAwGelZqN0/rvdIm7MoukhVdHWOcJHwFGTrZYcsl1yAgI8CDL/v/1E/+EuRXj/tb515lnZjD4Nk6ipsdVf62UpbXXiAgI8SAL4jcJhZkTur1EYLvd+O0hPnyHc6Sx+s4w+Kz98JO3BQgIAAWIlg1z1xkBA/fvFQ==";
const PENDING_DIGEST = "05c4f616a8e5310d19d938cfd769864d7f4ccdc2ca8b479b10af83564b097af9";
const PENDING_STAMP = "AE9wZW5UaW1lc3RhbXBzAABQcm9vZgC/ieLohOiSlAEIBcT2FqjlMQ0Z2TjP12mGTX9MzcLKi0ebEK+DVksJevnwEOdUv5OAan66poDve9ARS/QI8BC1c+iFDP2eY9HwQ/u2/CUOCPEEV8+lxPAIb7GsjU5OsOcAg9/jDS75DI4uLWh0dHBzOi8vYWxpY2UuYnRjLmNhbGVuZGFyLm9wZW50aW1lc3RhbXBzLm9yZw==";

const fake = (n) => n.toString(16).padStart(64, "0");
/** A minimal proof that says the digest itself is the root of the given block. Shape only: no such block root exists. */
function stampFor(digest, height) {
  const varint = [];
  for (let n = height; ; n >>>= 7) {
    varint.push(n > 127 ? (n & 127) | 128 : n);
    if (n <= 127) break;
  }
  const head = Buffer.from("004f70656e54696d657374616d7073000050726f6f6600bf89e2e884e892940108", "hex");
  return Buffer.concat([head, Buffer.from(digest, "hex"), Buffer.from("000588960d73d71901", "hex"), Buffer.from([varint.length, ...varint])]).toString("base64");
}
function setup() {
  const issuer = generateKey();
  const holder = generateKey();
  const definition = createDefinition(issuer.secretKey, "s", { title: "Synthetic", description: "D", category: "credential", issuerName: "Synthetic", collection: "C", criteria: "X", criteriaVersion: "1" }, T);
  const award = issueAward(issuer.secretKey, definition, holder.publicKey, { claim: "Synthetic." }, T);
  const outcome = importFile(addKey(emptyHolder, "Synthetic", holder, NOW), packCard(definition, award), NOW);
  const state = acceptCard(outcome.state, award.id, NOW, "Synthetic");
  return { issuer, holder, definition, award, state };
}
const checksOf = (state) => viewCards(state, Date.parse(LATER))[0].checks;

test("a listed card shows as listed, with the count, date and block; an unlisted one is flagged", () => {
  const { issuer, holder, definition, award, state } = setup();
  assert.equal(checksOf(state).issuance, "unknown");

  const without = extendIssuanceLog(issuer.secretKey, null, [{ def: definition.id, awards: [fake(1)] }], T + 10);
  const missing = importFile(state, without, LATER);
  assert.deepEqual([missing.kind, missing.listedHere, missing.unlistedHere], ["issuance", 0, 1]);
  assert.equal(checksOf(missing.state).issuance, "unlisted");

  let log = extendIssuanceLog(issuer.secretKey, without, [{ def: definition.id, awards: [award.id, fake(2)] }], T + 20);
  const head = readIssuanceFile(log).log.entryIds[1];
  log = addStamp(log, head, stampFor(head, 900123));
  const listed = importFile(missing.state, log, LATER);
  assert.deepEqual([listed.listedHere, listed.unlistedHere], [1, 0]);
  assert.equal(checksOf(listed.state).issuance, "listed");
  assert.deepEqual(checksOf(listed.state).listing, { id: award.id, listedAt: T + 20, count: 3, block: 900123 });
  assert.deepEqual(parseHolder(JSON.parse(JSON.stringify(listed.state))), listed.state, "survives saving");
  assert.ok(!log.includes(holder.publicKey), "names no holder");

  // Listed under another card's definition doesn't count.
  const wrong = extendIssuanceLog(issuer.secretKey, null, [{ def: fake(9), awards: [award.id] }], T + 10);
  assert.equal(checksOf(importFile(state, wrong, LATER).state).issuance, "unlisted");
  // A log older than the card, or from another issuer, says nothing about it.
  const early = extendIssuanceLog(issuer.secretKey, null, [{ def: definition.id, awards: [fake(1)] }], T - 10);
  assert.equal(checksOf(importFile(state, early, LATER).state).issuance, "unknown");
  const other = extendIssuanceLog(generateKey().secretKey, null, [{ def: definition.id, awards: [award.id] }], T + 10);
  assert.equal(checksOf(importFile(state, other, LATER).state).issuance, "unknown");
});

test("a log can't be altered, cut, reordered or rewritten", () => {
  const { issuer, state } = setup();
  const one = extendIssuanceLog(issuer.secretKey, null, [{ def: fake(9), awards: [fake(1)] }], T);
  const two = extendIssuanceLog(issuer.secretKey, one, [{ def: fake(9), awards: [fake(2)] }], T + 10);
  assert.ok(readIssuanceFile(two).ok);
  const bad = (change) => {
    const x = JSON.parse(two);
    change(x);
    assert.equal(readIssuanceFile(JSON.stringify(x)).ok, false, String(change));
  };
  bad((x) => (x.entries[0].entry.content = x.entries[0].entry.content.replace(fake(1), fake(3))));
  bad((x) => x.entries.shift());
  bad((x) => x.entries.reverse());
  bad((x) => (x.entries = []));
  bad((x) => (x.entries[1] = JSON.parse(extendIssuanceLog(generateKey().secretKey, null, [{ def: fake(9), awards: [fake(4)] }], T + 10)).entries[0]));
  bad((x) => (x.entries[1].stamp = HELLO_STAMP));
  assert.throws(() => extendIssuanceLog(issuer.secretKey, two, [{ def: fake(9), awards: [fake(1)] }], T + 20), /twice/);
  assert.throws(() => extendIssuanceLog(issuer.secretKey, two, [{ def: fake(9), awards: [fake(5)] }], T), /follow on/);
  assert.throws(() => extendIssuanceLog(issuer.secretKey, null, [], T));

  const held = importFile(state, two, NOW).state;
  assert.match(importFile(held, one, LATER).reason, /newer/);
  const rewritten = extendIssuanceLog(issuer.secretKey, one, [{ def: fake(9), awards: [fake(7)] }], T + 30);
  const refused = importFile(held, rewritten, LATER);
  assert.equal(refused.kind, "rejected");
  assert.match(refused.reason, /changes what the issuer listed before/);
  assert.equal(refused.state, held);
  assert.equal(importFile(held, extendIssuanceLog(issuer.secretKey, two, [{ def: fake(9), awards: [fake(8)] }], T + 30), LATER).kind, "issuance");
});

test("date stamps are read as OpenTimestamps writes them, and only for what they stamp", () => {
  // Block and root agree with the python-opentimestamps library.
  assert.deepEqual(readStamp(HELLO_DIGEST, HELLO_STAMP), { ok: true, block: 358391, merkleRoot: "8a1b66ecb7cbd07d8139a7e7d7f2c41aab1f5009b8364aaf61d03ad245e47e00" });
  assert.deepEqual(readStamp(PENDING_DIGEST, PENDING_STAMP), { ok: true }, "waiting for a block");
  assert.equal(readStamp(PENDING_DIGEST, HELLO_STAMP).ok, false);
  assert.equal(readStamp(HELLO_DIGEST, HELLO_STAMP.slice(0, -8)).ok, false);
  assert.equal(readStamp(HELLO_DIGEST, "%%%").ok, false);

  const { issuer } = setup();
  const log = extendIssuanceLog(issuer.secretKey, null, [{ def: fake(9), awards: [fake(1)] }], T);
  const id = readIssuanceFile(log).log.entryIds[0];
  assert.equal(createHash("sha256").update(textToStamp(log, id)).digest("hex"), id, "the stamped text hashes to the entry's id");
  assert.throws(() => addStamp(log, id, HELLO_STAMP));
});
