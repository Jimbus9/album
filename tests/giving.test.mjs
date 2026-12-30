import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { relays } from "./fake-relays.mjs";
const require = createRequire(import.meta.url);
const g = require("../.test-build/giving.js");
const { postFiles, fetchCopy } = require("../.test-build/relays.js");
const { albumKeys, albumWords, givingWords } = require("../.test-build/master.js");
const { generateKey, readCard } = require("../.test-build/engine/protocol.js");
const { emptyHolder } = require("../.test-build/engine/schema.js");
const { addKey, importFile, viewCards } = require("../.test-build/engine/holder.js");
const { unwrapInput } = require("../.test-build/links.js");
const { createVault, newBoxKey, openBox, sealBox, unlockVault } = require("../.test-build/vault.js");

// NIP-06's published example words. Every other key is a throwaway.
const MASTER = "leader monkey parrot ring guide accident before fence cannon height naive bean";
const T = 1_767_268_800;
const FIELDS = { title: "Synthetic Card", description: "For tests.", category: "credential", criteria: "Being a test." };
const ALBUM = "https://example.invalid/album/";
const URLS = ["a", "b", "c"];
const setup = () => g.addDesign(g.startGiver(MASTER, "Synthetic", ""), FIELDS, T);
const give = (giver, holder, at) => {
  const definition = g.currentDesigns(giver.designs)[0];
  return g.giveCard(giver, definition, g.planCard(giver, definition, { holder, claim: "Says this." }), at);
};

test("a card given from Album opens in the other person's Album, counted and not withdrawn", () => {
  const holder = generateKey();
  let { giver, id } = give(setup(), holder.publicKey, T + 10);
  const [card] = g.givenCards(giver, ALBUM);
  assert.equal(card.id, id);
  const at = new Date((T + 30) * 1000).toISOString();
  const files = g.publicFiles(giver);
  let state = importFile(addKey(emptyHolder, "S", holder, at), unwrapInput(card.link), at).state;
  for (const file of [files.log, files.withdrawn]) state = importFile(state, file, at).state;
  const { checks } = viewCards(state, (T + 40) * 1000)[0];
  assert.deepEqual([checks.signature, checks.holderKey, checks.issuance, checks.status], ["valid", "yours", "listed", "active"]);
  for (const text of Object.values(files)) assert.ok(!text.includes(holder.publicKey), "nothing public names the holder");

  assert.throws(() => give(giver, holder.publicKey, T + 20), /already has/);
  giver = g.withdrawCard(giver, id, T + 50);
  assert.equal(viewCards(importFile(state, g.publicFiles(giver).withdrawn, at).state, (T + 60) * 1000)[0].checks.status, "revoked");
  assert.equal(g.countGiven(giver, giver.designs[0]), 1);
  assert.throws(() => give(giver, generateKey().publicKey, T), /clock/);
});

test("the master is never kept, by Album or by the Give section", async () => {
  const giver = setup();
  assert.equal(giver.words, givingWords(MASTER));
  const { unlocked, envelope } = await createVault(albumWords(MASTER), "synthetic", emptyHolder, true);
  assert.equal(unlocked.vault.fromMaster, true);
  assert.equal((await unlockVault(envelope, "synthetic")).vault.fromMaster, true, "and Album remembers its words aren't the paper's");
  for (const kept of [unlocked.vault, giver]) assert.ok(!JSON.stringify(kept).includes(MASTER));
});

test("a card to the person's own Album says it's self-certified, and nobody can take that off", () => {
  const giver = setup();
  const read = (key, more) => {
    const plan = g.planCard(giver, giver.designs[0], { holder: key, claim: "Me." }, more);
    const given = g.giveCard(giver, giver.designs[0], plan, T + 10).giver;
    return readCard(giver.designs[0], given.awards[0]).card;
  };
  const older = generateKey().publicKey;
  for (const card of [read(albumKeys(albumWords(MASTER))[7]), read(g.issuerOf(giver)), read(older, [older])]) {
    assert.equal(card.selfCertified, true);
    const award = card.events.award;
    assert.equal(readCard(giver.designs[0], { ...award, content: award.content.replace(',"self":true', "") }).ok, false);
  }
  const other = read(older);
  assert.equal(other.selfCertified, false);
  assert.ok(!("self" in other.claims));
});

test("the Give section opens only with its own passcode, and its backup only with the right words", async () => {
  const { giver } = give(setup(), generateKey().publicKey, T + 10);
  const box = await sealBox(await newBoxKey("synthetic-pass"), giver);
  assert.ok(!JSON.stringify(box).includes("Synthetic"));
  await assert.rejects(openBox(box, "another-pass"));
  assert.deepEqual(g.parseGiver((await openBox(box, "synthetic-pass")).plain), giver);

  const backup = await g.makeGiverBackup(giver);
  assert.deepEqual(await g.readGiverBackup(backup, givingWords(MASTER)), { ...giver, unsaved: 0 });
  await assert.rejects(g.readGiverBackup(backup, albumWords(MASTER)), /different master words/);
  assert.throws(() => g.parseGiver({ ...giver, words: albumWords(MASTER) }), /Invalid/);
});

test("a second phone carries on the same log instead of starting another", async () => {
  const stores = { a: [], b: [], c: [] };
  const Socket = relays(stores);
  const post = (giver) => postFiles(g.publicFiles(giver), URLS, Socket);
  let first = await g.catchUp(setup(), T, URLS, Socket);
  first = give(first, generateKey().publicKey, T + 10).giver;
  first = g.withdrawCard(first, first.awards[0].id, T + 11);
  await post(first);

  let second = await g.catchUp(g.startGiver(MASTER, "Synthetic", ""), T + 20, URLS, Socket);
  assert.equal(second.designs.length, 1);
  second = give(second, generateKey().publicKey, T + 30).giver;
  await post(second);
  assert.equal(await g.catchUp(second, T + 31, URLS, Socket), second, "nothing new, nothing changed");

  first = await g.catchUp(first, T + 40, URLS, Socket);
  first = give(first, generateKey().publicKey, T + 50).giver;
  await post(first);
  const copy = await fetchCopy(g.issuerOf(first), URLS, Socket);
  assert.equal(copy.entries, 3);
  assert.equal(copy.cards, 3);
  assert.ok(copy.withdrawn.includes(first.awards[0].id), "the second phone kept the withdrawal");

  // Two phones that signed without looking first.
  const clash = give(second, generateKey().publicKey, T + 60).giver;
  await assert.rejects(g.catchUp(clash, T + 70, URLS, Socket), /doesn't match/);
});

test("nothing is signed unless most relays answer", async () => {
  await assert.rejects(g.catchUp(setup(), T, URLS, relays({ a: [] })), /Only 1 of 3/);
  assert.ok(await g.catchUp(setup(), T, URLS, relays({ a: [], b: [] })));
});
