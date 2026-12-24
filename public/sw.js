/* MyAhlawy service worker - keeps the app and the gate scanner opening when the phone has no signal.
 *
 * - The pages, scripts and styles are saved the first time the app loads online. Online, the newest copy is
 *   always used (so a deploy shows up at once); the saved copy is only the fallback.
 * - A few public read-only lists (settings, events, ladder, tournaments) get the same treatment, so the
 *   app starts offline. Nothing else under /api is ever saved: sign-in, members, rosters, check-ins and
 *   every admin call go straight to the server (the scanner keeps its own queue, see app.js).
 */
const SW_VERSION = "v1";
const CACHE = "myahlawy-shell-" + SW_VERSION;
const SHELL = [
  "/", "/index.html", "/styles.css", "/card.css", "/i18n.js", "/jsQR.js", "/offline.js", "/app.js", "/league.js", "/awards.js",
  "/sim.js", "/runner.js", "/card.js", "/pscore.js", "/users.js", "/ahly-crest.png",
];
const PUBLIC_API = new Set(["/api/settings", "/api/events", "/api/ladder", "/api/tournaments"]);
const NETWORK_WAIT_MS = 4500; // on a bad signal, give up on the network after this long and use the saved copy

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) =>
      // One by one, so a missing optional file does not stop the rest from being saved.
      Promise.all(SHELL.map((url) => cache.add(new Request(url, { cache: "reload" })).catch(() => null)))
    ).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith("myahlawy-shell-") && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

function networkFirst(request, fallbackKey) {
  return new Promise((resolve) => {
    let settled = false;
    const useCache = () =>
      caches.open(CACHE).then((cache) => cache.match(fallbackKey || request, { ignoreSearch: false })).then((hit) => hit || null);
    const timer = setTimeout(() => {
      useCache().then((hit) => { if (hit && !settled) { settled = true; resolve(hit); } });
    }, NETWORK_WAIT_MS);
    fetch(request)
      .then((res) => {
        clearTimeout(timer);
        if (res && res.ok && res.type === "basic") {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put(fallbackKey || request, copy)).catch(() => {});
        }
        if (!settled) { settled = true; resolve(res); }
      })
      .catch(() => {
        clearTimeout(timer);
        if (settled) return;
        useCache().then((hit) => {
          settled = true;
          resolve(hit || new Response("", { status: 503, statusText: "Offline" }));
        });
      });
  });
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // fonts etc.: the browser handles them
  if (req.headers.has("range")) return; // video seeking
  const path = url.pathname;
  if (path.startsWith("/api/")) {
    if (PUBLIC_API.has(path)) event.respondWith(networkFirst(req));
    return; // every other API call is never saved
  }
  if (path === "/sw.js") return;
  // The main page: any address that opens the app (e.g. /?lang=en) falls back to the saved index page.
  if (req.mode === "navigate") {
    if (path === "/" || path === "/index.html") event.respondWith(networkFirst(req, "/index.html"));
    return;
  }
  if (/\.(js|css|png|jpg|jpeg|svg|ico|webp|woff2?)$/i.test(path) && !path.startsWith("/uploads/")) {
    event.respondWith(networkFirst(req));
  }
});
