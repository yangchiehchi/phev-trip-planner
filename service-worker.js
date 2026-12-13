// Always try the network first, so updates show up right away.
// The saved copies are only used when offline.
const CACHE_NAME = "ev-gas-calculator-v3";
const APP_SHELL = [
  "./",
  "./styles.css?v=2",
  "./app.js?v=2",
  "./drives.js",
  "./examples.js",
  "./quote.js",
  "./vendor/leaflet/leaflet.js",
  "./vendor/leaflet/leaflet.css",
  "./manifest.webmanifest",
  "./ev_gas_defaults.conf?v=2",
  "./icons/icon-192.png",
  "./icons/icon-512.png"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL.map((url) => new Request(url, { cache: "reload" }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET" || new URL(request.url).origin !== self.location.origin) {
    return;
  }
  const isPage = request.mode === "navigate";
  event.respondWith(
    fetch(isPage ? request.url : request, { cache: "no-cache" })
      .then((response) => {
        if (response.ok) {
          const copy = response.clone();
          event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.put(isPage ? "./" : request, copy)));
        }
        return response;
      })
      .catch(async () => {
        // Only this version's copies, never ones left behind by an older version.
        const cache = await caches.open(CACHE_NAME);
        return (await cache.match(isPage ? "./" : request)) || Response.error();
      })
  );
});
