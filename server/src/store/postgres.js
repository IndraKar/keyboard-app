/**
 * Postgres store — the production implementation of the storage interface.
 *
 * WHY THIS HAD TO EXIST BEFORE DEPLOYING. The in-memory store keeps every
 * subscription in a JavaScript Map. That is fine for tests and fatal in
 * production: a restart — a deploy, a crash, a host moving the container —
 * silently forgets who has paid. Everyone drops to the free tier, and the
 * provider never resends the webhooks that would rebuild it. Money would have
 * been taken for access that quietly disappeared.
 *
 * The `pg` driver is imported lazily so that `npm test` still runs with no
 * install step and no database. Nothing above this file knows Postgres exists.
 */

/** JS keeps epoch millis; Postgres keeps timestamptz. Convert at the boundary. */
const toDate = (ms) => (ms === null || ms === undefined ? null : new Date(ms));
const toMs = (d) => (d === null || d === undefined ? null : new Date(d).getTime());

function rowToSub(r) {
  if (!r) return null;
  return {
    user_id: r.user_id,
    provider: r.provider,
    provider_subscription_id: r.provider_subscription_id,
    purchase_platform: r.purchase_platform,
    status: r.status,
    price_cents: r.price_cents,
    currency: r.currency,
    current_period_start: toMs(r.current_period_start),
    current_period_end: toMs(r.current_period_end),
    cancel_at_period_end: r.cancel_at_period_end,
    cancelled_at: toMs(r.cancelled_at),
    grace_ends_at: toMs(r.grace_ends_at),
    created_at: toMs(r.created_at),
    updated_at: toMs(r.updated_at),
  };
}

function rowToUser(r) {
  if (!r) return null;
  return {
    id: r.id,
    provider: r.provider,
    provider_user_id: r.provider_user_id,
    email: r.email,
    email_verified: r.email_verified,
    name: r.name,
    display_name: r.display_name,
    avatar: r.avatar,
    created_at: toMs(r.created_at),
    last_seen_at: toMs(r.last_seen_at),
  };
}

/**
 * @param {object} opts
 * @param {string} opts.connectionString  DATABASE_URL
 * @param {object} [opts.pool]            inject a pool (or a fake) for testing
 */
export async function createPostgresStore({ connectionString, pool } = {}) {
  let db = pool;
  if (!db) {
    const pg = await import("pg");           // lazy: tests never load it
    const Pool = pg.default?.Pool ?? pg.Pool;
    db = new Pool({
      connectionString,
      // Managed Postgres (Render, Fly, Neon, Supabase) terminates TLS with a
      // certificate chain the container does not carry. Verifying it would fail
      // every connection; the connection is still encrypted.
      ssl: /localhost|127\.0\.0\.1/.test(connectionString || "") ? false : { rejectUnauthorized: false },
      max: 10,
      idleTimeoutMillis: 30_000,
    });
  }
  const q = (text, params) => db.query(text, params);

  return {
    /* Which store this is, so /health can say whether data survives a restart. */
    kind: "postgres",
    /**
     * Upsert by user. A resubscribe after expiry updates the same row rather
     * than leaving a second one behind for getSubscription to pick between.
     */
    async putSubscription(sub) {
      await q(
        `INSERT INTO subscriptions
           (user_id, provider, provider_subscription_id, purchase_platform, status,
            price_cents, currency, current_period_start, current_period_end,
            cancel_at_period_end, cancelled_at, grace_ends_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12, now())
         ON CONFLICT (user_id) DO UPDATE SET
           provider = EXCLUDED.provider,
           provider_subscription_id = EXCLUDED.provider_subscription_id,
           purchase_platform = EXCLUDED.purchase_platform,
           status = EXCLUDED.status,
           price_cents = EXCLUDED.price_cents,
           currency = EXCLUDED.currency,
           current_period_start = EXCLUDED.current_period_start,
           current_period_end = EXCLUDED.current_period_end,
           cancel_at_period_end = EXCLUDED.cancel_at_period_end,
           cancelled_at = EXCLUDED.cancelled_at,
           grace_ends_at = EXCLUDED.grace_ends_at,
           updated_at = now()`,
        [sub.user_id, sub.provider, sub.provider_subscription_id, sub.purchase_platform,
         sub.status, sub.price_cents, sub.currency,
         toDate(sub.current_period_start), toDate(sub.current_period_end),
         sub.cancel_at_period_end, toDate(sub.cancelled_at), toDate(sub.grace_ends_at)]
      );
      return sub;
    },

    async getSubscription(userId) {
      const r = await q(`SELECT * FROM subscriptions WHERE user_id = $1`, [userId]);
      return rowToSub(r.rows[0]);
    },

    async getSubscriptionByProviderId(provider, providerSubscriptionId) {
      const r = await q(
        `SELECT * FROM subscriptions WHERE provider = $1 AND provider_subscription_id = $2`,
        [provider, providerSubscriptionId]
      );
      return rowToSub(r.rows[0]);
    },

    /* Why someone left. Append-only, and deliberately not joined to
       subscriptions: the subscription row is swept and expires, while the
       reason it ended stays worth reading months later. */
    async saveCancellationFeedback(row) {
      const r = await q(
        `INSERT INTO cancellation_feedback
           (user_id, given_name, given_email, reason, cancelled_at)
         VALUES ($1, $2, $3, $4, to_timestamp($5 / 1000.0)) RETURNING id`,
        [row.user_id, row.given_name ?? null, row.given_email ?? null,
         row.reason ?? null, row.cancelled_at],
      );
      return { ...row, id: r.rows[0].id };
    },

    async listCancellationFeedback({ limit = 100 } = {}) {
      const r = await q(
        `SELECT user_id, given_name, given_email, reason,
                (extract(epoch FROM cancelled_at) * 1000)::bigint AS cancelled_at
           FROM cancellation_feedback ORDER BY cancelled_at DESC LIMIT $1`,
        [limit],
      );
      return r.rows.map((x) => ({ ...x, cancelled_at: Number(x.cancelled_at) }));
    },

    /**
     * Idempotency. The INSERT is the guard, not a prior SELECT: two concurrent
     * deliveries of the same event would both pass a check-then-act, and the
     * second would hand out a free month. The primary key cannot be raced.
     */
    async hasProcessedEvent(eventId) {
      const r = await q(`SELECT 1 FROM processed_webhook_events WHERE event_id = $1`, [eventId]);
      return r.rowCount > 0;
    },

    async markEventProcessed(eventId, provider = "unknown") {
      const r = await q(
        `INSERT INTO processed_webhook_events (event_id, provider)
         VALUES ($1, $2) ON CONFLICT (event_id) DO NOTHING`,
        [eventId, provider]
      );
      return r.rowCount > 0;   // false means someone else got there first
    },

    /** Exactly the predicate the sweep index was built for. */
    async listSubscriptionsNeedingSweep(now) {
      const t = toDate(now);
      const r = await q(
        `SELECT * FROM subscriptions
          WHERE status <> 'expired'
            AND (current_period_end <= $1 OR (grace_ends_at IS NOT NULL AND grace_ends_at <= $1))
          LIMIT 500`,
        [t]
      );
      return r.rows.map(rowToSub);
    },

    async getProgress(userId) {
      const r = await q(`SELECT payload FROM user_progress WHERE user_id = $1`, [userId]);
      return r.rows[0] ? r.rows[0].payload : null;
    },

    /**
     * The merge happens in the service, but the write still has to be safe
     * against two of the player's own devices saving at once. `lifetime_xp`
     * only ever increases, so the row is updated only when the incoming copy
     * is at least as advanced — a slow request carrying stale progress cannot
     * roll a newer one back.
     */
    async putProgress(userId, payload, lifetimeXp) {
      const r = await q(
        `INSERT INTO user_progress (user_id, payload, lifetime_xp, updated_at)
         VALUES ($1, $2, $3, now())
         ON CONFLICT (user_id) DO UPDATE
           SET payload = EXCLUDED.payload,
               lifetime_xp = EXCLUDED.lifetime_xp,
               updated_at = now()
         WHERE user_progress.lifetime_xp <= EXCLUDED.lifetime_xp
         RETURNING payload`,
        [userId, JSON.stringify(payload), Math.max(0, Math.floor(lifetimeXp || 0))]
      );
      /* No row back means a concurrent write was further ahead; return what is
         actually stored rather than pretending ours won. */
      if (r.rows[0]) return r.rows[0].payload;
      const cur = await q(`SELECT payload FROM user_progress WHERE user_id = $1`, [userId]);
      return cur.rows[0] ? cur.rows[0].payload : payload;
    },

    async deleteProgress(userId) {
      const r = await q(`DELETE FROM user_progress WHERE user_id = $1`, [userId]);
      return r.rowCount > 0;
    },

    /**
     * Find or create the account behind a provider identity.
     *
     * One statement, so two devices signing in at the same instant cannot both
     * insert. `xmax = 0` is the standard way to ask Postgres whether the row
     * came from the INSERT or the UPDATE, which is how a first sign-in is told
     * apart from a returning one without a second round trip.
     */
    async upsertUserByIdentity({ id, provider, providerUserId, email, emailVerified, name, now }) {
      const r = await q(
        `INSERT INTO users (id, provider, provider_user_id, email, email_verified, name,
                            created_at, last_seen_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $7)
         ON CONFLICT (provider, provider_user_id) DO UPDATE
           SET email = COALESCE(EXCLUDED.email, users.email),
               email_verified = EXCLUDED.email_verified,
               name = COALESCE(EXCLUDED.name, users.name),
               last_seen_at = EXCLUDED.last_seen_at
         RETURNING *, (xmax = 0) AS inserted`,
        [id, provider, providerUserId, email ?? null, !!emailVerified, name ?? null, toDate(now)]
      );
      const row = r.rows[0];
      return { user: rowToUser(row), created: row.inserted === true };
    },

    async getUser(userId) {
      const r = await q(`SELECT * FROM users WHERE id = $1`, [userId]);
      return rowToUser(r.rows[0]);
    },

    /**
     * Only the two fields the player owns. COALESCE on the parameter rather
     * than the column, so passing undefined leaves a field alone while
     * passing null genuinely clears it (removing an avatar).
     */
    async updateProfile(userId, { displayName, avatar }) {
      const r = await q(
        `UPDATE users
            SET display_name = CASE WHEN $2::boolean THEN $3 ELSE display_name END,
                avatar       = CASE WHEN $4::boolean THEN $5 ELSE avatar END
          WHERE id = $1
          RETURNING *`,
        [userId, displayName !== undefined, displayName ?? null,
                 avatar !== undefined, avatar ?? null]
      );
      return rowToUser(r.rows[0]);
    },

    /**
     * Remove the account and everything hanging off it. One transaction: a
     * half-deleted account is a user who cannot sign in but whose progress and
     * subscription row are still there.
     */
    async deleteUser(userId) {
      const c = await db.connect();
      try {
        await c.query("BEGIN");
        await c.query(`DELETE FROM user_progress WHERE user_id = $1`, [userId]);
        await c.query(`DELETE FROM subscriptions WHERE user_id = $1`, [userId]);
        /* Feedback is anonymised, not deleted. Someone who leaves and says why
           has told us something worth keeping; they have not agreed to have
           their name kept with it. The reason and the date survive, everything
           that points at a person does not. */
        await c.query(
          `UPDATE cancellation_feedback
              SET user_id = NULL, given_name = NULL, given_email = NULL
            WHERE user_id = $1`, [userId]);
        const r = await c.query(`DELETE FROM users WHERE id = $1`, [userId]);
        await c.query("COMMIT");
        return r.rowCount > 0;
      } catch (err) {
        try { await c.query("ROLLBACK"); } catch { /* already gone */ }
        throw err;
      } finally {
        c.release();
      }
    },

    async close() { if (db.end) await db.end(); },
  };
}
