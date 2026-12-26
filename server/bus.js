// Optional Redis layer (set REDIS_URL) so several instances can serve the same match.
import Redis from 'ioredis';
import { randomUUID } from 'node:crypto';

const url = process.env.REDIS_URL;
const me = randomUUID();
export const redis = url ? new Redis(url, { maxRetriesPerRequest: 2 }) : null;
redis?.on('error', (e) => console.warn('redis', e.message));

export const publish = (channel, data) =>
  redis?.publish(channel, JSON.stringify({ from: me, data })).catch((e) => console.warn('publish failed', e.message));

// Calls handler for messages from OTHER instances. onGap runs when some may have been missed.
export async function subscribe(handlers, onGap) {
  if (!redis) return;
  const sub = redis.duplicate({ maxRetriesPerRequest: null });
  sub.on('error', () => {});
  sub.on('message', (channel, text) => {
    const { from, data } = JSON.parse(text);
    if (from !== me) handlers[channel]?.(data);
  });
  await sub.subscribe(...Object.keys(handlers));
  sub.on('ready', onGap); // fires again only after a reconnect
}

// Exactly one instance (the leader) runs the ball simulator. The lease expires if it dies.
export async function isLeader() {
  if (!redis) return true;
  try {
    const held = await redis.eval(
      "if redis.call('get',KEYS[1])==ARGV[1] then return redis.call('pexpire',KEYS[1],ARGV[2]) end return redis.call('set',KEYS[1],ARGV[1],'NX','PX',ARGV[2]) and 1 or 0",
      1, 'kb:leader', me, 8000);
    return held === 1;
  } catch { return false; }
}
