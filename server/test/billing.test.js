import test from "node:test";
import assert from "node:assert/strict";

import {
  PRICE_CENTS, STATUS, newSubscription, requestCancel, resume, advancePeriod,
  paymentFailed, paymentRecovered, graceExpired, isEntitled, describe,
} from "../src/billing/subscription.js";
import { handleWebhook, normalise, sweep, EVENT } from "../src/billing/webhooks.js";
import { createMemoryStore } from "../src/store/memory.js";

const DAY = 864e5;
const T0 = Date.UTC(2026, 0, 1);
const stripeSub = (now = T0) =>
  newSubscription({ userId: "u1", provider: "stripe", providerSubscriptionId: "sub_1", now });

test("price is $5.95", () => {
  assert.equal(PRICE_CENTS, 595);
  assert.equal(stripeSub().price_cents, 595);
});

test("a new subscription is active and entitled", () => {
  const s = stripeSub();
  assert.equal(s.status, STATUS.ACTIVE);
  assert.ok(isEntitled(s, T0));
});

test("cancelling does NOT revoke access — it runs to period end", () => {
  const s = stripeSub();
  const { ok, subscription } = requestCancel(s, T0 + DAY);
  assert.ok(ok);
  assert.equal(subscription.status, STATUS.CANCEL_PENDING);
  assert.equal(subscription.cancel_at_period_end, true);

  // Still entitled the instant after cancelling, and the day before period end.
  assert.ok(isEntitled(subscription, T0 + DAY));
  assert.ok(isEntitled(subscription, subscription.current_period_end - 1));
  // And not after.
  assert.ok(!isEntitled(subscription, subscription.current_period_end));
});

test("cancel then resume before period end restores the subscription", () => {
  const cancelled = requestCancel(stripeSub(), T0 + DAY).subscription;
  const { ok, subscription } = resume(cancelled, T0 + 2 * DAY);
  assert.ok(ok);
  assert.equal(subscription.status, STATUS.ACTIVE);
  assert.equal(subscription.cancel_at_period_end, false);
  assert.equal(subscription.cancelled_at, null);
});

test("resume is refused once the period has ended", () => {
  const cancelled = requestCancel(stripeSub(), T0).subscription;
  const r = resume(cancelled, cancelled.current_period_end + 1);
  assert.equal(r.ok, false);
  assert.equal(r.reason, "period_already_ended");
});

test("Apple and Google cannot be cancelled server-side — the API says so and hands back a URL", () => {
  for (const provider of ["apple_app_store", "google_play"]) {
    const s = newSubscription({ userId: "u1", provider, providerSubscriptionId: "x" });
    const r = requestCancel(s);
    assert.equal(r.ok, false, `${provider} must not report a server-side cancel`);
    assert.equal(r.reason, "provider_managed");
    assert.match(r.manageUrl, /^https:\/\//);
    // Crucially the subscription is UNCHANGED — no local state pretending it cancelled.
    assert.equal(r.subscription.status, STATUS.ACTIVE);
    assert.equal(r.subscription.cancel_at_period_end, false);
  }
});

test("period end expires a cancelled subscription and renews an active one", () => {
  const active = stripeSub();
  const renewed = advancePeriod(active, active.current_period_end);
  assert.equal(renewed.status, STATUS.ACTIVE);
  assert.equal(renewed.current_period_start, active.current_period_end);

  const cancelled = requestCancel(active, T0).subscription;
  const expired = advancePeriod(cancelled, cancelled.current_period_end);
  assert.equal(expired.status, STATUS.EXPIRED);
  assert.ok(!isEntitled(expired, cancelled.current_period_end));
});

test("advancePeriod before the boundary is a no-op, so the sweep is safe to run often", () => {
  const s = stripeSub();
  assert.equal(advancePeriod(s, T0 + DAY), s);
});

test("a failed payment keeps access during grace, and expires when grace runs out", () => {
  const s = stripeSub();
  const failing = paymentFailed(s, T0 + DAY);
  assert.equal(failing.status, STATUS.GRACE_PERIOD);
  assert.ok(isEntitled(failing, T0 + 2 * DAY), "grace must not cut a paying user off mid-retry");

  const recovered = paymentRecovered(failing, T0 + 3 * DAY);
  assert.equal(recovered.status, STATUS.ACTIVE);
  assert.equal(recovered.grace_ends_at, null);

  const dead = graceExpired(failing, failing.grace_ends_at);
  assert.equal(dead.status, STATUS.EXPIRED);
  assert.ok(!isEntitled(dead, failing.grace_ends_at));
});

test("grace start time does not reset on repeated failures", () => {
  const a = paymentFailed(stripeSub(), T0);
  const b = paymentFailed(a, T0 + 3 * DAY);
  assert.equal(b.grace_ends_at, a.grace_ends_at, "a second failure must not extend the grace window");
});

test("describe() gives the Profile screen everything, without it reimplementing the rules", () => {
  const cancelled = requestCancel(stripeSub(), T0).subscription;
  const d = describe(cancelled, T0 + DAY);
  assert.equal(d.plan, "paid");
  assert.equal(d.entitled, true);
  assert.equal(d.accessUntil, cancelled.current_period_end);
  assert.equal(d.renewsAt, null);
  assert.equal(d.canResume, true);

  const apple = newSubscription({ userId: "u", provider: "apple_app_store", providerSubscriptionId: "a" });
  const ad = describe(apple, T0);
  assert.equal(ad.canCancelHere, false);
  assert.equal(ad.purchasedOn, "App Store");
  assert.match(ad.manageUrl, /apple\.com/);

  assert.equal(describe(null).plan, "free");
});

// ------------------------------------------------------------------ webhooks

test("stripe cancel/uncancel is read from the flag, not the event name", () => {
  const a = normalise("stripe", { id: "e1", type: "customer.subscription.updated", cancel_at_period_end: true });
  assert.equal(a.type, EVENT.CANCELLED);
  const b = normalise("stripe", { id: "e2", type: "customer.subscription.updated", cancel_at_period_end: false });
  assert.equal(b.type, EVENT.UNCANCELLED);
});

test("an unmapped provider event is acknowledged, not treated as an error", async () => {
  const store = createMemoryStore();
  await store.putSubscription(stripeSub());
  const r = await handleWebhook(store, "stripe", {
    id: "e_new", type: "customer.subscription.trial_will_end", providerSubscriptionId: "sub_1",
  });
  assert.equal(r.applied, false);
  assert.equal(r.ignored, true);
  assert.equal(r.reason, "unmapped_event");
});

test("a replayed webhook is applied exactly once", async () => {
  const store = createMemoryStore();
  await store.putSubscription(stripeSub());

  const event = { id: "evt_renew_1", type: "invoice.payment_succeeded", providerSubscriptionId: "sub_1" };
  const first = await handleWebhook(store, "stripe", event, T0 + 31 * DAY);
  assert.equal(first.applied, true);
  const endAfterFirst = first.subscription.current_period_end;

  const second = await handleWebhook(store, "stripe", event, T0 + 31 * DAY);
  assert.equal(second.duplicate, true);
  assert.equal(second.applied, false);

  const stored = await store.getSubscription("u1");
  assert.equal(stored.current_period_end, endAfterFirst,
    "a replayed renewal must not extend the period a second time");
});

test("a webhook for an unknown subscription is recorded, so it stops being retried", async () => {
  const store = createMemoryStore();
  const r = await handleWebhook(store, "stripe", {
    id: "evt_orphan", type: "invoice.payment_succeeded", providerSubscriptionId: "sub_missing",
  });
  assert.equal(r.ignored, true);
  assert.equal(r.reason, "unknown_subscription");
  assert.ok(await store.hasProcessedEvent("evt_orphan"));
});

test("a store cancellation arrives by webhook and is honoured", async () => {
  const store = createMemoryStore();
  await store.putSubscription(
    newSubscription({ userId: "u2", provider: "google_play", providerSubscriptionId: "g1", now: T0 })
  );
  const r = await handleWebhook(store, "google_play", {
    id: "g_evt_1", type: "SUBSCRIPTION_CANCELED", providerSubscriptionId: "g1",
  }, T0 + DAY);
  assert.equal(r.applied, true);
  assert.equal(r.subscription.status, STATUS.CANCEL_PENDING);
  assert.ok(isEntitled(r.subscription, T0 + DAY), "a store cancel still runs to period end");
});

test("the sweep catches a missed period end", async () => {
  const store = createMemoryStore();
  const cancelled = requestCancel(stripeSub(), T0).subscription;
  await store.putSubscription(cancelled);

  // No webhook ever arrives.
  const changed = await sweep(store, cancelled.current_period_end + DAY);
  assert.equal(changed.length, 1);
  assert.equal(changed[0].status, STATUS.EXPIRED);

  const again = await sweep(store, cancelled.current_period_end + 2 * DAY);
  assert.equal(again.length, 0, "the sweep must be idempotent");
});

test("full lifecycle: subscribe, cancel, keep access, expire, resubscribe", async () => {
  const store = createMemoryStore();
  let s = stripeSub();
  await store.putSubscription(s);
  assert.ok(isEntitled(s, T0));

  s = requestCancel(s, T0 + 5 * DAY).subscription;
  await store.putSubscription(s);
  assert.ok(isEntitled(s, T0 + 29 * DAY), "still paid up on day 29");

  await sweep(store, s.current_period_end + 1);
  s = await store.getSubscription("u1");
  assert.equal(s.status, STATUS.EXPIRED);
  assert.ok(!isEntitled(s, s.current_period_end + 1));

  const fresh = newSubscription({ userId: "u1", provider: "stripe", providerSubscriptionId: "sub_2", now: s.current_period_end + DAY });
  await store.putSubscription(fresh);
  assert.ok(isEntitled(await store.getSubscription("u1"), fresh.current_period_start));
});

// ------------------------------------------------------------------- PayPal

test("PayPal is a first-class provider, cancellable here like Stripe", () => {
  const s = newSubscription({ userId: "pp", provider: "paypal", providerSubscriptionId: "I-ABC" });
  assert.equal(s.price_cents, 595);
  assert.equal(s.purchase_platform, "web", "PayPal is a web checkout, not an app-store purchase");

  const r = requestCancel(s, T0 + DAY);
  assert.ok(r.ok, "we own the PayPal agreement, so we can cancel it");
  assert.equal(r.subscription.status, STATUS.CANCEL_PENDING);
  assert.ok(isEntitled(r.subscription, T0 + DAY), "and access still runs to period end");

  const d = describe(s, T0);
  assert.equal(d.purchasedOn, "PayPal");
  assert.equal(d.canCancelHere, true);
  assert.equal(d.manageUrl, null);
});

test("the app stores remain the only providers we cannot cancel", () => {
  const cancellable = ["stripe", "paypal"];
  const storeOwned = ["apple_app_store", "google_play"];
  for (const p of cancellable) {
    assert.equal(requestCancel(newSubscription({ userId: "u", provider: p, providerSubscriptionId: "x" })).ok, true, p);
  }
  for (const p of storeOwned) {
    assert.equal(requestCancel(newSubscription({ userId: "u", provider: p, providerSubscriptionId: "x" })).ok, false, p);
  }
});

test("PayPal webhook names map onto the same internal events", async () => {
  const store = createMemoryStore();
  await store.putSubscription(
    newSubscription({ userId: "pp", provider: "paypal", providerSubscriptionId: "I-ABC", now: T0 })
  );
  assert.equal(normalise("paypal", { id: "p1", type: "PAYMENT.SALE.COMPLETED" }).type, EVENT.RENEWED);
  assert.equal(normalise("paypal", { id: "p2", type: "BILLING.SUBSCRIPTION.CANCELLED" }).type, EVENT.CANCELLED);
  assert.equal(normalise("paypal", { id: "p3", type: "BILLING.SUBSCRIPTION.SUSPENDED" }).type, EVENT.PAYMENT_FAILED);

  const r = await handleWebhook(store, "paypal", {
    id: "pp_evt_1", type: "BILLING.SUBSCRIPTION.CANCELLED", providerSubscriptionId: "I-ABC",
  }, T0 + DAY);
  assert.equal(r.applied, true);
  assert.equal(r.subscription.status, STATUS.CANCEL_PENDING);
  assert.ok(isEntitled(r.subscription, T0 + DAY), "a PayPal cancel still runs to period end");
});

/* ---- Stripe's API versions move these fields ------------------------- */

test("a modern subscription carries its period end on the item, not the top level", async () => {
  /* Up to API 2025-03-31 a Subscription had current_period_end itself; from
     that version it is on each item and the old field is gone. A webhook
     endpoint created today defaults to a much later version, so reading only
     the old place stores a subscription with no renewal date — which the
     sweep then reads as already due. */
  const store = createMemoryStore();
  const ends = Math.floor(Date.now() / 1000) + 30 * 86400;

  await store.putSubscription(newSubscription({
    userId: "u1", provider: "stripe", providerSubscriptionId: "sub_modern", now: Date.now(),
  }));

  await handleWebhook(store, "stripe", {
    id: "evt_modern", type: "customer.subscription.updated",
    data: { object: {
      object: "subscription", id: "sub_modern", cancel_at_period_end: false,
      /* no top-level current_period_end, exactly as Stripe sends it now */
      items: { data: [{ id: "si_1", current_period_end: ends }] },
    } },
  }, Date.now());

  const sub = await store.getSubscription("u1");
  assert.ok(sub.current_period_end > Date.now(), "the renewal date must survive");
});

test("the older subscription shape still works", async () => {
  const store = createMemoryStore();
  const ends = Math.floor(Date.now() / 1000) + 30 * 86400;
  await store.putSubscription(newSubscription({
    userId: "u2", provider: "stripe", providerSubscriptionId: "sub_old", now: Date.now(),
  }));
  await handleWebhook(store, "stripe", {
    id: "evt_old", type: "customer.subscription.updated",
    data: { object: { object: "subscription", id: "sub_old",
                      cancel_at_period_end: false, current_period_end: ends } },
  }, Date.now());
  assert.ok((await store.getSubscription("u2")).current_period_end > Date.now());
});

test("a new subscriber gets Stripe's real renewal date, not a guessed one", async () => {
  const store = createMemoryStore();
  const ends = Math.floor(Date.now() / 1000) + 11 * 86400;
  /* A checkout session carries no period end, so the server fetches the
     subscription. Current API versions put the date on the item, and reading
     only the old top-level field silently fell back to "30 days from now" —
     a renewal date Stripe never agreed to. */
  const stripe = {
    async getSubscription(id) {
      assert.equal(id, "sub_new");
      return { id, object: "subscription", items: { data: [{ current_period_end: ends }] } };
    },
  };
  const r = await handleWebhook(store, "stripe", {
    id: "evt_new", type: "checkout.session.completed",
    data: { object: { object: "checkout_session", id: "cs_1", mode: "subscription",
                      client_reference_id: "newbie", subscription: "sub_new" } },
  }, Date.now(), { stripe });
  assert.equal(r.applied, true);
  const sub = await store.getSubscription("newbie");
  assert.equal(sub.current_period_end, ends * 1000, "the date must be Stripe's, to the second");
});

test("a subscription fetch in the older shape is still read", async () => {
  const store = createMemoryStore();
  const ends = Math.floor(Date.now() / 1000) + 17 * 86400;
  const stripe = {
    async getSubscription(id) {
      return { id, object: "subscription", current_period_end: ends };
    },
  };
  await handleWebhook(store, "stripe", {
    id: "evt_old_shape", type: "checkout.session.completed",
    data: { object: { object: "checkout_session", id: "cs_2", mode: "subscription",
                      client_reference_id: "oldie", subscription: "sub_old2" } },
  }, Date.now(), { stripe });
  assert.equal((await store.getSubscription("oldie")).current_period_end, ends * 1000);
});

test("an invoice names its subscription in either the old or the new place", async () => {
  const store = createMemoryStore();
  const mk = async (userId, subId, object) => {
    await store.putSubscription(newSubscription({
      userId, provider: "stripe", providerSubscriptionId: subId, now: Date.now(),
    }));
    await handleWebhook(store, "stripe", {
      id: "evt_" + subId, type: "invoice.payment_succeeded", data: { object },
    }, Date.now());
    return store.getSubscription(userId);
  };
  const ends = Math.floor(Date.now() / 1000) + 30 * 86400;

  // old shape: invoice.subscription
  const a = await mk("ia", "sub_inv_old", {
    object: "invoice", subscription: "sub_inv_old",
    lines: { data: [{ period: { end: ends } }] },
  });
  assert.equal(a.status, "active");

  // 2025-03-31 and later: invoice.parent.subscription_details.subscription
  const b = await mk("ib", "sub_inv_new", {
    object: "invoice",
    parent: { subscription_details: { subscription: "sub_inv_new" } },
    lines: { data: [{ period: { end: ends } }] },
  });
  assert.equal(b.status, "active", "a renewal on the modern invoice shape must be applied");
});
