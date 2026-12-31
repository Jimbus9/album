import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import * as desk from "../issuer/desk.mjs";
const require = createRequire(import.meta.url);
const { generateKey } = require("../.test-build/engine/protocol.js");
const { readIssuanceFile } = require("../.test-build/engine/issuance.js");
const { emptyHolder } = require("../.test-build/engine/schema.js");
const { addKey, importFile, viewCards } = require("../.test-build/engine/holder.js");
const { finishStamp, inBlock, pendingIn, requestStamp } = require("../.test-build/ots.js");
const { readStamp } = require("../.test-build/engine/stamp.js");
const { HDKey } = require("@scure/bip32");
const { albumKeys, albumWords, childWords, givingWords } = require("../.test-build/master.js");
const { SCAN, deriveKey, wordsValid } = require("../.test-build/vault.js");
const { unwrapInput } = require("../.test-build/links.js");

// Every key here is a throwaway. The words are NIP-06's published example.
const WORDS = "leader monkey parrot ring guide accident before fence cannon height naive bean";
const PASS = "synthetic-pass";
const T = 1_767_268_800;
const FIELDS = { title: "Synthetic Card", description: "For tests.", category: "credential", criteria: "Being a test." };

async function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "issuer-"));
  t.after(() => rmSync(dir, { recursive: true }));
  await desk.start(dir, { master: WORDS, passcode: PASS, name: "Synthetic <Issuer>", collection: "C", album: "https://example.invalid/album/" });
  const key = await desk.unlock(dir, PASS);
  const { slug } = desk.addDesign(dir, key, FIELDS, T);
  const give = (people, at, options) => desk.giveCards(dir, key, desk.planCards(dir, slug, people, options), at);
  return { dir, key, slug, give, p: desk.paths(dir) };
}

test("a card from the tool opens in Album, on the log and not withdrawn", async (t) => {
  const { dir, give, p, key } = await setup(t);
  const holder = generateKey();
  const [card] = give([{ holder: desk.npub(holder.publicKey), claim: "Says this." }], T + 10);
  give([{ holder: generateKey().publicKey, claim: "Another." }], T + 20);
  const at = new Date((T + 30) * 1000).toISOString();
  let state = importFile(addKey(emptyHolder, "S", holder, at), unwrapInput(card.link), at).state;
  state = importFile(state, readFileSync(p.log, "utf8"), at).state;
  state = importFile(state, readFileSync(p.withdrawn, "utf8"), at).state;
  let { checks } = viewCards(state, (T + 40) * 1000)[0];
  assert.deepEqual([checks.signature, checks.holderKey, checks.issuance, checks.listing.count, checks.status], ["valid", "yours", "listed", 2, "active"]);

  desk.withdraw(dir, key, desk.findCard(dir, card.name + ".json").id, T + 50);
  state = importFile(state, readFileSync(p.withdrawn, "utf8"), at).state;
  assert.equal(viewCards(state, (T + 60) * 1000)[0].checks.status, "revoked");
  assert.equal(desk.readLog(dir).log.awards.size, 2, "a withdrawn card stays on the log");
  assert.throws(() => desk.withdraw(dir, key, card.id, T + 60), /already/);
  assert.match(readFileSync(p.page, "utf8"), /2 given, 1 since withdrawn/);
});

test("both roles' words come from the master by BIP-85, and the issuer's own Album is recognised", async (t) => {
  // BIP-85's published example for 12 English words.
  const example = "xprv9s21ZrQH143K2LBWUUQRFXhucrQqBpKdRRxNVq2zBqsx8HVqFk2uYo8kmbaLLHRdqtQpUm98uKfu3vca1LqdGhUtyoFnCNkfmXRyPXLjbKb";
  assert.equal(childWords(HDKey.fromExtendedKey(example), 0), "girl mad pet galaxy egg matter matrix prison refuse sense ordinary nose");
  const words = albumWords(WORDS);
  assert.ok(wordsValid(words) && wordsValid(givingWords(WORDS)));
  assert.equal(new Set([WORDS, words, givingWords(WORDS)]).size, 3);

  // The same keys Album itself makes from those words, and never the issuer's.
  const ownKeys = albumKeys(words);
  assert.equal(new Set(ownKeys).size, SCAN);
  for (const n of [0, 1, SCAN - 1]) assert.equal(ownKeys[n], deriveKey(words, n).publicKey);
  const { dir, slug } = await setup(t);
  assert.equal(desk.about(dir).issuer, deriveKey(givingWords(WORDS), 0).publicKey);
  assert.ok(!ownKeys.includes(desk.about(dir).issuer));

  const someone = { holder: generateKey().publicKey, claim: "Theirs." };
  const { plan } = desk.planCards(dir, slug, [someone, { holder: desk.npub(ownKeys[3]), claim: "Mine." }]);
  assert.deepEqual(plan.map((item) => item.self), [undefined, true]);
});

test("nothing private reaches the public folder", async (t) => {
  const { dir, key, give, p } = await setup(t);
  const holder = generateKey().publicKey;
  desk.addDesign(dir, key, { ...FIELDS, title: "Not given yet" }, T);
  give([{ holder, claim: "Private words." }], T + 10);
  for (const file of readdirSync(join(dir, "public"))) {
    const text = readFileSync(join(dir, "public", file), "utf8");
    for (const secret of [holder, desk.npub(holder), "Private words.", key, "leader", "Not given yet", "<Issuer>"])
      if (!(secret === "<Issuer>" && file.endsWith(".json"))) assert.ok(!text.includes(secret), file + " holds " + secret);
  }
  assert.ok(!readFileSync(p.key, "utf8").includes("leader"));
  // Windows has no such permissions: there the folder is as private as the user's own files.
  if (process.platform !== "win32") assert.equal(statSync(p.key).mode & 0o077, 0);
  await assert.rejects(desk.unlock(dir, "wrong-passcode"), /passcode/);
});

test("the same card given in the same second gets an id nobody can work out", async (t) => {
  const { give } = await setup(t);
  const holder = generateKey().publicKey;
  const [a, b] = give([{ holder, claim: "Same." }, { holder, claim: "Same." }], T + 10, { again: true });
  assert.notEqual(a.id, b.id);
});

test("one bad line stops the whole list, and nobody gets the same card twice by accident", async (t) => {
  const { dir, slug, give } = await setup(t);
  const holder = generateKey().publicKey;
  const good = { holder, claim: "Good." };
  assert.throws(() => give([good, { holder: "npub1nope", claim: "x" }], T + 10), /Line 2/);
  assert.throws(() => give([good, { holder: generateKey().publicKey, claim: "" }], T + 10), /Line 2/);
  assert.throws(() => give([good, good], T + 10), /Line 2.*already/);
  assert.throws(() => give([good, { holder: generateKey().publicKey, claim: "hid\u202Eden" }], T + 10));
  assert.equal(desk.givenCards(dir).length, 0);
  give([good], T + 10);
  assert.throws(() => desk.planCards(dir, slug, [good]), /already/);
});

test("a card saved before a crash goes onto the log next time", async (t) => {
  const { dir, give, p } = await setup(t);
  give([{ holder: generateKey().publicKey, claim: "One." }], T + 10);
  const [log, head] = [readFileSync(p.log), readFileSync(p.head)];
  give([{ holder: generateKey().publicKey, claim: "Two." }], T + 20);
  // As if it had stopped after saving the card and before saving the log.
  writeFileSync(p.log, log);
  writeFileSync(p.head, head);
  assert.equal(desk.missingFromLog(dir).length, 1);
  give([{ holder: generateKey().publicKey, claim: "Three." }], T + 30);
  assert.equal(desk.missingFromLog(dir).length, 0);
  assert.equal(desk.readLog(dir).log.awards.size, 3);
});

test("a missing or old log is noticed instead of starting again", async (t) => {
  const { give, p } = await setup(t);
  give([{ holder: generateKey().publicKey, claim: "One." }], T + 10);
  const old = readFileSync(p.log);
  give([{ holder: generateKey().publicKey, claim: "Two." }], T + 20);
  const more = () => give([{ holder: generateKey().publicKey, claim: "Three." }], T + 30);
  writeFileSync(p.log, old);
  assert.throws(more, /old copy/);
  rmSync(p.log);
  assert.throws(more, /missing/);
});

const varint = (n) => {
  const out = [];
  for (; n > 127; n = Math.floor(n / 128)) out.push((n & 127) | 128);
  return Buffer.from([...out, n]);
};
const attest = (kind, payload) => Buffer.concat([Buffer.from("00" + kind, "hex"), varint(payload.length), payload]);
const pendingAt = (url) => attest("83dfe30d2ef90c8e", Buffer.concat([varint(url.length), Buffer.from(url)]));
const reply = (body) => new Response(body);

test("stamps are asked for, finished, and checked against the block", async () => {
  const digest = "ab".repeat(32);
  const alice = "https://alice.btc.calendar.opentimestamps.org";
  const asked = [];
  // Each calendar appends a byte and hashes, as real ones do. One is down.
  const calendar = async (url, options) => {
    asked.push(url);
    if (url.startsWith("https://b.pool")) throw new Error("down");
    assert.equal(Buffer.from(options.body).toString("hex"), digest);
    return reply(Buffer.concat([Buffer.from([0xf0, 1, url.length, 0x08]), pendingAt(url.includes("eternity") ? "https://evil.example" : alice)]));
  };
  const waiting = await requestStamp(digest, calendar);
  assert.equal(asked.length, 3);
  assert.deepEqual(readStamp(digest, waiting), { ok: true });
  assert.ok(!inBlock(digest, waiting));
  const pending = pendingIn(waiting);
  assert.equal(pending.length, 2);

  const height = 900123;
  const root = Buffer.from(pending[0].message).reverse().toString("hex");
  const world = (merkle_root) => async (url) => {
    assert.ok(!url.includes("evil"), "only known calendars are asked");
    if (url.startsWith(alice)) return reply(attest("0588960d73d71901", varint(height)));
    if (url.endsWith("/block-height/" + height)) return reply("cd".repeat(32));
    return reply(JSON.stringify({ merkle_root }));
  };
  assert.equal(await finishStamp(digest, waiting, world("00".repeat(32))), null, "a wrong block isn't accepted");
  assert.equal(await finishStamp(digest, waiting, async () => new Response("", { status: 404 })), null, "not in a block yet");
  const done = await finishStamp(digest, waiting, world(root));
  assert.ok(inBlock(digest, done));
  assert.equal(readStamp(digest, done).block, height);
  await assert.rejects(requestStamp(digest, async () => { throw new Error("down"); }), /No calendar/);
});

test("the command itself: set up, design, give to a list, withdraw, status", (t) => {
  const base = mkdtempSync(join(tmpdir(), "issuer-"));
  t.after(() => rmSync(base, { recursive: true }));
  const dir = join(base, "cards");
  const run = (args, answers = []) => {
    const out = spawnSync(process.execPath, ["issuer/issue.mjs", ...args], { input: answers.map((line) => line + "\n").join(""), encoding: "utf8" });
    return { code: out.status, text: out.stdout + out.stderr };
  };
  assert.match(run([]).text, /npm run issue/);
  assert.match(run(["start", "my-cards"], ["no"]).text, /outside Album's code/);
  assert.match(run(["start", dir], ["no", "not words"]).text, /Nothing was saved/);
  assert.equal(existsSync(dir), false);
  const made = run(["start", dir], ["no", WORDS, "short", PASS, "different-one", PASS, PASS, "Synthetic", ""]);
  assert.equal(made.code, 0, made.text);
  assert.ok(!made.text.includes("leader"));
  assert.match(run(["start", dir]).text, /already/);
  assert.equal(run(["design", dir], ["First Lock", "D", "C", "yes", PASS]).code, 0);
  const list = join(base, "people.csv");
  writeFileSync(list, "# key, says\n" + desk.npub(generateKey().publicKey) + ",Said, with a comma\r\n\n" + generateKey().publicKey + '\t"Quoted ""words"""\n');
  const gave = run(["give", dir, "--card", "first-lock", "--list", list, "--no-stamp", "--no-post"], ["yes", PASS]);
  assert.equal(gave.code, 0, gave.text);
  const cards = desk.givenCards(dir);
  assert.deepEqual(cards.map((card) => card.claims.claim).sort(), ['Quoted "words"', "Said, with a comma"]);
  assert.equal(readIssuanceFile(readFileSync(desk.paths(dir).log, "utf8")).log.awards.size, 2);
  assert.equal(run(["withdraw", dir, "--id", cards[0].id.slice(0, 16), "--no-post"], ["yes", PASS]).code, 0);
  const self = run(["give", dir, "--to", desk.about(dir).issuer, "--says", "Me."], ["no"]);
  assert.match(self.text, /self-certified[^]*Nothing was signed/);
  const shown = run(["album", dir], [WORDS, ""]);
  assert.equal(shown.code, 0, shown.text);
  assert.deepEqual([...shown.text.matchAll(/^ +\d+\. (\w+)$/gm)].map((line) => line[1]).join(" "), albumWords(WORDS));
  assert.ok(!shown.text.includes("leader"));
  const mine = albumKeys(albumWords(WORDS), 1)[0];
  assert.match(run(["give", dir, "--card", "first-lock", "--to", mine, "--says", "Me.", "--yes", "--no-stamp", "--no-post"], [PASS]).text, /to yourself[^]*self-certified[^]*Card signed/);
  assert.match(run(["status", dir]).text, /3 cards in 2 entries, 0 stamped[^]*Withdrawn: 1/);
});
