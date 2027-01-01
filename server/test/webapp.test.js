/**
 * Serving the app from the API's own origin.
 *
 * This exists because of a real failure: opened as a claude.ai artifact, the
 * page ran under `connect-src 'self'` and the browser refused every API call
 * before it was sent. A page may only call the origin it came from, so the
 * API serves the page.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { writeFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createApp } from "../src/http/app.js";
import { createMemoryStore } from "../src/store/memory.js";
import { createMatchmaker } from "../src/competition/matchmaking.js";
import { loadWebApp, pageFor, loadStaticPage } from "../src/http/webapp.js";

const PAGE = `<!doctype html><title>Keyvoria</title>
<script>const DEFAULT_API_BASE = "";</script>`;

async function pageAt() {
  const dir = await mkdtemp(join(tmpdir(), "kv-"));
  const path = join(dir, "keyvoria.html");
  await writeFile(path, PAGE);
  return path;
}

async function serve(webApp) {
  const app = createApp({
    store: createMemoryStore(), matchmaker: createMatchmaker(), webApp,
    config: { sessionSecret: "x".repeat(40) },
  });
  const s = http.createServer(app);
  await new Promise((r) => s.listen(0, r));
  const base = `http://127.0.0.1:${s.address().port}`;
  return { base, close: () => new Promise((r) => s.close(r)) };
}

test("the app is served at the root, pointed at the origin it came from", async () => {
  const webApp = await loadWebApp({ path: await pageAt() });
  const s = await serve(webApp);
  try {
    const res = await fetch(s.base + "/");
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type"), /text\/html/);
    const html = await res.text();
    // Without this the page has no idea where its API is, which is the whole point.
    assert.match(html, new RegExp(`const DEFAULT_API_BASE = "${s.base}";`));
    assert.doesNotMatch(html, /DEFAULT_API_BASE = "";/);
  } finally { await s.close(); }
});

test("an origin taken from headers cannot inject script into the page", async () => {
  /* The origin comes from the Host header, which a client controls. Tested
     against pageFor directly: fetch() refuses to send a forged Host, so going
     through the server would quietly test nothing. */
  const webApp = await loadWebApp({ path: await pageAt() });
  for (const nasty of ['https://evil";alert(1);//', 'https://x</script><script>alert(1)',
                       "https://y';alert(1);//", "https://z\\"]) {
    const { html } = pageFor(webApp, nasty);
    /* Greedy to the last `;` on the line: a non-greedy match stops at a `;`
       inside the value itself, which is exactly what these inputs contain. */
    const line = html.match(/const DEFAULT_API_BASE = .*;/)[0];
    /* The HTML parser must never see a tag inside the value: `</script>` there
       ends the element and everything after it becomes executable. */
    assert.ok(!/[<>]/.test(line), `a raw angle bracket reached the page: ${line}`);
    /* And the string must not be closed early. An escaped quote (\") is fine;
       a bare one is not. */
    assert.doesNotMatch(line, /[^\\]";\s*alert/, `escaped out of the string: ${line}`);
    // ...and the value must still parse back to exactly what came in.
    assert.equal(JSON.parse(line.slice(line.indexOf("=") + 1, -1).trim()), nasty);
  }
});

test("the page revalidates cheaply rather than being re-sent", async () => {
  const webApp = await loadWebApp({ path: await pageAt() });
  const s = await serve(webApp);
  try {
    const first = await fetch(s.base + "/");
    const etag = first.headers.get("etag");
    assert.ok(etag);
    assert.equal(first.headers.get("cache-control"), "no-cache");
    const second = await fetch(s.base + "/", { headers: { "if-none-match": etag } });
    assert.equal(second.status, 304, "a deploy must reach people, but unchanged bytes must not");
  } finally { await s.close(); }
});

test("the API is unaffected when the page is not bundled", async () => {
  const webApp = await loadWebApp({ path: "/nonexistent/keyvoria.html", log: () => {} });
  assert.equal(webApp, null, "a missing page must not stop the server from booting");
  const s = await serve(webApp);
  try {
    assert.equal((await fetch(s.base + "/health")).status, 200);
    const root = await fetch(s.base + "/");
    assert.equal(root.status, 404, "nothing at / rather than a broken page");
  } finally { await s.close(); }
});

test("the per-origin cache is bounded, since Host is attacker-controlled", async () => {
  const webApp = await loadWebApp({ path: await pageAt() });
  for (let i = 0; i < 50; i++) pageFor(webApp, `https://host-${i}.example`);
  assert.ok(webApp.cache.size <= 8, `cache grew to ${webApp.cache.size}`);
  // and it still returns a correct page for an origin it did not keep
  const { html } = pageFor(webApp, "https://keyvoria.example");
  assert.match(html, /DEFAULT_API_BASE = "https:\/\/keyvoria\.example";/);
});

test("the page Stripe returns a payer to is served, not the auth gate", async () => {
  /* success_url is /subscribed. It arrives as a plain browser navigation with
     no Authorization header, so before this it fell through to the auth gate
     and someone who had just paid $5.95 was shown
     {"error":"unauthorized","reason":"missing_token"} as raw JSON. */
  const webApp = await loadWebApp({ path: await pageAt() });
  const s = await serve(webApp);
  try {
    for (const path of ["/subscribed", "/cancelled"]) {
      const res = await fetch(s.base + path);
      assert.equal(res.status, 200, `${path} must serve the app`);
      assert.match(res.headers.get("content-type"), /text\/html/, `${path} must be the page`);
    }
  } finally { await s.close(); }
});

test("an unknown path is still refused rather than handed the app", async () => {
  const webApp = await loadWebApp({ path: await pageAt() });
  const s = await serve(webApp);
  try {
    const res = await fetch(s.base + "/not-a-real-path");
    assert.notEqual(res.status, 200);
  } finally { await s.close(); }
});

/* ------------------------------------------------------------------ privacy */
/* Google refuses to publish an OAuth app whose privacy policy URL does not
   resolve, and it re-checks. A 404 here means sign-in stops working for
   everyone, so the route is worth a test of its own. */

async function privacyAt(body) {
  const dir = await mkdtemp(join(tmpdir(), "kv-pp-"));
  const path = join(dir, "privacy.html");
  await writeFile(path, body);
  return path;
}

async function servePrivacy(privacyPage) {
  const app = createApp({
    store: createMemoryStore(), matchmaker: createMatchmaker(), privacyPage,
    config: { sessionSecret: "x".repeat(40) },
  });
  const s = http.createServer(app);
  await new Promise((r) => s.listen(0, r));
  return { base: `http://127.0.0.1:${s.address().port}`, close: () => new Promise((r) => s.close(r)) };
}

test("the privacy policy is served, without signing in", async () => {
  const page = await loadStaticPage(await privacyAt("<!doctype html><title>Privacy</title><h1>Privacy</h1>"));
  const s = await servePrivacy(page);
  try {
    for (const path of ["/privacy", "/privacy.html"]) {
      const res = await fetch(s.base + path);            // no Authorization header
      assert.equal(res.status, 200, `${path} must not need a session`);
      assert.match(res.headers.get("content-type"), /text\/html/);
      assert.match(await res.text(), /Privacy/);
    }
  } finally { await s.close(); }
});

test("the privacy policy revalidates rather than being re-sent", async () => {
  const page = await loadStaticPage(await privacyAt("<!doctype html><title>Privacy</title>"));
  const s = await servePrivacy(page);
  try {
    const first = await fetch(s.base + "/privacy");
    const etag = first.headers.get("etag");
    assert.ok(etag, "no etag to revalidate against");
    const again = await fetch(s.base + "/privacy", { headers: { "if-none-match": etag } });
    assert.equal(again.status, 304);
  } finally { await s.close(); }
});

test("a server with no policy bundled says so instead of serving the app page", async () => {
  const s = await servePrivacy(null);
  try {
    const res = await fetch(s.base + "/privacy");
    assert.equal(res.status, 404);
    assert.equal((await res.json()).error, "no_privacy_page");
  } finally { await s.close(); }
});

test("the shipped policy is the one that gets served, and says what it must", async () => {
  /* Read from the repository, not a fixture: a policy that loses its contact
     address or starts fetching a font from elsewhere should fail here. */
  const shipped = new URL("../../prototype/privacy.html", import.meta.url).pathname;
  const page = await loadStaticPage(shipped);
  assert.ok(page, "prototype/privacy.html is missing");
  const html = page.html;
  assert.match(html, /mailto:/, "a privacy policy needs a contact route");
  assert.match(html, /Stripe/, "it must name who handles payment");
  assert.doesNotMatch(html, /<script/i, "no scripts on a privacy page");
  assert.doesNotMatch(html, /https?:\/\/(?!stripe\.com)[^"']*\.(?:js|css|woff2?)/i,
    "no third-party assets: the page must not phone anyone to render");
});
