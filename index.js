import express from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { q, migrate } from './db.js';
import * as live from './live.js';
import { nextOver, BUCKETS, oversText, runRate } from './engine.js';
import { answer, ruleIntent, isOutOfScope, REFUSAL } from './answer.js';
import { isAbusive, classify } from './ai.js';
import { redis, publish } from './bus.js';
import { initPush, vapidKey, validSubscription } from './push.js';

const SECRET = process.env.JWT_SECRET || randomBytes(32).toString('hex');
if (!process.env.JWT_SECRET) console.warn('JWT_SECRET not set: logins reset on restart');

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '10kb' }));

const fail = (res, code, error) => res.status(code).json({ error });
const str = (v) => (typeof v === 'string' ? v.trim() : '');

// Sliding-window rate limiter kept in memory (single instance).
const hits = new Map();
function limited(key, max, ms) {
  const now = Date.now();
  const list = (hits.get(key) ?? []).filter((t) => now - t < ms);
  if (list.length >= max) { hits.set(key, list); return true; }
  hits.set(key, [...list, now]);
  return false;
}
setInterval(() => hits.clear(), 3600_000).unref();

// The chat limit must hold across instances, so it lives in Redis when there is one.
async function chatLimited(id) {
  if (!redis) return limited(`chat:${id}`, 5, 10_000);
  const allowed = await redis.eval(
    "redis.call('zremrangebyscore',KEYS[1],0,ARGV[1]-10000) if redis.call('zcard',KEYS[1])>=5 then return 0 end redis.call('zadd',KEYS[1],ARGV[1],ARGV[2]) redis.call('pexpire',KEYS[1],10000) return 1",
    1, `kb:chat:${id}`, Date.now(), randomBytes(8).toString('hex'));
  return allowed === 0;
}

const session = (user) => ({
  token: jwt.sign({ id: user.id }, SECRET, { expiresIn: '7d' }),
  user: { id: user.id, email: user.email, name: user.name, role: user.role },
});

// The role is read from the database on every request, never trusted from the client.
const auth = (role) => async (req, res, next) => {
  let id;
  try {
    ({ id } = jwt.verify((req.headers.authorization || '').replace(/^Bearer /, ''), SECRET));
  } catch { return fail(res, 401, 'Please log in'); }
  const [user] = await q('SELECT id, name, role FROM users WHERE id=$1', [id]);
  if (!user) return fail(res, 401, 'Please log in');
  if (role && user.role !== role) return fail(res, 403, 'Not allowed');
  req.user = user;
  next();
};

app.get('/api/health', (req, res) => res.json({ status: 'ok' }));

app.post('/api/auth/signup', async (req, res) => {
  const email = str(req.body?.email).toLowerCase();
  const name = str(req.body?.name);
  const password = req.body?.password;
  if (!/^\S+@\S+\.\S+$/.test(email) || !name || name.length > 40 || typeof password !== 'string' || password.length < 6 || password.length > 72)
    return fail(res, 400, 'Valid email, name and a password of 6-72 characters are required');
  const [user] = await q('INSERT INTO users (email, name, password_hash) VALUES ($1,$2,$3) ON CONFLICT (email) DO NOTHING RETURNING *',
    [email, name, await bcrypt.hash(password, 10)]);
  if (!user) return fail(res, 409, 'That email is already registered');
  res.status(201).json(session(user));
});

app.post('/api/auth/login', async (req, res) => {
  const email = str(req.body?.email).toLowerCase();
  if (limited(`login:${req.ip}:${email}`, 10, 60_000)) return fail(res, 429, 'Too many attempts, wait a minute');
  const [user] = await q('SELECT * FROM users WHERE email=$1', [email]);
  if (!user || !(await bcrypt.compare(String(req.body?.password ?? ''), user.password_hash)))
    return fail(res, 401, 'Wrong email or password');
  res.json(session(user));
});

const summaryOfMatch = () => {
  const s = live.state;
  return {
    id: live.MATCH_ID, title: 'Chennai Chargers vs Mumbai Mariners', status: 'live',
    innings: s.innings, runs: s.runs, wickets: s.wickets, overs: oversText(s.legal),
    runRate: runRate(s.runs, s.legal), target: s.target, nextOver: nextOver(s), summary: live.summary,
  };
};

app.get('/api/matches', (req, res) => res.json({ matches: [summaryOfMatch()] }));

app.param('id', (req, res, next, id) => (id === live.MATCH_ID ? next() : fail(res, 404, 'Match not found')));

app.get('/api/matches/:id/balls', async (req, res) => {
  const since = Number(req.query.since ?? 0);
  if (!Number.isInteger(since) || since < 0 || since > 2147483647) return fail(res, 400, 'since must be a whole number');
  res.json({ balls: await live.ballsSince(since) });
});

app.post('/api/matches/:id/predictions', auth(), async (req, res) => {
  const { innings, over, bucket } = req.body ?? {};
  if (!Number.isInteger(innings) || !Number.isInteger(over) || !BUCKETS.includes(bucket))
    return fail(res, 400, 'innings, over and bucket (0-5, 6-10, 11+) are required');
  const open = nextOver(live.state);
  if (innings !== open.innings || over !== open.over)
    return fail(res, 409, `Locked. Predictions are open for innings ${open.innings}, over ${open.over}`);
  const rows = await q(
    `INSERT INTO predictions (match_id, user_id, cycle, innings, over_no, bucket)
     SELECT $1::text, $2::int, $3::int, $4::int, $5::int, $6::text WHERE NOT EXISTS
       (SELECT 1 FROM balls WHERE match_id=$1::text AND cycle=$3::int AND innings=$4::int AND over_no=$5::int)
     ON CONFLICT DO NOTHING RETURNING bucket`,
    [live.MATCH_ID, req.user.id, open.cycle, innings, over, bucket]);
  if (!rows.length) return fail(res, 409, 'Already predicted, or the over has started');
  res.status(201).json({ prediction: { innings, over, bucket } });
});

app.get('/api/matches/:id/leaderboard', async (req, res) => {
  const leaderboard = await q(
    `SELECT u.id AS "userId", u.name, COALESCE(SUM(p.points),0)::int AS points, COUNT(*)::int AS predictions
     FROM predictions p JOIN users u ON u.id = p.user_id WHERE p.match_id=$1
     GROUP BY u.id, u.name ORDER BY points DESC, predictions, u.id LIMIT 50`, [live.MATCH_ID]);
  res.json({ leaderboard });
});

app.get('/api/matches/:id/chat', async (req, res) => {
  const rows = await q(
    `SELECT c.id, u.name, c.text FROM chat c JOIN users u ON u.id=c.user_id WHERE c.match_id=$1 ORDER BY c.id DESC LIMIT 50`,
    [live.MATCH_ID]);
  res.json({ messages: rows.reverse() });
});

app.post('/api/matches/:id/chat', auth(), async (req, res) => {
  const text = str(req.body?.text);
  if (!text || text.length > 300) return fail(res, 400, 'Message must be 1-300 characters');
  if (await chatLimited(req.user.id)) return fail(res, 429, 'Slow down: 5 messages per 10 seconds');
  if (await isAbusive(text)) return fail(res, 422, 'Message blocked by moderation');
  const [row] = await q('INSERT INTO chat (match_id, user_id, text) VALUES ($1,$2,$3) RETURNING id',
    [live.MATCH_ID, req.user.id, text]);
  const message = { id: row.id, name: req.user.name, text };
  live.broadcast({ type: 'chat', ...message });
  res.status(201).json({ message });
});

app.post('/api/matches/:id/ask', auth(), async (req, res) => {
  const question = str(req.body?.question);
  if (!question || question.length > 200) return fail(res, 400, 'Question must be 1-200 characters');
  if (limited(`ask:${req.user.id}`, 10, 60_000)) return fail(res, 429, 'Too many questions, wait a minute');
  if (isOutOfScope(question)) return res.json({ answer: REFUSAL });
  const balls = await live.cycleBalls();
  const intent = ruleIntent(question, balls) ?? (await classify(question));
  res.json({ answer: answer(intent, question, balls) });
});

app.post('/api/matches/:id/simulate', auth('admin'), async (req, res) => {
  const count = Math.min(Math.max(parseInt(req.body?.balls, 10) || 1, 1), 30);
  if (!live.isLeading()) {
    publish('kb:simulate', count);
    return res.status(202).json({ queued: count });
  }
  const balls = [];
  for (let i = 0; i < count; i++) balls.push(await live.step());
  res.json({ balls });
});

app.get('/api/push/key', (req, res) => res.json({ key: vapidKey() }));
app.post('/api/push/subscribe', auth(), async (req, res) => {
  const s = req.body?.subscription;
  if (!validSubscription(s)) return fail(res, 400, 'Invalid push subscription');
  await q('INSERT INTO subscriptions (endpoint, data) VALUES ($1,$2) ON CONFLICT (endpoint) DO UPDATE SET data=$2', [s.endpoint, s]);
  res.status(201).json({ ok: true });
});
app.post('/api/push/unsubscribe', auth(), async (req, res) => {
  await q('DELETE FROM subscriptions WHERE endpoint=$1', [str(req.body?.endpoint)]);
  res.json({ ok: true });
});

app.use('/api', (req, res) => fail(res, 404, 'Not found'));
const dist = new URL('../client/dist', import.meta.url).pathname;
if (existsSync(dist)) app.use(express.static(dist));

app.use((err, req, res, next) => {
  if (err.type === 'entity.parse.failed') return fail(res, 400, 'Invalid JSON');
  console.error(err);
  fail(res, err.status || 500, 'Something went wrong');
});

async function main() {
  await migrate();
  const { ADMIN_EMAIL, ADMIN_PASSWORD } = process.env;
  if (ADMIN_EMAIL && ADMIN_PASSWORD) {
    await q(`INSERT INTO users (email, name, password_hash, role) VALUES ($1,'Admin',$2,'admin')
             ON CONFLICT (email) DO NOTHING`, [ADMIN_EMAIL.toLowerCase(), await bcrypt.hash(ADMIN_PASSWORD, 10)]);
  }
  await initPush();
  const server = createServer(app);
  live.attach(server);
  await live.startMatch();
  const port = process.env.PORT || 3000;
  server.listen(port, '0.0.0.0', () => console.log(`Krikbuzz Live on :${port}`));
}
main().catch((e) => { console.error(e); process.exit(1); });
