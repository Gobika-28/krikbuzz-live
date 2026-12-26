# Architecture

```
React client ──HTTP──▶ Express API ──▶ Postgres (users, balls, predictions, chat)
      ▲                    │
      └──── WebSocket ◀── hub ◀── simulator (engine.js) ──▶ LLM (side loop)
```

| File | Job |
|---|---|
| server/engine.js | Pure cricket rules: next ball, score, over locking, points |
| server/live.js | Match timer, store then broadcast, replay, scoring, AI loop |
| server/index.js | REST API, auth, roles, rate limits |
| server/answer.js | Question to intent; answers computed from stored balls |
| server/ai.js | LLM calls with timeouts and fallbacks |

## Missed balls on reconnect
Every ball has an increasing `seq` and is stored before it is sent. The client remembers the last `seq` and reconnects with `since=<seq>`. The server adds the socket to the hub in buffering mode, reads `seq > since` from Postgres, sends those, then flushes the buffer, skipping anything already sent. Joining before reading means there is no gap; the `seq` check means no duplicates.

## Stopping the AI from inventing stats
- **Ask:** the LLM only picks one label from a fixed list. Code computes the answer from stored balls and fills a sentence. No LLM text reaches the user. Unknown or out-of-scope questions are refused.
- **Commentary:** the model gets one ball's fields only. A line containing a number not in those fields is discarded. This check does not catch every possible false wording; that is the known limit.
- **Summary:** same number check, with a plain fallback.

## The live feed never waits for AI
A ball goes out at once with template commentary. A separate loop sends recent balls to the LLM in one batch about every 15 s (only while someone is watching, to stay inside free-tier quotas) and pushes `commentary` updates.

## Locking predictions
Match state advances in memory before the ball is written to the database, in Node's single thread. A request either passes the check before the over starts or is rejected. The primary key (match, user, cycle, innings, over) prevents double predictions.

## Scaling out (Redis)
With `REDIS_URL`, one instance holds a short lease and runs the simulator. Every message is published to Redis and each instance sends it to its own sockets. If the leader dies, another takes over within about 10 s and rebuilds the match from Postgres. A subscriber that reconnects closes its sockets so fans replay what they missed. The chat rate limit moves to Redis; login and ask limits stay per instance.

## Wicket alerts
Web Push with VAPID keys stored in Postgres. Only known browser push hosts are accepted.

## What breaks first at 100,000 fans
1. **One Node process** holding every socket and sending each ball 100,000 times: CPU and outbound bandwidth. Fix: several WebSocket nodes behind a load balancer, one simulator publishing to Redis pub/sub.
2. **Reconnect storms** all querying Postgres. Fix: keep recent balls in Redis or memory, add jittered backoff (the client already does).
3. **In-memory rate limits and match state** are per process. Fix: move them to Redis.
4. **HTTP refreshes of match state and leaderboard** on every ball/over. Fix: push them over the socket and cache.
5. **Chat fan-out and moderation calls** grow fast. Fix: batch chat, sample, queue moderation.
