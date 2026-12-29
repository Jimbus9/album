import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { fetchCopy, postFiles: post } = require("../.test-build/relays.js");
const { createDefinition, createRevocationList, generateKey, issueAward } = require("../.test-build/engine/protocol.js");
const { addStamp, extendIssuanceLog, readIssuanceFile } = require("../.test-build/engine/issuance.js");

const T = 1_767_268_800;
/** A relay in memory: small pages, and only the newest of each addressable event, as real ones do. */
function relays(stores, { refuse = false } = {}) {
  return class extends EventTarget {
    constructor(url) {
      super();
      this.store = stores[url];
      setTimeout(() => this.dispatchEvent(new Event(this.store ? "open" : "error")));
    }
    say(...message) {
      setTimeout(() => this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) })));
    }
    send(text) {
      const [type, a, filter] = JSON.parse(text);
      if (type === "EVENT") {
        if (refuse) return this.say("OK", a.id, false, "blocked: no");
        const handle = (event) => (event.kind >= 30000 ? event.kind + event.pubkey + event.tags[0][1] : event.id);
        const old = this.store.findIndex((event) => handle(event) === handle(a));
        if (old >= 0) this.store.splice(old, 1);
        this.store.push(a);
        this.say("OK", a.id, true, "");
      } else if (type === "REQ") {
        const match = this.store
          .filter((e) => filter.kinds.includes(e.kind) && (!filter.authors || filter.authors.includes(e.pubkey)) && (!filter["#e"] || filter["#e"].includes(e.tags[0][1])) && e.created_at <= (filter.until ?? Infinity))
          .sort((x, y) => y.created_at - x.created_at);
        for (const event of match.slice(0, 3)) this.say("EVENT", a, event);
        this.say("EOSE", a);
      }
    }
    close() {}
  };
}
function stampFor(digest) {
  const head = Buffer.from("004f70656e54696d657374616d7073000050726f6f6600bf89e2e884e892940108", "hex");
  return Buffer.concat([head, Buffer.from(digest, "hex"), Buffer.from("000588960d73d7190103fbf736", "hex")]).toString("base64");
}
function issued(entries = 7) {
  const { secretKey, publicKey } = generateKey();
  const definition = createDefinition(secretKey, "s", { title: "S", description: "D", category: "credential", issuerName: "S", collection: "C", criteria: "X", criteriaVersion: "1" }, T);
  let log = null;
  let first;
  for (let i = 0; i < entries; i++) {
    const award = issueAward(secretKey, definition, generateKey().publicKey, { claim: "x" }, T + i);
    first ??= award.id;
    log = extendIssuanceLog(secretKey, log, [{ def: definition.id, awards: [award.id] }], T + i);
  }
  const id = readIssuanceFile(log).log.entryIds[0];
  log = addStamp(log, id, stampFor(id));
  const files = { log, cards: JSON.stringify({ definitions: [definition] }), withdrawn: createRevocationList(secretKey, [first], T + 50) };
  return { secretKey, publicKey, definition, files };
}

test("what is posted comes back the same, and only what's missing is sent", async () => {
  const { publicKey, definition, files } = issued();
  const stores = { a: [], b: [] };
  const Socket = relays(stores);
  const results = await post(files, ["a", "b", "down"], Socket);
  assert.deepEqual(results.map((item) => item.sent), [10, 10, undefined], "7 entries, a design, a list and a stamp");
  assert.match(results[2].reason, /connect/);
  assert.equal((await post(files, ["a"], Socket))[0].sent, 0);

  // Each relay has lost something different.
  stores.a.splice(2, 2);
  stores.b.splice(5, 1);
  const copy = await fetchCopy(publicKey, ["a", "b", "down"], Socket);
  assert.equal(copy.log, files.log);
  assert.equal(copy.withdrawn, files.withdrawn);
  assert.deepEqual(copy.definitions, [definition]);
});

test("a gap, a rewritten log, a forgery or a bad stamp isn't accepted", async () => {
  const { secretKey, publicKey, files } = issued(3);
  const store = [];
  const Socket = relays({ a: store });
  await post(files, ["a"], Socket);
  const good = [...store];
  const reset = (events) => store.splice(0, store.length, ...events);

  reset(good.filter((event) => event.id !== readIssuanceFile(files.log).log.entryIds[1]));
  await assert.rejects(fetchCopy(publicKey, ["a"], Socket), /missing/);
  const other = JSON.parse(extendIssuanceLog(secretKey, null, [{ def: "a".repeat(64), awards: ["b".repeat(64)] }], T)).entries[0].entry;
  reset([...good, other]);
  await assert.rejects(fetchCopy(publicKey, ["a"], Socket), /two different versions/);
  reset([...good, { ...other, content: other.content + " " }]);
  assert.equal((await fetchCopy(publicKey, ["a"], Socket)).log, files.log, "a broken signature is ignored");
  reset(good.map((event) => (event.kind === 1040 ? { ...event, content: "AAAA" } : event)));
  assert.ok(!(await fetchCopy(publicKey, ["a"], Socket)).log.includes("stamp"));
  reset([]);
  await assert.rejects(fetchCopy(publicKey, ["a"], Socket), /no log/);
});

test("a relay that refuses is reported", async () => {
  const [result] = await post(issued(1).files, ["a"], relays({ a: [] }, { refuse: true }));
  assert.deepEqual([result.ok, result.reason], [false, "blocked: no"]);
});
