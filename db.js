const { Pool } = require('pg');

/**
 * Supabase pooler:
 * - :5432 = session mode (low client limit) — bad for many Vercel isolates
 * - :6543 = transaction mode (PgBouncer) — preferred on Vercel
 *
 * IMPORTANT: max must be >= 2. Order create holds one client in a transaction while
 * coinService.deductCoins/creditCoins open another — max:1 deadlocks with
 * "timeout exceeded when trying to connect".
 */
const isServerless = Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);

function resolveConnectionString(raw) {
  if (!raw) return raw;
  let url = String(raw).trim();

  // On serverless, prefer transaction pooler if the URL still points at session :5432
  if (isServerless && /pooler\.supabase\.com:5432\b/.test(url)) {
    url = url.replace(/pooler\.supabase\.com:5432\b/, 'pooler.supabase.com:6543');
  }

  // Help pg + pgbouncer (avoid prepared-statement issues in transaction mode)
  if (/pooler\.supabase\.com:6543\b/.test(url) && !/[?&]pgbouncer=true/i.test(url)) {
    url += url.includes('?') ? '&pgbouncer=true' : '?pgbouncer=true';
  }

  return url;
}

function createPool() {
  return new Pool({
    connectionString: resolveConnectionString(process.env.DATABASE_URL),
    ssl: {
      rejectUnauthorized: false,
    },
    // Need room for nested pool.connect() (orders txn + coin debit/credit).
    max: isServerless ? 3 : 8,
    idleTimeoutMillis: isServerless ? 10000 : 10000,
    connectionTimeoutMillis: isServerless ? 15000 : 10000,
    allowExitOnIdle: isServerless,
  });
}

// Reuse one pool per warm serverless isolate (avoids opening a new pool every invoke).
const globalKey = '__sharecrop_pg_pool__';
const pool =
  isServerless && globalThis[globalKey]
    ? globalThis[globalKey]
    : createPool();

if (isServerless) {
  globalThis[globalKey] = pool;
}

pool.on('error', (err) => {
  console.error('Unexpected idle client error', err.message);
});

module.exports = pool;
