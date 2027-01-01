/**
 * Serve the Keyvoria app itself, from the same origin as the API.
 *
 * WHY THIS EXISTS. The app was being opened as a claude.ai artifact, which
 * runs under a Content Security Policy of
 *
 *   connect-src 'self' blob: https://fonts.googleapis.com https://fonts.gstatic.com
 *
 * so every call to the API was refused by the browser before it left the page:
 *
 *   Refused to connect ... violates the document's Content Security Policy
 *
 * That is not something the app can fix. A page may only call the origin it
 * was served from, so the API has to BE that origin. Served from here, the
 * app's requests are same-origin: no CSP to satisfy, no CORS preflight, no
 * address for anyone to paste, and one URL to share.
 *
 * The file is read once at boot and held in memory. It is about 300KB, it
 * never changes between deploys, and reading it per request would be a
 * pointless syscall on the hot path.
 */

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";

const here = dirname(fileURLToPath(import.meta.url));

/* Written into the page so it talks to the origin it came from. The app
   declares this constant with an empty value; serving rewrites it. */
const BASE_DECLARATION = 'const DEFAULT_API_BASE = "";';

/**
 * A plain HTML page with nothing injected into it, held in memory like the app.
 *
 * The privacy policy is served by the API because Google will not publish an
 * OAuth app without a policy URL, and a second host to own and keep alive is a
 * liability rather than a convenience: this one is already up, already HTTPS,
 * and already deploys with the rest.
 */
export async function loadStaticPage(path, { log = console.log, label = "page" } = {}) {
  let html;
  try {
    html = await readFile(path, "utf8");
  } catch {
    log(`[keyvoria] ${label} not bundled \u2014 its URL will 404`);
    return null;
  }
  return {
    html,
    bytes: Buffer.byteLength(html),
    etag: '"' + createHash("sha256").update(html).digest("hex").slice(0, 32) + '"',
  };
}

export async function loadWebApp({ path = join(here, "../../public/keyvoria.html"), log = console.log } = {}) {
  let html;
  try {
    html = await readFile(path, "utf8");
  } catch {
    /* Not fatal: the API is perfectly useful without the page bundled in, and
       a missing file must not stop a deploy that only ever serves the API. */
    log("[keyvoria] app page not bundled — / serves nothing, the API is unaffected");
    return null;
  }
  if (!html.includes(BASE_DECLARATION)) {
    log("[keyvoria] WARNING: the app page has no DEFAULT_API_BASE to set; it will not know where its API is");
  }
  return {
    html,
    bytes: Buffer.byteLength(html),
    /* Per-origin, because the injected base differs between them. */
    cache: new Map(),
  };
}

/**
 * The song library's note data, served separately from the page.
 *
 * WHY SEPARATELY. The complete pieces are about 200KB of note data. Bundling
 * them into the page would make every visitor download them — including
 * everyone on the free plan, who cannot open the library at all. Served from
 * here, the app fetches the file the first time someone opens a piece, and
 * the browser caches it from then on.
 */
export async function loadLibraryData({ path = join(here, "../../public/library.json"), log = console.log } = {}) {
  let text;
  try {
    text = await readFile(path, "utf8");
  } catch {
    /* Not fatal. Without it the library's complete pieces cannot be played,
       and the app says so; everything else is unaffected. */
    log("[keyvoria] song library data not bundled — the library's full pieces are unavailable");
    return null;
  }
  return {
    text,
    bytes: Buffer.byteLength(text),
    etag: '"' + createHash("sha256").update(text).digest("hex").slice(0, 32) + '"',
  };
}

/**
 * A JavaScript string literal safe to place inside an HTML <script> element.
 *
 * JSON.stringify alone is NOT enough, and believing otherwise is the usual way
 * this goes wrong. It escapes quotes and backslashes but leaves `/` alone, so
 * a value containing `</script>` ends the element as far as the HTML parser is
 * concerned and everything after it becomes a new, executable script:
 *
 *   const BASE = "https://x</script><script>alert(1)";
 *
 * Escaping `<` as \u003c means the HTML parser never sees a tag, while the
 * JavaScript parser still reads the original character. U+2028 and U+2029 are
 * escaped too: they are line terminators in JavaScript but not in JSON.
 */
const jsStringLiteral = (value) =>
  JSON.stringify(String(value))
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");

/**
 * The page with its API base pointing at `origin`.
 *
 * `origin` comes from request headers, which a client controls, so it is
 * escaped rather than interpolated.
 */
export function pageFor(app, origin) {
  const hit = app.cache.get(origin);
  if (hit) return hit;
  const safe = jsStringLiteral(origin);
  const html = app.html.replace(BASE_DECLARATION, `const DEFAULT_API_BASE = ${safe};`);
  const out = { html, etag: '"' + createHash("sha256").update(html).digest("base64url").slice(0, 27) + '"' };
  /* One entry per origin, and an origin is attacker-supplied, so this is
     bounded rather than a memory leak waiting for a header fuzzer. */
  if (app.cache.size < 8) app.cache.set(origin, out);
  return out;
}
