/**
 * Put a backup file back into a database.
 *
 * The other half of bin/backup.js, and the half that decides whether the
 * backup was ever worth taking. A backup nobody has restored is a guess.
 *
 *   DATABASE_URL="postgres://..." npm run restore keyvoria-backup-....json
 *
 * Into an EMPTY database, normally a fresh one created after the old one
 * expired. Run the migration first so the tables exist:
 *
 *   DATABASE_URL="postgres://..." npm run migrate
 *
 * Rows that are already there are left alone rather than overwritten, so
 * running this twice does not duplicate anything and does not clobber newer
 * data. One transaction: a half-restored database is worse than an empty one.
 */

import { readFile } from "node:fs/promises";
import { TABLES } from "./backup.js";

export async function restore({ connectionString, pool, dump, log = console.log } = {}) {
  if (!dump || dump.keyvoria_backup !== 1) {
    throw new Error("that file is not a Keyvoria backup");
  }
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
  const c = await db.connect();
  const written = {};
  try {
    await c.query("BEGIN");
    for (const t of TABLES) {
      const rows = dump.data[t];
      if (!rows || !rows.length) continue;
      const there = await c.query(`SELECT to_regclass($1) IS NOT NULL AS ok`, [`public.${t}`]);
      if (!there.rows[0].ok) throw new Error(`${t} does not exist — run the migration first`);

      /* Column names come from the backup's own rows, so a file taken before a
         column was added still restores: the missing column takes its default. */
      const cols = Object.keys(rows[0]);
      const quoted = cols.map((x) => `"${x}"`).join(", ");
      const holes = cols.map((_, i) => `$${i + 1}`).join(", ");

      /* Which of them are json. The driver sends a JavaScript array as a
         POSTGRES array, not as JSON, so a jsonb column holding [] is stored as
         {} and the value is quietly wrong -- competition_matches.passage is an
         array of notes, and it came back empty. Handing json columns a string
         instead leaves the database to parse it, which is what we want. */
      const types = await c.query(
        `SELECT column_name, data_type FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = $1`, [t]);
      const isJson = new Set(types.rows
        .filter((x) => x.data_type === "json" || x.data_type === "jsonb")
        .map((x) => x.column_name));

      let n = 0;
      for (const row of rows) {
        const r = await c.query(
          `INSERT INTO ${t} (${quoted}) VALUES (${holes}) ON CONFLICT DO NOTHING`,
          cols.map((k) => {
            const v = row[k];
            if (!isJson.has(k) || v === null || v === undefined) return v;
            return typeof v === "string" ? v : JSON.stringify(v);
          }),
        );
        n += r.rowCount;
      }
      written[t] = n;
      const already = rows.length - n;
      log(`  ${t}: ${n} restored${already ? `, ${already} already there` : ""}`);
    }
    await c.query("COMMIT");
    return written;
  } catch (err) {
    try { await c.query("ROLLBACK"); } catch { /* already gone */ }
    throw err;
  } finally {
    c.release();
    if (own && db.end) await db.end();
  }
}

/* Run directly: `npm run restore <file>` */
if (process.argv[1] && process.argv[1].endsWith("restore.js")) {
  const url = process.env.DATABASE_URL;
  const file = process.argv[2];
  if (!url || !file) {
    console.error('Usage: DATABASE_URL="postgres://..." npm run restore <backup file>');
    process.exit(1);
  }
  const dump = JSON.parse(await readFile(file, "utf8"));
  console.log(`Restoring ${file}, taken ${dump.taken_at}...`);
  const written = await restore({ connectionString: url, dump });
  const total = Object.values(written).reduce((a, b) => a + b, 0);
  console.log(`\nRestored ${total} rows.`);
}
