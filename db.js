import Database from 'better-sqlite3';
import { mkdirSync } from 'fs';
import { fileURLToPath } from 'url';
import { join, dirname } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));

const DB_PATH = process.env.DB_PATH ?? join(__dirname, 'data', 'faultsy.db');
mkdirSync(dirname(DB_PATH), { recursive: true });

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('busy_timeout = 5000');
db.pragma('synchronous = NORMAL');

db.exec(`
  CREATE TABLE IF NOT EXISTS errors (
    id      INTEGER PRIMARY KEY AUTOINCREMENT,
    site    TEXT NOT NULL,
    message TEXT NOT NULL,
    url     TEXT NOT NULL,
    ts      TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_errors_ts      ON errors (ts);
  CREATE INDEX IF NOT EXISTS idx_errors_site_ts ON errors (site, ts);

  CREATE TABLE IF NOT EXISTS sites (
    hostname      TEXT PRIMARY KEY,
    last_seen     TEXT NOT NULL,
    snippet_hits  INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS whitelist (
    hostname TEXT PRIMARY KEY
  );

  CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`);

try {
  db.exec('ALTER TABLE sites ADD COLUMN last_notified TEXT');
} catch (e) {
  if (!e.message.includes('duplicate column name')) throw e;
}

const defaultSettings = [
  ['ntfy_enabled', 'false'],
  ['ntfy_channel', ''],
  ['ntfy_cooldown_minutes', '15'],
];
const insertDefaultSetting = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
for (const [key, value] of defaultSettings) insertDefaultSetting.run(key, value);

const stmts = {
  upsertSite:       db.prepare(`
    INSERT INTO sites (hostname, last_seen, snippet_hits)
    VALUES (?, ?, 1)
    ON CONFLICT(hostname) DO UPDATE SET
      last_seen    = excluded.last_seen,
      snippet_hits = snippet_hits + 1
  `),
  getSite:          db.prepare('SELECT hostname, last_seen, snippet_hits FROM sites WHERE hostname = ?'),
  insertError:      db.prepare('INSERT INTO errors (site, message, url, ts) VALUES (?, ?, ?, ?)'),
  deleteOldErrors:  db.prepare('DELETE FROM errors WHERE ts < ?'),
  deleteOldSites:   db.prepare('DELETE FROM sites WHERE last_seen < ?'),
  siteErrorCount:   db.prepare(`
    SELECT s.hostname, COUNT(e.id) AS cnt
    FROM sites s
    LEFT JOIN errors e
      ON e.site = s.hostname
     AND e.ts >= ?
    WHERE s.hostname = ?
    GROUP BY s.hostname
  `),
  allSitesSummary:  db.prepare(`
    SELECT
      s.hostname,
      s.last_seen,
      s.snippet_hits,
      COUNT(e.id) AS error_count,
      last_err.message AS last_error_message,
      last_err.ts      AS last_error_ts
    FROM sites s
    LEFT JOIN errors e
      ON e.site = s.hostname AND e.ts >= ?
    LEFT JOIN (
      SELECT site, message, ts,
             ROW_NUMBER() OVER (PARTITION BY site ORDER BY ts DESC) AS rn
      FROM errors
    ) last_err
      ON last_err.site = s.hostname AND last_err.rn = 1
    GROUP BY s.hostname
    ORDER BY s.hostname
  `),
  siteErrors:       db.prepare('SELECT message, url, ts FROM errors WHERE site = ? ORDER BY ts DESC LIMIT 100'),
  clearSiteErrors:  db.prepare('DELETE FROM errors WHERE site = ?'),
  ping:             db.prepare('SELECT 1'),
  getSetting:          db.prepare('SELECT value FROM settings WHERE key = ?'),
  setSetting:          db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'),
  updateLastNotified:  db.prepare('UPDATE sites SET last_notified = ? WHERE hostname = ?'),
  getWhitelist:        db.prepare('SELECT hostname FROM whitelist ORDER BY hostname'),
  addToWhitelist:      db.prepare('INSERT OR IGNORE INTO whitelist(hostname) VALUES(?)'),
  removeFromWhitelist: db.prepare('DELETE FROM whitelist WHERE hostname = ?'),
  getWhitelistCount:   db.prepare('SELECT COUNT(*) as count FROM whitelist'),
  isWhitelisted:       db.prepare('SELECT 1 FROM whitelist WHERE lower(hostname) = lower(?) LIMIT 1'),
};

export function oneYearAgoCutoff() {
  return new Date(Date.now() - 365 * 24 * 60 * 60 * 1000).toISOString();
}

export function dbUpsertSite(hostname) {
  stmts.upsertSite.run(hostname, new Date().toISOString());
}

export function dbGetSite(hostname) {
  return stmts.getSite.get(hostname);
}

export function dbInsertError(site, message, url) {
  stmts.insertError.run(site, message, url, new Date().toISOString());
}

export function dbGetSiteErrorCount(hostname) {
  const cutoff24h = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const row = stmts.siteErrorCount.get(cutoff24h, hostname);
  return row ? row.cnt : null;
}

export const dbPurgeOldData = db.transaction(() => {
  const cutoff48h = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
  const cutoff1y = oneYearAgoCutoff();

  const { changes: errors } = stmts.deleteOldErrors.run(cutoff48h);
  const { changes: sites } = stmts.deleteOldSites.run(cutoff1y);

  return { errors, sites };
});

export function dbGetAllSitesSummary() {
  const cutoff48h = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
  return stmts.allSitesSummary.all(cutoff48h);
}

export function dbGetSiteErrors(hostname) {
  return stmts.siteErrors.all(hostname);
}

export function dbClearSiteErrors(hostname) { return stmts.clearSiteErrors.run(hostname).changes; }

export function dbHealthCheck() { stmts.ping.get(); }

export function dbGetWhitelist() { return stmts.getWhitelist.all(); }
export function dbAddToWhitelist(hostname) { stmts.addToWhitelist.run(hostname); }
export function dbRemoveFromWhitelist(hostname) { stmts.removeFromWhitelist.run(hostname); }
export function dbGetWhitelistCount() { return stmts.getWhitelistCount.get().count; }
export function dbIsWhitelisted(hostname) { return stmts.isWhitelisted.get(hostname); }
export const dbMigrateWhitelist = db.transaction((entries) => {
  for (const hostname of entries) stmts.addToWhitelist.run(hostname);
});

export function dbGetSetting(key) { return stmts.getSetting.get(key)?.value; }
export function dbSetSetting(key, value) { stmts.setSetting.run(key, value); }
export function dbUpdateSiteLastNotified(hostname) { stmts.updateLastNotified.run(new Date().toISOString(), hostname); }

export function dbClose() { db.close(); }
