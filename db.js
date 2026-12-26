import pg from 'pg';

const url = process.env.DATABASE_URL;
export const pool = new pg.Pool({ connectionString: url, max: 10 });
pool.on('error', (e) => console.error('db pool error', e.message));
export const q = async (text, params) => (await pool.query(text, params)).rows;

export async function migrate() {
  if (!url) throw new Error('DATABASE_URL is required');
  await q(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
      password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'fan' CHECK (role IN ('fan','admin')));
    CREATE TABLE IF NOT EXISTS balls (
      match_id TEXT NOT NULL, seq INTEGER NOT NULL, cycle INTEGER NOT NULL, innings INTEGER NOT NULL,
      over_no INTEGER NOT NULL, data JSONB NOT NULL, PRIMARY KEY (match_id, seq));
    CREATE INDEX IF NOT EXISTS balls_cycle ON balls (match_id, cycle, innings, over_no);
    CREATE TABLE IF NOT EXISTS predictions (
      match_id TEXT NOT NULL, user_id INTEGER NOT NULL REFERENCES users(id), cycle INTEGER NOT NULL,
      innings INTEGER NOT NULL, over_no INTEGER NOT NULL, bucket TEXT NOT NULL, points INTEGER,
      PRIMARY KEY (match_id, user_id, cycle, innings, over_no));
    CREATE TABLE IF NOT EXISTS chat (
      id SERIAL PRIMARY KEY, match_id TEXT NOT NULL, user_id INTEGER NOT NULL REFERENCES users(id),
      text TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value JSONB NOT NULL);
    CREATE TABLE IF NOT EXISTS subscriptions (endpoint TEXT PRIMARY KEY, data JSONB NOT NULL);
  `);
}
