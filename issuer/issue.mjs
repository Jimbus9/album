import { createRequire } from "node:module";
import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import * as desk from "./desk.mjs";

/** The issuer's tool. See docs/issuing.md. Run it with: npm run issue -- <what to do> <folder> */
const require = createRequire(import.meta.url);
const { RELAYS, fetchCopy, gather, postFiles } = require("../.test-build/relays.js");
const { cleanWords, newWords, wordsValid } = require("../.test-build/vault.js");
const { finishStamp, inBlock, requestStamp } = require("../.test-build/ots.js");
const { albumWords } = require("../.test-build/master.js");
const { addStamp } = require("../.test-build/engine/issuance.js");

const ALBUM = "https://jimbus9.github.io/album/";
const HELP = `Give cards, and keep the public log of every card given.

  npm run issue -- start    <folder>    set up, from your master set of 12 words
  npm run issue -- album    <folder>    show your own Album's 12 words, made from the master
  npm run issue -- design   <folder>    make a kind of card, or a new version of one
  npm run issue -- give     <folder>    give a card to one person
  npm run issue -- give     <folder> --card <handle> --list people.csv
                                        give one kind of card to many people
  npm run issue -- withdraw <folder>    withdraw a card
  npm run issue -- stamp    <folder>    date-stamp the log; run it again a day later to finish
  npm run issue -- post     <folder>    put the public files on Nostr again, if any have gone
  npm run issue -- fetch    <new folder> --issuer npub1…
                                        get an issuer's public files back from Nostr
  npm run issue -- status   <folder>    check the folder and say what's in it

give, withdraw and stamp post to Nostr by themselves; --no-post stops that.
If you have a website, you can put <folder>/public there too. Never publish <folder>/private.
More: docs/issuing.md`;

const say = (text = "") => console.log(text);
const count = (n, one, many) => n + " " + (n === 1 ? one : many);
const now = () => Math.floor(Date.now() / 1000);

let muted = false;
const screen = new Writable({
  write(chunk, _encoding, done) {
    if (!muted) process.stdout.write(chunk);
    done();
  },
});
let lines;
let reader;
async function ask(question, { hidden = false, allowEmpty = false } = {}) {
  reader ??= createInterface({ input: process.stdin, output: screen, terminal: process.stdin.isTTY });
  lines ??= reader[Symbol.asyncIterator]();
  for (;;) {
    reader.setPrompt(question + " ");
    reader.prompt();
    muted = hidden;
    const { value, done } = await lines.next();
    muted = false;
    if (hidden || !process.stdin.isTTY) say();
    if (done) throw new Error("Stopped. Nothing more was done.");
    if (value.trim() || allowEmpty) return value.trim();
  }
}
async function yes(question) {
  return /^y(es)?$/i.test(await ask(question + " (yes/no)"));
}

async function start(dir) {
  if (existsSync(desk.paths(dir).key)) throw new Error("There is already an issuer in this folder.");
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  let parent = dir;
  while (!existsSync(parent)) parent = dirname(parent);
  const inside = relative(realpathSync(root), realpathSync(parent));
  if (!inside.startsWith("..") && resolve(inside) !== inside) throw new Error("Choose a folder outside Album's code. That code is public, and this folder will hold a key and people's names for cards.");

  say("Everything comes from one master set of 12 words, kept on paper. The issuer's key and your own Album's words are both made from it. The master isn't saved here. Use words made only for this, never a bitcoin wallet's.");
  let master;
  if (await yes("Make 12 new words now? Say no to type words you already have.")) {
    master = newWords();
    say("\nWrite these on paper. They won't be shown again.\n");
    master.split(" ").forEach((word, i) => say(String(i + 1).padStart(4) + ". " + word));
    say();
    await ask("Press Enter when they're on paper.", { allowEmpty: true });
    if (process.stdout.isTTY) process.stdout.write("\x1b[2J\x1b[3J\x1b[H");
    while (cleanWords(await ask("Type all 12 from the paper, to check it:", { hidden: true })) !== master) say("That doesn't match. Look at the paper and try again.");
  } else {
    master = cleanWords(await ask("Type the 12 master words, with spaces between (they won't show):", { hidden: true }));
    if (!wordsValid(master)) throw new Error("Those aren't 12 valid words. Nothing was saved.");
  }
  say("\nA passcode locks the key on this computer. You'll type it each time you give cards.");
  let passcode;
  for (;;) {
    passcode = await ask("Choose a passcode, 10 characters or more (it won't show):", { hidden: true });
    if (passcode.length < 10) say("Too short.");
    else if (passcode === (await ask("The same again:", { hidden: true }))) break;
    else say("Those didn't match.");
  }
  const name = await ask("The issuer's name, as cards will show it:");
  const collection = (await ask("A name for this set of cards (Enter for the same):", { allowEmpty: true })) || name;
  const issuer = await desk.start(dir, { master, passcode, name, collection, album: ALBUM });
  say("\nReady. The issuer's public key, to publish wherever people know this issuer from:\n" + desk.npub(issuer));
  say("\nFor your own Album's words: npm run issue -- album <folder>");
  say("To make your first card: npm run issue -- design <folder>");
}

/** Shows the words for the issuer's own Album. They aren't saved, because the master always gives the same ones. */
async function album(dir) {
  const master = cleanWords(await ask("Type the 12 master words from your paper (they won't show):", { hidden: true }));
  if (!wordsValid(master)) throw new Error("Those aren't 12 valid words.");
  if (!desk.isMaster(dir, master)) throw new Error("This folder wasn't set up from those words.");
  say("\nThese are your own Album's words, made from the master. Anyone who sees them can use your card keys, but can't sign cards as the issuer.");
  say("In Album on your phone, choose \"I already have recovery words\" and type them in. An Album already set up with other words has to start again, and cards given to its old keys can't move across.\n");
  albumWords(master).split(" ").forEach((word, i) => say(String(i + 1).padStart(4) + ". " + word));
  say("\nYou needn't write them down: your paper brings them back.");
  await ask("Press Enter when they're in Album, to clear them from this screen.", { allowEmpty: true });
  if (process.stdout.isTTY) process.stdout.write("\x1b[2J\x1b[3J\x1b[H");
}

async function unlock(dir) {
  desk.about(dir);
  return desk.unlock(dir, await ask("Passcode:", { hidden: true }));
}

async function design(dir) {
  const { name } = desk.about(dir);
  const fields = {
    title: await ask("The card's name:"),
    description: await ask("What the card is, in a sentence or two:"),
    criteria: await ask("How someone earns it:"),
    category: (await yes("Does it say something about the person, like an achievement? No means it's just something to own.")) ? "credential" : "collectible",
  };
  const before = desk.currentDesigns(dir).some((item) => item.tags[0][1] === desk.handleFrom(fields.title));
  if (before && !(await yes("There is already a card with that name. Make a new version? Cards already given keep the old one."))) return say("Nothing changed.");
  const { slug, version } = desk.addDesign(dir, await unlock(dir), fields, now());
  say('\nSigned by "' + name + '": ' + fields.title + ", version " + version + ". Its handle is " + slug + ".");
}

/** One person a line: card key, comma or tab, then what the card says. Blank lines and lines starting with # are skipped. */
function readList(file) {
  return readFileSync(file, "utf8")
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .filter((line) => line.trim() && !line.startsWith("#"))
    .map((line) => {
      const [, holder, rest = ""] = /^\s*"?([^",\t]*)"?\s*(?:[,\t](.*))?$/s.exec(line) ?? [undefined, line];
      const claim = rest.trim();
      return { holder: holder.trim(), claim: /^".*"$/.test(claim) ? claim.slice(1, -1).replace(/""/g, '"') : claim };
    });
}

async function give(dir, options) {
  const { issuer } = desk.about(dir);
  const kinds = desk.currentDesigns(dir);
  if (kinds.length < 1) throw new Error("There are no cards yet. Make one with design first.");
  let slug = options.card;
  if (!slug) {
    say("Cards: " + kinds.map((item) => item.tags[0][1]).join(", "));
    slug = kinds.length === 1 ? kinds[0].tags[0][1] : await ask("Which card?");
  }
  const people = options.list
    ? readList(options.list)
    : [{ holder: options.to ?? (await ask("Their card key, from their Album (npub1…):")), claim: options.says ?? (await ask("What should the card say about them?")) }];
  const { definition, plan } = desk.planCards(dir, slug, people, { again: options.again });
  const { title, criteriaVersion } = JSON.parse(definition.content);

  say("\n" + title + " (version " + criteriaVersion + "), to " + (plan.length === 1 ? "one person" : plan.length + " people") + ":");
  for (const { holder, claim } of plan.slice(0, 5)) say("  " + desk.npub(holder).slice(0, 16) + "…  " + claim);
  if (plan.length > 5) say("  and " + (plan.length - 5) + " more");
  if (plan.some((item) => item.self || item.holder === issuer)) say((plan.length === 1 ? "This" : "One of these") + " is to yourself. That card is self-certified, and will say so to everyone who sees it.");
  if (!options.yes && !(await yes("Sign, and post the log to Nostr? What goes on the log stays there for good. A card can be withdrawn, but not taken off the log."))) return say("Nothing was signed.");

  if (!options["no-post"]) await checkNothingNewer(dir, issuer, options);
  const cards = desk.giveCards(dir, await unlock(dir), { definition, plan }, now());
  say("\n" + (cards.length === 1 ? "Card signed" : cards.length + " cards signed") + " and added to the log.");
  if (cards.length === 1) say("Send this link to the person privately. It carries the whole card:\n\n" + cards[0].link + "\n");
  say("Links and card files are in " + join(dir, "private", "given") + (cards.length > 1 ? ", named:" : "."));
  if (cards.length > 1) for (const card of cards) say("  " + card.name + "  " + desk.npub(card.holder).slice(0, 16) + "…  " + card.claim.slice(0, 60));
  if (!options["no-stamp"]) await stamp(dir);
  await postAfter(dir, options);
}

/** The same issuer may also give cards from Album. Two logs that don't follow on would both be refused, so stop first. */
async function checkNothingNewer(dir, issuer, options) {
  const { events, reached, asked } = await gather(issuer, relaysFrom(options));
  if (reached * 2 <= asked) throw new Error("Only " + reached + " of " + asked + " Nostr servers answered, so your log can't be checked. Nothing was signed. Try later, or add --no-post if this folder is the only place you give cards.");
  const known = new Set(desk.readLog(dir).log?.entryIds);
  if (events.some((event) => event.kind === 8111 && !known.has(event.id))) throw new Error("Cards have been given as this issuer from somewhere else, such as Album. Nothing was signed. Keep giving them from there.");
}

async function withdraw(dir, options) {
  const card = desk.findCard(dir, options.id ?? (await ask("Which card? Give its file name from private/given, or the start of its id:")));
  say("\n" + card.definition.title + ", given " + new Date(card.awardedAt * 1000).toISOString().slice(0, 10) + ": " + card.claims.claim);
  if (!options.yes && !(await yes("Withdraw it?"))) return say("Nothing changed.");
  desk.withdraw(dir, await unlock(dir), card.id, now());
  say("Withdrawn. It stays on the log.");
  await postAfter(dir, options);
}

async function stamp(dir, options) {
  let { raw, log } = desk.readLog(dir);
  if (!log) return say("Nothing to stamp yet: no cards have been given.");
  let waiting = 0;
  let done = 0;
  let problem;
  for (const { entry, stamp: old } of JSON.parse(raw).entries) {
    if (inBlock(entry.id, old)) continue;
    try {
      const next = old ? await finishStamp(entry.id, old) : await requestStamp(entry.id);
      if (next) {
        raw = addStamp(raw, entry.id, next);
        desk.saveLog(dir, raw);
      }
      if (old && next) done++;
      else waiting++;
    } catch (error) {
      problem = error.message;
    }
  }
  if (done) say(done + (done === 1 ? " entry is" : " entries are") + " now stamped in a Bitcoin block.");
  if (done && options) await postAfter(dir, options);
  if (waiting) say("The date stamp is waiting for Bitcoin, which takes some hours to confirm it. Run stamp again tomorrow.");
  if (problem) say("Stamping didn't finish: " + problem + " The cards and log are fine. Run stamp again later.");
  if (!done && !waiting && !problem) say("Every entry is already stamped.");
}

function status(dir) {
  const { name, issuer } = desk.about(dir);
  say(name + "\n" + desk.npub(issuer) + "\n");
  const { raw, log } = desk.readLog(dir);
  const withdrawn = desk.withdrawnIds(dir);
  const given = desk.givenCards(dir);
  for (const item of desk.designs(dir)) {
    const { title, criteriaVersion } = JSON.parse(item.content);
    say(title + ", version " + criteriaVersion + " (" + item.tags[0][1] + "): " + (log?.counts.get(item.id) ?? 0) + " given");
  }
  const stamped = log ? JSON.parse(raw).entries.filter((item) => inBlock(item.entry.id, item.stamp)).length : 0;
  say("\nLog: " + (log ? count(log.awards.size, "card", "cards") + " in " + count(log.entryIds.length, "entry", "entries") + ", " + stamped + " stamped in a block. Signatures and order check out." : "not started.") + " Withdrawn: " + withdrawn.length + ".");
  const missing = desk.missingFromLog(dir).length;
  if (missing) say(missing + " saved " + (missing === 1 ? "card isn't" : "cards aren't") + " on the log. They'll be added the next time you give a card.");
  const extra = log ? log.awards.size - (given.length - missing) : 0;
  if (extra) say(extra + " on the log " + (extra === 1 ? "has" : "have") + " no card file in private/given.");
}

const relaysFrom = (options) => options.relays?.split(",").map((url) => url.trim()).filter(Boolean) ?? RELAYS;
/** After a change. A relay that's down mustn't look like the cards failed. */
async function postAfter(dir, options) {
  if (options["no-post"]) return say("Not posted. When you're ready: npm run issue -- post <folder>");
  say("\nPosting to Nostr.");
  try {
    await post(dir, options);
  } catch (error) {
    say(error.message);
  }
}
async function post(dir, options) {
  desk.about(dir);
  if (!desk.readLog(dir).log) throw new Error("Nothing to post yet: no cards have been given.");
  const p = desk.paths(dir);
  const text = (file) => readFileSync(file, "utf8");
  const results = await postFiles({ log: text(p.log), cards: text(p.cards), withdrawn: text(p.withdrawn) }, relaysFrom(options));
  for (const { url, ok, sent, reason } of results) say(url + ": " + (!ok ? "didn't finish: " + reason : sent ? sent + " new sent" : "already up to date"));
  const good = results.filter((item) => item.ok).length;
  if (good < 1) throw new Error("No relay has a full copy. Your files are fine. Run post again later.");
  say("\n" + count(good, "relay has", "relays have") + " a full copy.");
}
async function fetchBack(dir, options) {
  const p = desk.paths(dir);
  if (existsSync(p.log)) throw new Error("There is already a log in that folder. Choose a new folder.");
  const issuer = desk.readKey(options.issuer ?? (await ask("The issuer's public key (npub1…):")));
  const copy = await fetchCopy(issuer, relaysFrom(options));
  mkdirSync(join(dir, "public"), { recursive: true });
  desk.save(p.cards, JSON.stringify({ format: "album-designs", version: 1, definitions: copy.definitions }));
  if (copy.withdrawn) desk.save(p.withdrawn, copy.withdrawn);
  desk.save(p.log, copy.log);
  say("Got the log back from " + count(copy.reached, "relay", "relays") + ": " + count(copy.cards, "card", "cards") + " in " + count(copy.entries, "entry", "entries") + ". Signatures and order check out.");
  if (!copy.withdrawn) say("No withdrawn list was found.");
  say("If the issuer has given cards since the last copy, those won't be in it.");
}

const COMMANDS = { start, album, design, give, withdraw, stamp, post, fetch: fetchBack, status };
try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      card: { type: "string" }, list: { type: "string" }, to: { type: "string" }, says: { type: "string" }, id: { type: "string" }, issuer: { type: "string" }, relays: { type: "string" },
      again: { type: "boolean" }, yes: { type: "boolean" }, "no-stamp": { type: "boolean" }, "no-post": { type: "boolean" }, help: { type: "boolean" },
    },
  });
  const [command, folder] = positionals;
  if (!Object.hasOwn(COMMANDS, command ?? "") || !folder || values.help) say(HELP);
  else await COMMANDS[command](resolve(folder), values);
} catch (error) {
  console.error("\n" + error.message);
  process.exitCode = 1;
} finally {
  reader?.close();
}
