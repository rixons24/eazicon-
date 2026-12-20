require('dotenv').config();
const { Pool } = require('pg');

// Hosted Postgres (Supabase, Render) needs SSL; a local database doesn't.
// DATABASE_SSL=true|false overrides the guess.
const isProd = process.env.NODE_ENV === 'production';
const isSupabase = /\.supabase\.(com|co)\b/.test(process.env.DATABASE_URL || '');
const useSsl = process.env.DATABASE_SSL ? process.env.DATABASE_SSL === 'true' : isProd || isSupabase;
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: useSsl ? { rejectUnauthorized: false } : false,
  max: 10,
});

pool.on('error', (err) => {
  console.error('[db] unexpected pool error', err);
});

// Runs fn(query) on ONE connection. BEGIN/COMMIT through pool.query() can land
// on different connections, which silently isn't a transaction.
async function transaction(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn((text, params) => client.query(text, params));
    await client.query('COMMIT');
    return result;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

module.exports = { pool, query: (text, params) => pool.query(text, params), transaction };
