// Mirror ALL of Seraph under <scope>g/ by fetching from jsDelivr (subresource
// fetches — extension blockers don't block them). Seraph games use relative paths
// (../../storage/...), so mirroring the whole repo makes shared engines resolve.
const SERAPH = "https://cdn.jsdelivr.net/gh/pug0806/seraph@main";
const MIME = { html:"text/html",htm:"text/html",js:"application/javascript",mjs:"application/javascript",
  css:"text/css",json:"application/json",png:"image/png",jpg:"image/jpeg",jpeg:"image/jpeg",gif:"image/gif",
  svg:"image/svg+xml",webp:"image/webp",ico:"image/x-icon",wasm:"application/wasm",mp3:"audio/mpeg",
  ogg:"audio/ogg",wav:"audio/wav",woff:"font/woff",woff2:"font/woff2",ttf:"font/ttf",otf:"font/otf",
  data:"application/octet-stream",mem:"application/octet-stream",unityweb:"application/octet-stream",
  nes:"application/octet-stream",sfc:"application/octet-stream",smc:"application/octet-stream",
  gba:"application/octet-stream",gb:"application/octet-stream",gbc:"application/octet-stream",
  n64:"application/octet-stream",z64:"application/octet-stream",nds:"application/octet-stream",
  bin:"application/octet-stream",swf:"application/x-shockwave-flash",txt:"text/plain" };
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (url.origin !== self.location.origin) return;
  const scope = new URL(self.registration.scope).pathname;
  const prefix = scope + "g/";
  if (!url.pathname.startsWith(prefix)) return;
  let path = url.pathname.slice(prefix.length);
  if (path === "" || path.endsWith("/")) path += "index.html";
  e.respondWith((async () => {
    try {
      const r = await fetch(SERAPH + "/" + path, { cache: "force-cache" });
      const body = await r.arrayBuffer();
      const ext = (path.split("?")[0].split(".").pop() || "").toLowerCase();
      const ct = MIME[ext] || r.headers.get("content-type") || "application/octet-stream";
      return new Response(body, { status: r.status, headers: { "content-type": ct } });
    } catch (err) { return new Response("fetch-fail: " + err.message, { status: 502 }); }
  })());
});
