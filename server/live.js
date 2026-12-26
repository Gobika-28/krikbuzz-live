// The demo match loop and the WebSocket hub.
import { WebSocketServer, WebSocket } from 'ws';
import { q } from './db.js';
import { newState, nextBall, advance, overEnded, templateCommentary, points, stats, oversText } from './engine.js';
import { commentate, summarise, aiEnabled } from './ai.js';
import { redis, publish, subscribe, isLeader } from './bus.js';
import { notifyWicket } from './push.js';

export const MATCH_ID = 'demo';
const INTERVAL = Math.min(Number(process.env.BALL_INTERVAL_MS) || 2500, 3000);
const KEEP_BALLS = 5000; // older balls are pruned so a free database does not fill up

export let state = newState();
let seq = 0;
let queue = Promise.resolve(); // serialises ticks: the timer and /simulate never overlap
let pending = []; // balls waiting for AI commentary
const clients = new Set();

export const ballsSince = async (since) =>
  (await q('SELECT data FROM balls WHERE match_id=$1 AND seq>$2 ORDER BY seq', [MATCH_ID, since])).map((r) => r.data);

export const cycleBalls = async (cycle = state.cycle) =>
  (await q('SELECT data FROM balls WHERE match_id=$1 AND cycle=$2 ORDER BY seq', [MATCH_ID, cycle])).map((r) => r.data);

export function broadcast(message) {
  deliver(message);
  publish('kb:live', message); // other instances deliver it to their own fans
}

function deliver(message) {
  const text = JSON.stringify(message);
  for (const c of clients) {
    if (c.buffer) c.buffer.push(message);
    else if (c.ws.readyState === WebSocket.OPEN) c.ws.send(text);
  }
}

// Join first (buffering live messages), then replay from the DB, then flush: no gap, no reorder.
async function join(ws, since) {
  const client = { ws, buffer: [] };
  clients.add(client);
  ws.on('close', () => clients.delete(client));
  let last = since;
  const send = (m) => {
    if (m.type === 'ball') {
      if (m.seq <= last) return;
      last = m.seq;
    }
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m));
  };
  try {
    (await ballsSince(since)).forEach(send);
    client.buffer.forEach(send);
    client.buffer = null;
  } catch (e) {
    console.error('replay failed', e.message);
    ws.close(1011);
  }
}

export function attach(server) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname !== '/ws' || url.searchParams.get('matchId') !== MATCH_ID) return socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.isAlive = true;
      ws.on('pong', () => (ws.isAlive = true));
      ws.on('error', () => {});
      join(ws, Math.max(0, parseInt(url.searchParams.get('since'), 10) || 0));
    });
  });
  setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) { ws.terminate(); continue; }
      ws.isAlive = false;
      ws.ping();
    }
  }, 30000);
}

async function scoreOver(ball) {
  const rows = await q('SELECT data FROM balls WHERE match_id=$1 AND cycle=$2 AND innings=$3 AND over_no=$4',
    [MATCH_ID, ball.cycle, ball.innings, ball.over]);
  const runs = rows.reduce((a, r) => a + r.data.total, 0);
  const open = await q('SELECT user_id, bucket FROM predictions WHERE match_id=$1 AND cycle=$2 AND innings=$3 AND over_no=$4',
    [MATCH_ID, ball.cycle, ball.innings, ball.over]);
  for (const p of open) {
    await q('UPDATE predictions SET points=$1 WHERE match_id=$2 AND user_id=$3 AND cycle=$4 AND innings=$5 AND over_no=$6',
      [points(p.bucket, runs), MATCH_ID, p.user_id, ball.cycle, ball.innings, ball.over]);
  }
  broadcast({ type: 'over', innings: ball.innings, over: ball.over, runs });
}

export let summary = null;
async function summariseInnings(ball) {
  const s = stats((await cycleBalls(ball.cycle)).filter((b) => b.innings === ball.innings));
  const inn = s.innings[ball.innings];
  const bat = [...s.batters].sort((a, b) => b.runs - a.runs)[0];
  const bowl = [...s.bowlers].sort((a, b) => b.wickets - a.wickets)[0];
  const highlights = [
    `${inn.team} made ${inn.runs}/${inn.wickets} in ${oversText(inn.legal)} overs`,
    `${bat.name} top scored with ${bat.runs}`,
    `${bowl.name} took ${bowl.wickets} wickets`,
  ];
  const text = (await summarise(ball.innings, highlights)) ?? `${highlights[0]}.`;
  summary = { type: 'summary', innings: ball.innings, text, highlights };
  broadcast(summary);
}

async function tick() {
  if (!leading) return null;
  const ball = nextBall(state);
  Object.assign(ball, { type: 'ball', matchId: MATCH_ID, seq: seq + 1, ts: Date.now() });
  ball.commentary = templateCommentary(ball);
  const next = advance(state, ball);
  const before = state;
  state = next; // lock predictions before any await
  try {
    await q('INSERT INTO balls (match_id, seq, cycle, innings, over_no, data) VALUES ($1,$2,$3,$4,$5,$6)',
      [MATCH_ID, ball.seq, ball.cycle, ball.innings, ball.over, ball]);
  } catch (e) {
    state = before;
    throw e;
  }
  seq = ball.seq;
  broadcast(ball); // stored first, then sent
  if (aiEnabled && (await watched())) pending = [...pending, ball].slice(-20);
  if (ball.wicket) notifyWicket(ball).catch((e) => console.warn('push', e.message));
  if (overEnded(ball, next)) await scoreOver(ball);
  if (next.done) summariseInnings(ball).catch((e) => console.error('summary', e.message));
  if (seq % 500 === 0) await q('DELETE FROM balls WHERE match_id=$1 AND seq<=$2', [MATCH_ID, seq - KEEP_BALLS]);
  return ball;
}

export const step = () => {
  const result = queue.then(tick);
  queue = result.catch(() => {});
  return result;
};

// With Redis, fans may be connected to another instance.
async function watched() {
  if (process.env.AI_ALWAYS === 'true' || clients.size) return true;
  return redis ? Boolean(await redis.exists('kb:viewers').catch(() => 0)) : false;
}

// Runs on its own timer so a slow LLM never delays a ball. A failed ball is retried once.
const retried = new Set();
async function commentaryLoop() {
  const batch = pending.splice(0, 10);
  if (batch.length) {
    const lines = await commentate(batch).catch(() => []);
    for (const c of lines) {
      await q(`UPDATE balls SET data = jsonb_set(data, '{commentary}', to_jsonb($1::text)) || '{"ai":true}' WHERE match_id=$2 AND seq=$3`,
        [c.text, MATCH_ID, c.seq]).catch(() => {});
      broadcast({ type: 'commentary', seq: c.seq, text: c.text });
    }
    const missed = batch.filter((b) => !lines.some((c) => c.seq === b.seq) && !retried.has(b.seq));
    missed.forEach((b) => retried.add(b.seq));
    pending = [...missed, ...pending].slice(-20);
    if (retried.size > 500) retried.clear();
  }
  setTimeout(commentaryLoop, Number(process.env.COMMENTARY_MS) || 15000);
}

let leading = false;
async function restore() {
  // rebuild the match from stored balls (after a restart or a leader change)
  const [row] = await q('SELECT seq, cycle FROM balls WHERE match_id=$1 ORDER BY seq DESC LIMIT 1', [MATCH_ID]);
  if (!row) return;
  seq = row.seq;
  state = (await cycleBalls(row.cycle)).reduce(advance, newState(row.cycle));
}

export async function startMatch() {
  await restore();
  await subscribe({
    'kb:live': (m) => {
      if (m.type === 'ball' && !leading) { state = advance(state, m); seq = m.seq; }
      if (m.type === 'summary') summary = m;
      deliver(m);
    },
    'kb:simulate': async (count) => {
      for (let i = 0; i < count && leading; i++) await step().catch(() => {});
    },
  }, () => {
    for (const c of clients) c.ws.close(1012); // fans reconnect with since=<seq> and catch up
    if (!leading) restore().catch(() => {});
  });
  if (redis) setInterval(() => clients.size && redis.set('kb:viewers', 1, 'PX', 30000).catch(() => {}), 5000);
  const loop = async () => {
    const started = Date.now();
    try {
      const now = await isLeader();
      if (now && !leading) await restore();
      leading = now;
      if (leading) await step();
    } catch (e) { console.error('tick failed', e.message); }
    setTimeout(loop, Math.max(0, INTERVAL - (Date.now() - started)));
  };
  loop();
  commentaryLoop();
}

export const isLeading = () => leading;
