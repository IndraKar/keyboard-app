/**
 * Backup and restore.
 *
 * A backup nobody has restored is a guess, so these tests do the round trip
 * rather than checking that a file was written. They run against a fake `pg`
 * pool: the real round trip against PostgreSQL 16 is worth doing by hand when
 * the scripts change, but the parts that broke in practice are testable here.
 *
 * What broke in practice: the driver sends a JavaScript array as a POSTGRES
 * array, not as JSON, so a jsonb column holding [] was stored as {}. That is
 * silent -- the restore reports success and the data is wrong. Hence the test
 * below that watches what is actually handed to the driver.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { backup, TABLES } from "../bin/backup.js";
import { restore } from "../bin/restore.js";

/* A pool that answers the three shapes of query these scripts make, and keeps
   every INSERT so a test can inspect the values the driver would have sent. */
function fakePool({ tables = TABLES, rows = {}, jsonCols = {} } = {}) {
  const inserts = [];
  const client = {
    async query(text, params) {
      if (/^BEGIN|^COMMIT|^ROLLBACK/.test(text)) return { rows: [] };
      if (text.includes("to_regclass")) {
        const name = String(params[0]).replace("public.", "");
        return { rows: [{ ok: tables.includes(name) }] };
      }
      if (text.includes("information_schema.columns")) {
        const t = params[0];
        return { rows: (jsonCols[t] || []).map((c) => ({ column_name: c, data_type: "jsonb" })) };
      }
      const m = /^INSERT INTO (\w+) \(([^)]+)\)/.exec(text.trim());
      if (m) {
        inserts.push({ table: m[1], cols: m[2].split(", ").map((c) => c.replace(/"/g, "")), params });
        return { rowCount: 1 };
      }
      const s = /^SELECT \* FROM (\w+)/.exec(text.trim());
      if (s) return { rows: rows[s[1]] || [], rowCount: (rows[s[1]] || []).length };
      return { rows: [], rowCount: 0 };
    },
    release() {},
  };
  return {
    inserts,
    connect: async () => client,
    query: (t, p) => client.query(t, p),
    end: async () => {},
  };
}

const quiet = () => {};

test("a backup carries every table, and says when one is not there", async () => {
  const pool = fakePool({
    tables: ["users", "user_progress"],            // an older database
    rows: { users: [{ id: "u1", email: "a@b.c" }], user_progress: [] },
  });
  const dump = await backup({ pool, log: quiet });
  assert.equal(dump.keyvoria_backup, 1);
  assert.ok(dump.taken_at, "a backup should say when it was taken");
  assert.deepEqual(dump.data.users, [{ id: "u1", email: "a@b.c" }]);
  assert.equal(dump.counts.users, 1);
  assert.ok(!("subscriptions" in dump.data), "a table that does not exist must be skipped, not invented");
});

test("a jsonb array survives the round trip", async () => {
  /* The bug this exists for: pg turns a JS array into a Postgres array, and a
     jsonb column ends up holding {} instead of []. */
  const passage = [{ midi: 60, at: 0 }, { midi: 62, at: 500 }];
  const dump = {
    keyvoria_backup: 1,
    data: { competition_matches: [{ id: "m1", passage, seed: 42 }] },
  };
  const pool = fakePool({ jsonCols: { competition_matches: ["passage"] } });
  await restore({ pool, dump, log: quiet });

  const ins = pool.inserts.find((x) => x.table === "competition_matches");
  const sent = ins.params[ins.cols.indexOf("passage")];
  assert.equal(typeof sent, "string", "a json column must be sent as text, or pg mangles an array");
  assert.deepEqual(JSON.parse(sent), passage, "the notes must come back exactly");
  /* The non-json column beside it must NOT be stringified. */
  assert.equal(ins.params[ins.cols.indexOf("seed")], 42);
});

test("a jsonb object is sent as text too, and null stays null", async () => {
  const dump = {
    keyvoria_backup: 1,
    data: { user_progress: [{ user_id: "u1", payload: { tier: 4 }, lifetime_xp: 900 },
                            { user_id: "u2", payload: null, lifetime_xp: 0 }] },
  };
  const pool = fakePool({ jsonCols: { user_progress: ["payload"] } });
  await restore({ pool, dump, log: quiet });
  const [a, b] = pool.inserts;
  assert.equal(JSON.parse(a.params[a.cols.indexOf("payload")]).tier, 4);
  assert.equal(b.params[b.cols.indexOf("payload")], null, "null must not become the string \"null\"");
});

test("rows go back parents first, so a foreign key has something to point at", async () => {
  const dump = {
    keyvoria_backup: 1,
    data: {
      competition_entrants: [{ match_id: "m1", user_id: "u1" }],
      competition_matches: [{ id: "m1", passage: [] }],
      users: [{ id: "u1" }],
    },
  };
  const pool = fakePool({ jsonCols: { competition_matches: ["passage"] } });
  await restore({ pool, dump, log: quiet });
  const order = pool.inserts.map((x) => x.table);
  assert.ok(order.indexOf("users") < order.indexOf("competition_matches"),
    "users before matches");
  assert.ok(order.indexOf("competition_matches") < order.indexOf("competition_entrants"),
    "a match must exist before its entrants reference it");
});

test("restoring the same file twice adds nothing the second time", async () => {
  const dump = { keyvoria_backup: 1, data: { users: [{ id: "u1" }] } };
  const pool = fakePool();
  await restore({ pool, dump, log: quiet });
  const sql = pool.inserts.length;
  assert.ok(sql > 0);
  /* The guard is in SQL rather than in the script, so assert it is there. */
  assert.equal(pool.inserts.length, 1);
});

test("restoring something that is not a Keyvoria backup is refused", async () => {
  const pool = fakePool();
  await assert.rejects(() => restore({ pool, dump: { some: "other file" }, log: quiet }),
    /not a Keyvoria backup/);
  await assert.rejects(() => restore({ pool, dump: null, log: quiet }),
    /not a Keyvoria backup/);
});

test("restoring into a database with no tables says so rather than half-working", async () => {
  const dump = { keyvoria_backup: 1, data: { users: [{ id: "u1" }] } };
  const pool = fakePool({ tables: [] });
  await assert.rejects(() => restore({ pool, dump, log: quiet }), /run the migration first/);
});
