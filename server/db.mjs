// Cloud SQL Postgres access.
// Two roles:
//   aibod_owner  - owns the tables; used once at start-up to apply server/sql/schema.sql
//   aibod_app    - used for every request; row level security limits it to the
//                  signed-in user's rows (auth.uid() reads request.jwt.claim.sub)
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const here = path.dirname(fileURLToPath(import.meta.url));

function baseConfig() {
  const cfg = {
    database: process.env.DB_NAME || 'aibod',
    max: Number(process.env.DB_POOL_MAX || 5),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  };
  if (process.env.DB_SOCKET) {
    cfg.host = process.env.DB_SOCKET; // e.g. /cloudsql/agent-platform-v1:us-central1:aibod-db
  } else {
    cfg.host = process.env.DB_HOST || 'localhost';
    cfg.port = Number(process.env.DB_PORT || 5432);
  }
  return cfg;
}

export function dbConfigured() {
  return Boolean(process.env.DB_SOCKET || process.env.DB_HOST);
}

let appPool;
export function pool() {
  if (!appPool) {
    appPool = new pg.Pool({
      ...baseConfig(),
      user: process.env.DB_APP_USER || 'aibod_app',
      password: process.env.DB_APP_PASSWORD,
    });
    appPool.on('error', err => console.error('Postgres pool error', err.message));
  }
  return appPool;
}

// Apply the schema as the owner, and make sure the app role exists with the
// current password and the grants it needs. Safe to run on every start.
export async function migrate() {
  const appUser = process.env.DB_APP_USER || 'aibod_app';
  const appPassword = process.env.DB_APP_PASSWORD || '';
  if (!/^[A-Za-z0-9]{16,}$/.test(appPassword)) {
    throw new Error('DB_APP_PASSWORD must be 16+ letters and digits');
  }
  if (!/^[a-z_][a-z0-9_]*$/.test(appUser)) throw new Error('Bad DB_APP_USER');

  const client = new pg.Client({
    ...baseConfig(),
    user: process.env.DB_OWNER_USER || 'aibod_owner',
    password: process.env.DB_OWNER_PASSWORD,
  });
  await client.connect();
  try {
    // One instance at a time (Cloud Run may start several together).
    await client.query('SELECT pg_advisory_lock(7240001)');
    const sql = await fs.readFile(path.join(here, 'sql', 'schema.sql'), 'utf8');
    await client.query(sql);

    const exists = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [appUser]);
    // Password is letters and digits only (checked above), so quoting is safe.
    if (exists.rowCount === 0) {
      await client.query(`CREATE ROLE ${appUser} LOGIN PASSWORD '${appPassword}'`);
    } else {
      await client.query(`ALTER ROLE ${appUser} LOGIN PASSWORD '${appPassword}'`);
    }
    await client.query(`
      GRANT USAGE ON SCHEMA public, auth TO ${appUser};
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${appUser};
      GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO ${appUser};
      GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public, auth TO ${appUser};
      REVOKE INSERT, UPDATE, DELETE ON public.celebrity_advisors, public.analytics_summary FROM ${appUser};
    `);
  } finally {
    await client.query('SELECT pg_advisory_unlock(7240001)').catch(() => {});
    await client.end();
  }
}

// Run fn(client) inside a transaction where auth.uid() returns uid.
export async function withUser(uid, fn) {
  const client = await pool().connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('request.jwt.claim.sub', $1, true)", [uid || '']);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// Create the profile row the first time a Firebase user calls the API
// (this replaces Supabase's handle_new_user trigger).
const knownUsers = new Set();
export async function ensureUser(user) {
  if (knownUsers.has(user.uid)) return;
  await withUser(user.uid, client =>
    client.query(
      `INSERT INTO public.users (id, email, full_name, email_verified)
       VALUES ($1, $2, NULLIF($3, ''), $4)
       ON CONFLICT (id) DO UPDATE SET
         email = EXCLUDED.email,
         email_verified = EXCLUDED.email_verified,
         full_name = COALESCE(public.users.full_name, EXCLUDED.full_name)`,
      [user.uid, user.email || '', user.name || '', Boolean(user.emailVerified)]
    )
  );
  knownUsers.add(user.uid);
  if (knownUsers.size > 10_000) knownUsers.clear();
}
