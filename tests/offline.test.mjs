import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const SITE = "https://album.example/app/";
const PAGES = { "": "Album", "check.html": "Check", "icon.svg": "icon" };
/** The service worker as the build leaves it, run against a pretend site whose answers can be changed. */
async function worker(site) {
  const kept = new Map();
  const at = (file) => new URL(typeof file === "string" ? file : file.url, SITE);
  const cache = {
    put: async (file, response) => void kept.set(at(file).href, response),
    match: async (file) => kept.get(at(file).href.split("?")[0])?.clone(),
  };
  const on = {};
  const self = { location: new URL(SITE + "sw.js"), addEventListener: (name, run) => (on[name] = run), skipWaiting() {}, clients: { claim() {} } };
  const source = readFileSync("public/sw.js", "utf8").replace('const FILES = ["./"];', 'const FILES = ["./", "./check.html", "./icon.svg"];');
  vm.runInNewContext(source, { self, URL, Response, Error, Promise, caches: { open: async () => cache, keys: async () => [] }, fetch: async (file) => site.answer(at(file)) });
  let installed;
  on.install({ waitUntil: (work) => (installed = work) });
  await installed;
  return async (path, mode = "navigate") => {
    let answer;
    on.fetch({ request: { url: SITE + path, method: "GET", mode }, respondWith: (work) => (answer = work) });
    return answer;
  };
}
const up = (url) => {
  const page = PAGES[url.href.slice(SITE.length)];
  return page ? new Response(page) : new Response("no such page", { status: 404 });
};

test("Album still opens after its host takes it down or goes away", async () => {
  const site = { answer: up };
  const open = await worker(site);
  site.answer = () => new Response("This site was taken down", { status: 404 });
  // Twice, so an error page that got kept the first time would show the second.
  for (const _ of [1, 2]) {
    assert.equal(await (await open("")).text(), "Album");
    assert.equal(await (await open("index.html")).text(), "Album");
    assert.equal(await (await open("check.html")).text(), "Check");
    assert.equal(await (await open("check")).text(), "Check");
  }
  assert.equal((await open("nothing.js", "no-cors")).status, 404);
  site.answer = () => Promise.reject(new Error("offline"));
  assert.equal(await (await open("")).text(), "Album");
  assert.equal(await (await open("check.html")).text(), "Check");
  assert.equal((await open("nothing.js", "no-cors")).type, "error");
});
test("a new version from the site is used while the site is up", async () => {
  const site = { answer: up };
  const open = await worker(site);
  site.answer = () => new Response("Newer Album");
  assert.equal(await (await open("")).text(), "Newer Album");
});
