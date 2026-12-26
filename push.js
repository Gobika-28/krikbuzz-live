// Web Push alerts for wickets. VAPID keys are created once and kept in the database.
import * as webpush from 'web-push';
import { q } from './db.js';

let publicKey;
export async function initPush() {
  const fresh = webpush.generateVAPIDKeys();
  await q('INSERT INTO settings (key, value) VALUES ($1,$2) ON CONFLICT DO NOTHING', ['vapid', fresh]);
  const [{ value }] = await q(`SELECT value FROM settings WHERE key='vapid'`);
  publicKey = value.publicKey;
  webpush.setVapidDetails(`mailto:${process.env.ADMIN_EMAIL || 'admin@example.com'}`, value.publicKey, value.privateKey);
}
export const vapidKey = () => publicKey;

// Only real browser push services, so nobody can make the server call an arbitrary URL.
const HOSTS = /(^|\.)(fcm\.googleapis\.com|push\.services\.mozilla\.com|push\.apple\.com|notify\.windows\.com)$/;
export function validSubscription(s) {
  try {
    const u = new URL(s.endpoint);
    return u.protocol === 'https:' && HOSTS.test(u.hostname) && typeof s.keys?.p256dh === 'string' && typeof s.keys?.auth === 'string';
  } catch { return false; }
}

export const wicketMessage = (b) => ({
  title: `WICKET! ${b.team} ${b.score.runs}/${b.score.wickets}`,
  body: `${b.batter} is out, bowled by ${b.bowler} (${b.score.overs} ov)`,
});

export async function notifyWicket(ball) {
  const rows = await q('SELECT endpoint, data FROM subscriptions');
  const payload = JSON.stringify(wicketMessage(ball));
  await Promise.allSettled(rows.map((r) =>
    webpush.sendNotification(r.data, payload, { TTL: 60, timeout: 5000 }).catch(async (e) => {
      if (e.statusCode === 404 || e.statusCode === 410) await q('DELETE FROM subscriptions WHERE endpoint=$1', [r.endpoint]);
    })));
}
