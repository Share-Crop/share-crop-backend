const { Pool } = require('pg');

/**
 * Supabase pooler:
 * - :5432 = session mode (low client limit ~15) — bad for many serverless instances
 * - :6543 = transaction mode (PgBouncer) — preferred on Vercel
 *
 * Keep max very small on serverless so each cold start does not burn the pool.
 */
const isServerless = Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);

function resolveConnectionString(raw) {
  if (!raw) return raw;
  let url = String(raw).trim();

  // On serverless, prefer transaction pooler if the URL still points at session :5432
  if (isServerless && url.includes('pooler.supabase.com:5432')) {
    url = url.replace('pooler.supabase.com:5432', 'pooler.supabase.com:6543');
  }

  // Help pg/pgbouncer prepared-statement issues in transaction mode
  if (url.includes('pooler.supabase.com:6543') && !/[?&]pgbouncer=true/i.test(url)) {
    url += url.includes('?') ? '&pgbouncer=true' : '?pgbouncer=true';
  }

  return url;
}

const pool = new Pool({
  connectionString: resolveConnectionString(process.env.DATABASE_URL),
  ssl: {
    rejectUnauthorized: false,
  },
  max: isServerless ? 1 : 5,
  idleTimeoutMillis: isServerless ? 1000 : 10000,
  connectionTimeoutMillis: 10000,
  allowExitOnIdle: isServerless,
});

pool.on('error', (err) => {
  console.error('Unexpected idle client error', err.message);
});

module.exports = pool;
