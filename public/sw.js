// Keeps Album working offline, and if the site it came from is taken down. Caches only Album's own files; it never
// talks to any other site. The build fills in the two lines below (see vite.config.ts).
const VERSION = "dev";
const FILES = ["./"];
const CACHE = "album-" + VERSION;

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => Promise.all(FILES.map((file) => keep(cache, file)))));
  self.skipWaiting();
});
self.addEventListener("activate", (event) => {
  event.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key)))));
  self.clients.claim();
});
self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || url.origin !== self.location.origin) return;
  // Network first, so a new version arrives when online. The kept copy answers when offline, and also when the site
  // answers with an error: a host that takes Album down sends an error page, which must not replace Album.
  event.respondWith(
    fetch(event.request).then(
      async (response) => (response.ok || response.type === "opaqueredirect" ? response : ((await kept(event.request)) ?? response)),
      async () => (await kept(event.request)) ?? (event.request.mode === "navigate" ? await kept("./") : undefined) ?? Response.error(),
    ),
  );
});

async function keep(cache, file) {
  const response = await fetch(file, { cache: "no-cache" });
  if (!response.ok) throw new Error("Couldn't fetch " + file);
  // Some hosts send check.html on to check. A browser won't open a kept page that remembers being sent on, so keep a clean copy.
  await cache.put(file, new Response(await response.blob(), { headers: { "content-type": response.headers.get("content-type") ?? "" } }));
}
async function kept(request) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(request, { ignoreSearch: true });
  if (hit) return hit;
  const url = typeof request === "string" ? new URL(request, self.location) : new URL(request.url);
  // The other names hosts give the two pages.
  if (/\/index(\.html)?$/.test(url.pathname)) return cache.match("./");
  return url.pathname.endsWith("/check") ? cache.match("./check.html") : undefined;
}
