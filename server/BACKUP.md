# Backing up the Keyvoria database

A free database on Render is deleted on its expiry date, and the server
**refuses to start** against a database that is not there — so when it goes,
the site goes with it. This is how to take a copy first, and how to put it
back.

You need [Node.js](https://nodejs.org) 20 or newer on your own machine. You do
not need PostgreSQL installed: the scripts use the same driver the server
does.

## One-time setup

```bash
git clone https://github.com/IndraKar/keyboard-app.git
cd keyboard-app/server
npm install
```

## Finding the connection string

In Render, open the database (`keyboard-db`) and look for **External Database
URL**. Copy the whole thing. It starts with `postgres://` and ends with
`.render.com/...`.

Use the *External* one, not the Internal one. The internal address only works
from inside Render's own network.

> **This string is a password.** Anyone who has it can read every account and
> email address in the database. Paste it into your own terminal and nowhere
> else — not into a chat, a document, an issue, or a commit.

## Taking a backup

```bash
DATABASE_URL="paste-the-external-url-here" npm run backup
```

It writes `keyvoria-backup-<date>.json` into the current directory and prints
what it found:

```
  users: 12 rows
  subscriptions: 3 rows
  user_progress: 12 rows
  ...
Wrote keyvoria-backup-2027-01-20T14-22-03.json — 41 rows in total.
```

That file contains real email addresses, avatars and subscription records in
plain text. Keep it somewhere private, and delete it when it is no longer
needed. `.gitignore` already stops it being committed by accident.

## Putting it back

Into a **new, empty** database — normally one created after the old one
expired. Create it in Render, copy its External Database URL, then:

```bash
DATABASE_URL="the-new-url" npm run migrate     # create the tables
DATABASE_URL="the-new-url" npm run restore keyvoria-backup-2027-01-20T14-22-03.json
```

Then set `DATABASE_URL` in the `keyvoria-api` service's environment to the new
database's **Internal** URL and redeploy.

Notes:

- Rows already present are left alone, so running the restore twice is safe
  and will not duplicate or overwrite anything.
- It is one transaction. If anything fails, nothing is written.
- Tables go back parents first, so competition results land after the matches
  they belong to.

## Checking it worked

```
https://keyvoria-api.onrender.com/health
```

`"durable": true` means it is talking to a real database. `"durable": false`
means `DATABASE_URL` is missing or wrong, and nothing is being saved.

## If the database expires before you have upgraded

The site will stop answering, because the server will not start without the
database it is pointed at. To bring it back immediately: delete the
`DATABASE_URL` environment variable in the `keyvoria-api` service and
redeploy. Keyvoria will run from memory — everyone can play, but nothing is
saved and no subscription is remembered. Add a new database when ready and
restore into it.
