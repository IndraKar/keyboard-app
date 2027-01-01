/**
 * Copy everything out of the database into one file.
 *
 * WHY THIS EXISTS. Render deletes a free database on its expiry date, and the
 * server refuses to start against a database that is not there — so the day it
 * goes, the site goes with it. This makes that recoverable: take a copy now,
 * and whatever is decided about paying for the database, the accounts, the
 * progress and the subscriptions can be put back.
 *
 * Plain `pg` rather than pg_dump, because pg_dump has to be installed and
 * matched to the server's major version, and the machine most likely to run
 * this is a laptop with neither. `pg` is already a dependency of this server.
 *
 *   DATABASE_URL="postgres://..." npm run backup
 *
 * The URL is a secret. Paste it into your own terminal and nowhere else.
 */

import { writeFile } from "node:fs/promises";

/* Parents before children: competition_entrants references competition_matches,
   so a restore has to put the matches back first. Restoring walks this list in
   order and the backup writes it in the same order, which keeps the file
   readable as a description of what depends on what. */
export const TABLES = [
  "users",
  "subscriptions",
  "user_progress",
  "competition_matches",
  "competition_entrants",
  "cancellation_feedback",
  "processed_webhook_events",
];

export async function backup({ connectionString, pool, log = console.log } = {}) {
  let db = pool, own = false;
  if (!db) {
    const pg = await import("pg");
    const Pool = pg.default?.Pool ?? pg.Pool;
    db = new Pool({
      connectionString,
      ssl: /localhost|127\.0\.0\.1/.test(connectionString || "") ? false : { rejectUnauthorized: false },
      max: 1,
    });
    own = true;
  }
  try {
    const data = {};
    const counts = {};
    for (const t of TABLES) {
      /* A table that is not there yet is not an error: a database created
         before a later migration simply has fewer of them. */
      const there = await db.query(
        `SELECT to_regclass($1) IS NOT NULL AS ok`, [`public.${t}`]);
      if (!there.rows[0].ok) { log(`  ${t}: not in this database, skipped`); continue; }
      const r = await db.query(`SELECT * FROM ${t}`);
      data[t] = r.rows;
      counts[t] = r.rowCount;
      log(`  ${t}: ${r.rowCount} row${r.rowCount === 1 ? "" : "s"}`);
    }
    return {
      keyvoria_backup: 1,
      taken_at: new Date().toISOString(),
      counts,
      data,
    };
  } finally {
    if (own && db.end) await db.end();
  }
}

/* Run directly: `npm run backup` */
if (process.argv[1] && process.argv[1].endsWith("backup.js")) {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("Set DATABASE_URL first — copy it from the database's page in Render.");
    console.error('  DATABASE_URL="postgres://..." npm run backup');
    process.exit(1);
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const out = process.argv[2] || `keyvoria-backup-${stamp}.json`;
  console.log("Reading the database...");
  const dump = await backup({ connectionString: url });
  await writeFile(out, JSON.stringify(dump, null, 2));
  const total = Object.values(dump.counts).reduce((a, b) => a + b, 0);
  console.log(`\nWrote ${out} — ${total} rows in total.`);
  console.log("This file contains real people's email addresses. Keep it off shared drives,");
  console.log("out of the repository, and delete it when it is no longer needed.");
}
