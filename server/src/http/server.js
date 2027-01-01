/**
 * Boot the Keyvoria server.
 *
 * Configuration is environment-only. Two decisions are made here and announced
 * loudly, because getting either wrong is silent and expensive:
 *
 *  - WHICH STORE. With DATABASE_URL set it is Postgres; without, it is the
 *    in-memory store, which forgets every subscription on restart. That is
 *    correct for local development and catastrophic in production, so a
 *    production boot without a database warns on every start.
 *  - WHETHER BILLING IS LIVE. Without STRIPE_SECRET_KEY the checkout endpoint
 *    returns 503 rather than pretending to sell anything.
 */

import http from "node:http";
import { createApp, sweep } from "./app.js";
import { createMemoryStore } from "../store/memory.js";
import { createPostgresStore } from "../store/postgres.js";
import { runMigrations } from "../store/migrate.js";
import { createMatchmaker } from "../competition/matchmaking.js";
import { createStripe } from "../billing/stripe.js";
import { createOidc, PROVIDER_IDS, overrideProviderEndpoints, checkClientId } from "../auth/oidc.js";
import { createAuthFlow } from "../auth/pending.js";
import { loadWebApp, loadLibraryData, loadStaticPage } from "./webapp.js";

const PORT = Number(process.env.PORT || 8787);
const DEV_AUTH = process.env.KEYVORIA_DEV_AUTH === "1";
const ALLOW_UNSIGNED = process.env.KEYVORIA_ALLOW_UNSIGNED_WEBHOOKS === "1";
const SWEEP_INTERVAL_MS = 15 * 60_000;
const IS_PROD = process.env.NODE_ENV === "production";

const banner = [];

// ---------------------------------------------------------------------- store
let store;
if (process.env.DATABASE_URL) {
  /* Create the tables before serving anything.
     ON by default. It used to require KEYVORIA_AUTO_MIGRATE=1, which the
     Render blueprint sets — but a service created by hand through the
     dashboard does not have it, so attaching a database gave a server
     pointed at an empty one, failing every request. The safe default is the
     one where adding a database works; schema.sql is idempotent, so this
     costs one query per boot. Set KEYVORIA_AUTO_MIGRATE=0 to run migrations
     yourself. */
  if (process.env.KEYVORIA_AUTO_MIGRATE !== "0") {
    try {
      await runMigrations({ connectionString: process.env.DATABASE_URL });
    } catch (err) {
      console.error("[keyvoria] could not apply the schema:", err.message);
      console.error("[keyvoria] refusing to start — serving without tables would fail every request.");
      process.exit(1);
    }
  }
  store = await createPostgresStore({ connectionString: process.env.DATABASE_URL });
  banner.push("store: postgres");
} else {
  store = createMemoryStore();
  banner.push("store: IN-MEMORY (nothing survives a restart)");
}

// --------------------------------------------------------------------- stripe
let stripe = null;
if (process.env.STRIPE_SECRET_KEY) {
  /* STRIPE_MANAGED_PAYMENTS: unset leaves the decision to the Stripe account.
     "false" opts out, for an account where Managed Payments is on by default
     but a product has no tax code — Stripe then refuses checkout outright.
     Opting out means the seller owes the sales tax rather than Stripe, so it
     is a setting someone turns on knowingly, never a silent fallback. */
  const managedRaw = (process.env.STRIPE_MANAGED_PAYMENTS ?? "").trim().toLowerCase();
  const managedPayments = managedRaw === ""
    ? undefined
    : !["false", "0", "no", "off"].includes(managedRaw);

  stripe = createStripe({
    secretKey: process.env.STRIPE_SECRET_KEY,
    priceId: process.env.STRIPE_PRICE_ID,
    apiBase: process.env.STRIPE_API_BASE || undefined,   // tests only
    managedPayments,
  });
  if (managedPayments === false) {
    banner.push("stripe: Managed Payments OFF — you are liable for sales tax");
  }
  if (process.env.STRIPE_API_BASE) banner.push(`stripe api: ${process.env.STRIPE_API_BASE} (OVERRIDDEN)`);
  const live = process.env.STRIPE_SECRET_KEY.startsWith("sk_live");
  banner.push(`stripe: ${live ? "LIVE KEYS — real charges" : "test mode"}`);
} else {
  banner.push("stripe: not configured (checkout returns 503)");
}

// -------------------------------------------------------------------- sign-in
// A provider is offered only when BOTH halves of its client are present. Half a
// client is worse than none: the button appears, the consent screen loads, and
// the failure lands at the exchange, where the user can do nothing about it.
/*
  Trimmed, and loudly.

  These values are pasted into a hosting dashboard by hand, and a trailing
  space or newline rides along more often than anyone expects. It is invisible
  in the dashboard, invisible in the value's length as shown, and it is sent to
  the provider verbatim — where it comes back as `invalid_client`, which reads
  as "your credentials are wrong" rather than "your credentials have a space on
  the end". Trimming costs nothing; saying that we trimmed costs nothing and
  tells whoever pasted it what happened.
*/
const envCredential = (name) => {
  const raw = process.env[name];
  if (raw === undefined || raw === null) return null;
  let clean = String(raw).trim();

  /*
    Quotes around the value.

    These are copied out of a JSON file, where the value is written
    "client_secret": "GOCSPX-..." — and a selection that takes the quotes with
    it looks perfectly right in a dashboard field. The provider receives a
    value that starts with a quote character and rejects the pair as
    invalid_client, which says nothing about quotes.

    No OAuth client id or secret from Google or Yahoo contains a quote, so a
    matched pair around the whole value can only be a copying artefact.
  */
  const quoted = /^(["'])(.*)\1$/s.exec(clean);
  if (quoted) {
    clean = quoted[2].trim();
    console.warn(`[keyvoria] ${name} was wrapped in ${quoted[1] === '"' ? "double" : "single"} ` +
      `quotes, which were removed. Copied from a JSON file, the quotes are part of the file, ` +
      `not part of the value.`);
  } else if (clean !== String(raw)) {
    console.warn(`[keyvoria] ${name} had whitespace around it, which was removed. ` +
      `Untrimmed, the provider would have rejected it as invalid_client.`);
  }

  /* A whole JSON fragment pasted in, rather than the value out of it. */
  if (/^\{|client_secret|client_id"\s*:/.test(clean)) {
    console.error(`[keyvoria] ${name} looks like a piece of the JSON file rather than the value ` +
      `inside it. Paste only what is between the quotes after "${name.toLowerCase()}".`);
  }
  return clean || null;
};

const oauthClients = {
  google: {
    clientId: envCredential("GOOGLE_CLIENT_ID"),
    clientSecret: envCredential("GOOGLE_CLIENT_SECRET"),
  },
  yahoo: {
    clientId: envCredential("YAHOO_CLIENT_ID"),
    clientSecret: envCredential("YAHOO_CLIENT_SECRET"),
  },
};

/* The two halves must come from the SAME OAuth client. A Google client id
   carries its project number before the dash, so an id and a secret created
   under different clients is at least partly detectable — and it is a real
   mistake, made by anyone who created a second client after a first attempt
   went wrong. There is nothing in the secret to compare it against, so this
   can only say what to check. */
if (oauthClients.google.clientId && oauthClients.google.clientSecret) {
  const secret = oauthClients.google.clientSecret;
  if (!/^GOCSPX-/.test(secret)) {
    console.error("[keyvoria] GOOGLE_CLIENT_SECRET does not start with GOCSPX- — " +
      "that is not a Google client secret. Sign-in will fail with invalid_client.");
  } else if (secret.length < 30) {
    console.error(`[keyvoria] GOOGLE_CLIENT_SECRET is only ${secret.length} characters; ` +
      "a real one is about 35. Sign-in will fail with invalid_client.");
  }
}
/* Test-only: redirect a provider at a stand-in. Loudly announced, because a
   server running with this set is not talking to Google. */
for (const id of PROVIDER_IDS) {
  const base = process.env[`KEYVORIA_OIDC_${id.toUpperCase()}_BASE`];
  if (!base) continue;
  overrideProviderEndpoints(id, base);
  banner.push(`${id} oidc endpoints: ${base} (OVERRIDDEN — NOT ${id})`);
}

const oidc = createOidc({ clients: oauthClients });
const authFlow = createAuthFlow();
const signInProviders = oidc.available();
banner.push(
  signInProviders.length
    ? `sign-in: ${signInProviders.join(", ")}`
    : "sign-in: not configured (nobody can create an account)"
);
for (const id of PROVIDER_IDS) {
  const c = oauthClients[id];
  if ((c.clientId || c.clientSecret) && !(c.clientId && c.clientSecret)) {
    console.warn(`[keyvoria] ${id} sign-in is half-configured: ` +
      `${c.clientId ? "client id set, SECRET MISSING" : "secret set, CLIENT ID MISSING"}. It stays off.`);
  }
  /* A credential that is plainly not a credential, caught here rather than by
     the player at an "invalid_client" page after leaving the app. */
  if (c.clientId) {
    const v = checkClientId(id, c.clientId);
    if (!v.ok && v.reason !== "missing") {
      console.error(`[keyvoria] ${id.toUpperCase()}_CLIENT_ID DOES NOT LOOK REAL: it ${v.message}.`);
      console.error(`[keyvoria]   Sign-in will fail at ${id} with "invalid_client". ` +
        `Copy the whole value from the provider's console, not an abbreviation of it.`);
    }
  }
}

// ------------------------------------------------------------------- the app
// Served from this origin so the page can actually call this API; see webapp.js.
const webApp = await loadWebApp();
const libraryData = await loadLibraryData();
const privacyPage = await loadStaticPage(
  new URL("../../public/privacy.html", import.meta.url).pathname, { label: "privacy policy" });
if (privacyPage) banner.push("privacy policy: /privacy");
if (libraryData) banner.push(`song library: /library.json (${Math.round(libraryData.bytes / 1024)}KB)`);
banner.push(webApp ? `app page: served at / (${Math.round(webApp.bytes / 1024)}KB)`
                   : "app page: not bundled (API only)");

const app = createApp({
  store,
  stripe,
  webApp,
  libraryData,
  privacyPage,
  oidc,
  authFlow,
  matchmaker: createMatchmaker(),
  config: {
    oauthClients,
    devAuth: DEV_AUTH,
    sessionSecret: process.env.KEYVORIA_SESSION_SECRET || null,
    allowUnsignedWebhooks: ALLOW_UNSIGNED,
    allowedOrigin: process.env.KEYVORIA_ALLOWED_ORIGIN || "*",
    successUrl: process.env.KEYVORIA_SUCCESS_URL || null,
    cancelUrl: process.env.KEYVORIA_CANCEL_URL || null,
    webhookSecrets: {
      stripe: process.env.STRIPE_WEBHOOK_SECRET || null,
      paypal: process.env.PAYPAL_WEBHOOK_SECRET || null,
      apple_app_store: process.env.APPLE_WEBHOOK_SECRET || null,
      google_play: process.env.GOOGLE_WEBHOOK_SECRET || null,
    },
  },
});

const server = http.createServer(app);

server.listen(PORT, () => {
  console.log(`[keyvoria] listening on :${PORT}`);
  banner.forEach((line) => console.log("[keyvoria] " + line));

  if (DEV_AUTH) console.warn("[keyvoria] DEV AUTH IS ON — 'Bearer dev:<userId>' is accepted as any user. Never in production.");
  if (ALLOW_UNSIGNED) console.warn("[keyvoria] UNSIGNED WEBHOOKS ARE ACCEPTED — anyone who finds the URL can grant a subscription. Never in production.");
  if (!process.env.KEYVORIA_SESSION_SECRET && !DEV_AUTH) {
    console.warn("[keyvoria] no KEYVORIA_SESSION_SECRET set: every authenticated request will 401.");
  }
  if (signInProviders.length && !process.env.KEYVORIA_SESSION_SECRET) {
    console.error("[keyvoria] SIGN-IN IS CONFIGURED BUT THERE IS NO SESSION SECRET: every sign-in will fail at the last step.");
  }
  if (!signInProviders.length) {
    console.warn("[keyvoria] no Google or Yahoo client configured: the app will show sign-in as unavailable. " +
      "See DEPLOY.md \u00a7 Sign-in.");
  }
  if (IS_PROD) {
    if (!process.env.DATABASE_URL) console.error("[keyvoria] PRODUCTION WITHOUT A DATABASE: paid subscriptions will be lost on the next restart.");
    if (stripe && !process.env.STRIPE_WEBHOOK_SECRET) console.error("[keyvoria] STRIPE CONFIGURED BUT NO WEBHOOK SECRET: payments will never be recorded.");
    if (DEV_AUTH || ALLOW_UNSIGNED) console.error("[keyvoria] DEV SWITCHES ARE ON IN PRODUCTION. Turn them off.");
  }
});

// Webhooks get dropped. The sweep is what stops a missed period-end from
// handing someone Premium indefinitely.
const timer = setInterval(() => {
  sweep(store, Date.now())
    .then((changed) => { if (changed.length) console.log(`[keyvoria] sweep updated ${changed.length} subscription(s)`); })
    .catch((err) => console.error("[keyvoria] sweep failed", err));
}, SWEEP_INTERVAL_MS);
timer.unref();

/* Hosts send SIGTERM and then kill. Finish in-flight requests first: one of
   them could be a webhook that has charged a card but not yet recorded it. */
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    console.log(`[keyvoria] ${sig} — draining`);
    server.close(async () => {
      try { if (store.close) await store.close(); } catch {}
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 10_000).unref();
  });
}
