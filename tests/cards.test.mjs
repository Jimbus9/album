import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const {
  createDefinition,
  createRevocationList,
  generateKey,
  issueAward,
  packCard,
  readCardFile,
  verifyHolderProof,
} = require("../.test-build/engine/protocol.js");
const { emptyHolder, parseHolder } = require("../.test-build/engine/schema.js");
const {
  acceptCard,
  addKey,
  createSet,
  decks,
  exportBundle,
  importFile,
  proveOwnership,
  removeCard,
  toggleInSet,
  viewCards,
} = require("../.test-build/engine/holder.js");
const { grantPlug, isGranted, readThroughPlug, revokePlug } = require("../.test-build/engine/plug.js");
const { createVault, makeBackup, readBackup } = require("../.test-build/vault.js");

// All keys, names and cards below are synthetic and generated per run.
const NOW = "2026-01-01T12:00:00.000Z";
const NOW_MS = Date.parse(NOW);
const NOW_S = NOW_MS / 1000;
// NIP-06's published test vector, not anyone's real words.
const VECTOR = "leader monkey parrot ring guide accident before fence cannon height naive bean";
const reopened = (holder) => parseHolder(JSON.parse(JSON.stringify(holder)));
const baseDefinition = {
  title: "Synthetic card",
  description: "A synthetic description.",
  category: "credential",
  issuerName: "Synthetic issuer",
  collection: "Synthetic deck",
  group: "Synthetic group",
  track: "Synthetic track",
  stage: 1,
  criteria: "Synthetic criteria.",
  criteriaVersion: "test-v1",
};
function fixture(overrides = {}, claims = { claim: "Synthetic claim." }) {
  const issuer = generateKey();
  const holder = generateKey();
  const definition = createDefinition(issuer.secretKey, "synthetic", { ...baseDefinition, ...overrides }, NOW_S);
  const award = issueAward(issuer.secretKey, definition, holder.publicKey, claims, NOW_S);
  return { issuer, holder, definition, award, file: packCard(definition, award) };
}
function holderWith(key, label = "Synthetic issuer") {
  return addKey(emptyHolder, label, key, NOW);
}
function received(f) {
  const quarantined = importFile(holderWith(f.holder), f.file, NOW);
  assert.equal(quarantined.kind, "quarantined");
  return acceptCard(quarantined.state, f.award.id, NOW, "My synthetic issuer");
}

test("a genuine card verifies and a forged or altered one is rejected", () => {
  const f = fixture();
  const read = readCardFile(f.file);
  assert.equal(read.ok, true);
  assert.equal(read.card.issuer, f.issuer.publicKey);
  assert.equal(read.card.holder, f.holder.publicKey);
  assert.equal(read.card.identity, f.issuer.publicKey + ":" + f.definition.id);

  const altered = JSON.parse(f.file);
  altered.award.content = JSON.stringify({ v: 1, claim: "A grander claim." });
  assert.equal(readCardFile(JSON.stringify(altered)).ok, false);

  const retargeted = JSON.parse(f.file);
  retargeted.award.tags = [["p", generateKey().publicKey], ["def", f.definition.id]];
  assert.equal(readCardFile(JSON.stringify(retargeted)).ok, false);

  // A different issuer cannot award someone else's card definition.
  const forger = generateKey();
  const forgedDefinition = createDefinition(forger.secretKey, "synthetic", baseDefinition, NOW_S);
  const forgedAward = issueAward(forger.secretKey, forgedDefinition, f.holder.publicKey, { claim: "Forged." }, NOW_S);
  assert.equal(readCardFile(packCard(f.definition, forgedAward)).ok, false);
  assert.throws(() => issueAward(forger.secretKey, f.definition, f.holder.publicKey, { claim: "Forged." }, NOW_S));

  const before = holderWith(f.holder);
  const outcome = importFile(before, JSON.stringify(altered), NOW);
  assert.equal(outcome.kind, "rejected");
  assert.equal(outcome.state, before);
});

test("malicious or oversized metadata is rejected", () => {
  assert.throws(() => fixture({ title: "x".repeat(81) }));
  assert.throws(() => fixture({ title: "Safe‮evil" }));
  assert.throws(() => fixture({ issuerName: "Line\nbreak" }));
  assert.throws(() => fixture({ stage: 0 }));
  assert.throws(() => fixture({ category: "legendary" }));
  assert.throws(() => fixture({}, { claim: "" }));
  assert.equal(readCardFile("not json").ok, false);
  assert.equal(readCardFile(JSON.stringify({ format: "album-card", version: 2 })).ok, false);
  assert.equal(readCardFile(" ".repeat(70_000)).ok, false);
  const f = fixture();
  const extraTags = JSON.parse(f.file);
  extraTags.award.tags = Array.from({ length: 40 }, () => ["x", "y"]);
  assert.equal(readCardFile(JSON.stringify(extraTags)).ok, false);
  assert.equal(importFile(emptyHolder, JSON.stringify({ format: "something-else" }), NOW).kind, "rejected");
});

test("unknown issuers are quarantined, trusted issuers go straight in, duplicates are no-ops", () => {
  const issuer = generateKey();
  const holder = generateKey();
  const first = createDefinition(issuer.secretKey, "one", baseDefinition, NOW_S);
  const second = createDefinition(issuer.secretKey, "two", { ...baseDefinition, title: "Second card", stage: 2 }, NOW_S);
  const fileOne = packCard(first, issueAward(issuer.secretKey, first, holder.publicKey, { claim: "One." }, NOW_S));
  const fileTwo = packCard(second, issueAward(issuer.secretKey, second, holder.publicKey, { claim: "Two." }, NOW_S));

  const gate = importFile(holderWith(holder), fileOne, NOW);
  assert.equal(gate.kind, "quarantined");
  assert.equal(viewCards(gate.state, NOW_MS)[0].checks.issuerTier, "unknown");
  assert.equal(decks(viewCards(gate.state, NOW_MS)).length, 0);

  const accepted = acceptCard(gate.state, gate.id, NOW, "  My   teacher ");
  assert.deepEqual(accepted.trusted, [{ pubkey: issuer.publicKey, label: "My teacher", addedAt: NOW }]);
  const view = viewCards(accepted, NOW_MS)[0];
  assert.deepEqual(view.checks, {
    signature: "valid",
    issuerTier: "trusted",
    issuerLabel: "My teacher",
    holderKey: "yours",
    issuance: "unknown",
    status: "unknown",
  });

  const next = importFile(accepted, fileTwo, NOW);
  assert.equal(next.kind, "added");
  const again = importFile(next.state, fileTwo, NOW);
  assert.equal(again.kind, "duplicate");
  assert.equal(again.state, next.state);

  // A card from a trusted issuer that was awarded to someone else's key still waits at the gate.
  const stranger = generateKey();
  const third = createDefinition(issuer.secretKey, "three", baseDefinition, NOW_S);
  const notMine = importFile(next.state, packCard(third, issueAward(issuer.secretKey, third, stranger.publicKey, { claim: "Three." }, NOW_S)), NOW);
  assert.equal(notMine.kind, "quarantined");
  assert.equal(viewCards(notMine.state, NOW_MS).at(-1).checks.holderKey, "not-yours");

  // Accepting without a label lets the card in but does not trust the issuer.
  const other = fixture();
  const lone = importFile(holderWith(other.holder), other.file, NOW);
  assert.deepEqual(acceptCard(lone.state, lone.id, NOW).trusted, []);
});

test("built-in tiers stay distinct and cannot be claimed by trusting an issuer", () => {
  const f = fixture();
  const builtIns = [{ pubkey: f.issuer.publicKey, label: "AI examiner", tier: "ai-assessed" }];
  const outcome = importFile(holderWith(f.holder), f.file, NOW, builtIns);
  assert.equal(outcome.kind, "added");
  const view = viewCards(outcome.state, NOW_MS, builtIns)[0];
  assert.equal(view.checks.issuerTier, "ai-assessed");
  assert.notEqual(view.checks.issuerTier, "canonical");
  assert.equal(view.checks.issuerLabel, "AI examiner");
  assert.deepEqual(acceptCard(outcome.state, f.award.id, NOW, "Canonical", builtIns).trusted, []);
  // Without the built-in list the same card is just an unknown issuer.
  assert.equal(viewCards(outcome.state, NOW_MS)[0].checks.issuerTier, "unknown");
});

/** Six cards from two issuers, each issuer given its own holder key. */
function twoIssuers() {
  let state = emptyHolder;
  const files = [];
  for (const [name, count] of [["First issuer", 4], ["Second issuer", 2]]) {
    const issuer = generateKey();
    const holder = generateKey();
    state = addKey(state, name, holder, NOW);
    for (let n = 1; n <= count; n++) {
      const definition = createDefinition(issuer.secretKey, "card-" + n, { ...baseDefinition, issuerName: name, collection: name + " deck", stage: n }, NOW_S);
      files.push(packCard(definition, issueAward(issuer.secretKey, definition, holder.publicKey, { claim: "Synthetic." }, NOW_S)));
    }
  }
  return { state, files };
}

test("cards are organised by issuer and sets never move a card", () => {
  let { state, files } = twoIssuers();
  for (const file of files) {
    const outcome = importFile(state, file, NOW);
    assert.equal(outcome.kind, "quarantined");
    state = acceptCard(outcome.state, outcome.id, NOW);
  }
  const views = viewCards(state, NOW_MS);
  const shelf = decks(views);
  assert.equal(shelf.length, 2);
  assert.deepEqual(shelf.map((deck) => deck.cards.length).sort(), [2, 4]);
  const firstDeck = shelf.find((deck) => deck.collections.includes("First issuer deck"));
  assert.deepEqual(firstDeck.collections, ["First issuer deck"]);
  assert.ok(views.every((view) => view.checks.holderKey === "yours"));

  const [a, b] = [firstDeck.cards[0].id, shelf.find((deck) => deck !== firstDeck).cards[0].id];
  state = createSet(state, "set-1", " What I show teachers ");
  state = toggleInSet(toggleInSet(state, "set-1", a), "set-1", b);
  assert.deepEqual(state.sets, [{ id: "set-1", name: "What I show teachers", cardIds: [a, b] }]);
  assert.equal(state.cards.length, 6);
  assert.deepEqual(toggleInSet(state, "set-1", a).sets[0].cardIds, [b]);
  assert.equal(toggleInSet(state, "set-1", "f".repeat(64)), state);
  const released = removeCard(state, a);
  assert.equal(released.cards.length, 5);
  assert.deepEqual(released.sets[0].cardIds, [b]);
});

test("a revoked award shows revoked, and status is unknown until a list has been checked", () => {
  const f = fixture();
  const state = received(f);
  assert.equal(viewCards(state, NOW_MS)[0].checks.status, "unknown");

  const clean = importFile(state, createRevocationList(f.issuer.secretKey, [], NOW_S), NOW);
  assert.equal(clean.kind, "revocations");
  assert.equal(viewCards(clean.state, NOW_MS)[0].checks.status, "active");

  const revoked = importFile(clean.state, createRevocationList(f.issuer.secretKey, [f.award.id], NOW_S + 10), NOW);
  assert.equal(revoked.revokedHere, 1);
  assert.equal(viewCards(revoked.state, NOW_MS)[0].checks.status, "revoked");

  // An older list cannot undo a newer one, and another issuer's list cannot revoke this card.
  assert.equal(importFile(revoked.state, createRevocationList(f.issuer.secretKey, [], NOW_S), NOW).kind, "rejected");
  const outsider = importFile(state, createRevocationList(generateKey().secretKey, [f.award.id], NOW_S), NOW);
  assert.equal(viewCards(outsider.state, NOW_MS)[0].checks.status, "unknown");

  const tampered = JSON.parse(createRevocationList(f.issuer.secretKey, [], NOW_S));
  tampered.list.content = JSON.stringify({ v: 1, revoked: [f.award.id] });
  assert.equal(importFile(state, JSON.stringify(tampered), NOW).kind, "rejected");

  const expiring = fixture({}, { claim: "Synthetic claim.", expiresAt: NOW_S - 1 });
  assert.equal(viewCards(received(expiring), NOW_MS)[0].checks.status, "expired");
});

test("proving ownership needs consent and only the holder's key can do it", () => {
  const f = fixture();
  const state = received(f);
  const card = readCardFile(f.file).card;
  const request = { cardId: f.award.id, challenge: "synthetic-challenge-1", audience: "synthetic-verifier", consent: true };

  assert.equal(proveOwnership(state, { ...request, consent: false }, NOW_S).ok, false);
  assert.equal(proveOwnership(state, { ...request, challenge: " " }, NOW_S).ok, false);
  const result = proveOwnership(state, request, NOW_S);
  assert.equal(result.ok, true);
  assert.equal(verifyHolderProof(result.proof, card, request.challenge, request.audience, NOW_S), true);
  assert.equal(verifyHolderProof(result.proof, card, "another-challenge", request.audience, NOW_S), false);
  assert.equal(verifyHolderProof(result.proof, card, request.challenge, "another-verifier", NOW_S), false);
  assert.equal(verifyHolderProof(result.proof, card, request.challenge, request.audience, NOW_S + 3600), false);

  // A vault holding the card but not the key it was awarded to cannot prove ownership.
  const stranger = importFile(holderWith(generateKey()), f.file, NOW);
  assert.equal(proveOwnership(acceptCard(stranger.state, f.award.id, NOW), request, NOW_S).ok, false);
  // A proof signed by the wrong key fails even if everything else matches.
  const wrong = structuredClone(result.proof);
  wrong.proof.pubkey = generateKey().publicKey;
  assert.equal(verifyHolderProof(wrong, card, request.challenge, request.audience, NOW_S), false);
});

test("saving and backups preserve cards, keys, trust and sets; damaged data is refused", async () => {
  const f = fixture();
  let holder = received(f);
  holder = toggleInSet(createSet(holder, "set-1", "Synthetic set"), "set-1", f.award.id);
  holder = importFile(holder, createRevocationList(f.issuer.secretKey, [], NOW_S), NOW).state;

  assert.deepEqual(reopened(holder), holder);
  assert.deepEqual(viewCards(reopened(holder), NOW_MS)[0].checks, viewCards(holder, NOW_MS)[0].checks);
  const { unlocked } = await createVault(VECTOR, "synthetic-pass", holder);
  const backup = await readBackup(await makeBackup(unlocked.vault), VECTOR);
  assert.deepEqual(backup.holder, holder);

  const corrupt = structuredClone(holder);
  corrupt.keys[0].secretKey = "not-a-key";
  assert.throws(() => reopened(corrupt));
  const doubled = structuredClone(holder);
  doubled.cards.push(doubled.cards[0]);
  assert.throws(() => reopened(doubled));

  // A stored card altered after the fact still opens, but is shown as failing its signature.
  const tampered = structuredClone(holder);
  tampered.cards[0].award.created_at += 1;
  const view = viewCards(reopened(tampered), NOW_MS)[0];
  assert.equal(view.card, null);
  assert.equal(view.checks.signature, "invalid");
});

test("only the look-up someone taps for reaches the network, and cards grant no authority", () => {
  const files = fs.readdirSync("src", { recursive: true }).map((name) => path.join("src", String(name))).filter((name) => /\.tsx?$/.test(name));
  assert.ok(files.length >= 4);
  const relays = path.join("src", "relays.ts");
  const users = files.filter((file) => /from "\.+\/(?:.*\/)?relays"/.test(fs.readFileSync(file, "utf8")));
  assert.deepEqual(users.sort(), ["App.tsx", "check.tsx", "give.tsx", "giving.ts"].map((name) => path.join("src", name)), "the card engine never uses relays.ts");
  // Giving cards posts the log and asks for date stamps. Only the Give screen can start that, and only from a tap.
  const giving = path.join("src", "giving.ts");
  const give = path.join("src", "give.tsx");
  const importing = (name) => files.filter((file) => new RegExp('from "\\./' + name + '"').test(fs.readFileSync(file, "utf8")));
  assert.deepEqual(importing("ots"), [giving]);
  assert.deepEqual(importing("giving"), [give]);
  assert.equal((fs.readFileSync(give, "utf8").match(/postFiles\(/g) ?? []).length, 1);
  for (const file of files.filter((name) => ![relays, giving, give].includes(name))) {
    const source = fs.readFileSync(file, "utf8");
    assert.doesNotMatch(source, /postFiles/, file + " may post something");
    assert.equal((source.match(/fetchCopy\(/g) ?? []).length, users.includes(file) ? 1 : 0, file + " looks things up in one place only");
    assert.doesNotMatch(source, /\bfetch\s*\(|XMLHttpRequest|WebSocket|EventSource|sendBeacon|<img|<link|\bimport\s*\(/, file + " may reach the network");
  }
  // Holder state is plain data: importing a card adds a card and nothing else.
  const f = fixture();
  const outcome = importFile(holderWith(f.holder), f.file, NOW);
  assert.deepEqual(Object.keys(outcome.state).sort(), ["cards", "grants", "issuance", "keys", "revocations", "sets", "trusted", "version"]);
  assert.deepEqual(outcome.state.grants, []);
});

test("the plug refuses until granted, then reveals only the named cards it was granted", () => {
  const f = fixture();
  let state = received(f);
  const other = createDefinition(f.issuer.secretKey, "unrelated", { ...baseDefinition, title: "Unrelated" }, NOW_S);
  state = importFile(state, packCard(other, issueAward(f.issuer.secretKey, other, f.holder.publicKey, { claim: "Other." }, NOW_S)), NOW).state;
  const request = { app: "Synthetic app", slugs: ["synthetic", "missing"] };

  assert.deepEqual(readThroughPlug(state, request, NOW_MS), { ok: false, reason: "not-granted" });
  assert.equal(readThroughPlug(state, { app: " ", slugs: ["x"] }, NOW_MS).ok, false);
  state = grantPlug(state, request, NOW);
  assert.equal(isGranted(state, request), true);
  // Asking for more than was granted needs fresh consent.
  assert.equal(isGranted(state, { app: "Synthetic app", slugs: ["synthetic", "unrelated"] }), false);
  assert.equal(readThroughPlug(state, { app: "Another app", slugs: ["synthetic"] }, NOW_MS).ok, false);

  const answer = readThroughPlug(state, request, NOW_MS);
  assert.equal(answer.ok, true);
  assert.equal(answer.cards.length, 1);
  assert.deepEqual(Object.keys(answer.cards[0]).sort(), ["awardedAt", "cardId", "issuerLabel", "issuerTier", "selfCertified", "slug", "stage", "status", "title"]);
  assert.equal(answer.cards[0].slug, "synthetic");
  assert.equal(answer.cards[0].issuerTier, "trusted");
  assert.doesNotMatch(JSON.stringify(answer), new RegExp(f.holder.publicKey + "|" + f.holder.secretKey + "|Synthetic claim"));

  // Quarantined cards and cards awarded to someone else's key are never reported.
  const stranger = fixture();
  const strangerCard = createDefinition(stranger.issuer.secretKey, "synthetic", baseDefinition, NOW_S);
  state = importFile(state, packCard(strangerCard, issueAward(stranger.issuer.secretKey, strangerCard, generateKey().publicKey, { claim: "Not yours." }, NOW_S)), NOW).state;
  assert.equal(readThroughPlug(state, request, NOW_MS).cards.length, 1);

  const restored = reopened(state);
  assert.deepEqual(restored.grants, state.grants);
  assert.equal(readThroughPlug(revokePlug(state, "Synthetic app"), request, NOW_MS).ok, false);

  // Holders saved before plug grants existed still open.
  const legacy = structuredClone(state);
  delete legacy.grants;
  assert.deepEqual(reopened(legacy).grants, []);
  delete legacy.issuance;
  assert.deepEqual(reopened(legacy).issuance, []);
});

test("a card bundle carries every held card to another holder, and forged entries are turned away", () => {
  const f = fixture();
  const state = received(f);
  const bundle = exportBundle(state);
  assert.doesNotMatch(bundle, new RegExp(f.holder.secretKey));
  const elsewhere = importFile(holderWith(f.holder), bundle, NOW);
  assert.equal(elsewhere.kind, "bundle");
  assert.deepEqual([elsewhere.quarantined, elsewhere.added, elsewhere.rejected], [1, 0, 0]);
  assert.equal(importFile(elsewhere.state, bundle, NOW).duplicate, 1);

  const forged = JSON.parse(bundle);
  forged.cards.push({ definition: forged.cards[0].definition, award: { ...forged.cards[0].award, content: JSON.stringify({ v: 1, claim: "Forged." }) } });
  forged.cards.push({ nonsense: true });
  const mixed = importFile(holderWith(f.holder), JSON.stringify(forged), NOW);
  assert.deepEqual([mixed.quarantined, mixed.rejected], [1, 2]);
  assert.equal(importFile(emptyHolder, JSON.stringify({ format: "album-card-bundle", version: 1, cards: "x" }), NOW).kind, "rejected");
});

test("text can't hide invisible characters, and ordinary writing and emoji still work", () => {
  for (const code of [0x200b, 0x200c, 0x200d, 0x200e, 0x200f, 0x061c, 0x2060, 0x2028, 0x2029, 0xfeff, 0xfe0f, 0x85, 0xad, 0x3164, 0xe0041, 0xd800]) {
    const text = "Kop" + String.fromCodePoint(code) + "Fund";
    assert.throws(() => fixture({ issuerName: text }), "U+" + code.toString(16));
    assert.throws(() => fixture({}, { claim: text }), "U+" + code.toString(16));
  }
  const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}";
  const england = "\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}";
  for (const title of ["José’s café", "Първа карта", "第一张卡", "بطاقة أولى", "Heart \u2764\uFE0F", "Wave \u{1F44B}\u{1F3FD}", "One 1\uFE0F\u20E3", family, england])
    assert.equal(readCardFile(fixture({ title }).file).ok, true, title);
  assert.equal(readCardFile(fixture({ description: "Two\nlines" }).file).ok, true);
});

test("a self-certified card is accepted and says so everywhere it is reported", () => {
  const self = generateKey();
  const definition = createDefinition(self.secretKey, "self", baseDefinition, NOW_S);
  const award = issueAward(self.secretKey, definition, self.publicKey, { claim: "Mine." }, NOW_S);
  const file = packCard(definition, award);
  assert.equal(readCardFile(file).card.selfCertified, true);
  const f = fixture();
  assert.equal(readCardFile(f.file).card.selfCertified, false);

  const request = { app: "Synthetic app", slugs: ["self", "synthetic"] };
  let state = addKey(received(f), "Me", self, NOW);
  state = acceptCard(importFile(state, file, NOW).state, award.id, NOW, "Me");
  const answer = readThroughPlug(grantPlug(state, request, NOW), request, NOW_MS);
  assert.deepEqual(answer.cards.map((card) => [card.slug, card.selfCertified]), [["synthetic", false], ["self", true]]);
});
