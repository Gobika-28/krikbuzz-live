# Krikbuzz Live

Real-time cricket match centre: live scoreboard, ball-by-ball feed, over predictions, leaderboard, moderated fan chat and "Ask the match". A simulator runs a demo match (`demo`) forever, one ball every 2.5 s.

**Stack:** React (Vite), Node + Express, `ws`, Postgres, any OpenAI-compatible LLM. One service serves the API, WebSocket and web app. Design notes: [ARCHITECTURE.md](ARCHITECTURE.md).

## Run locally
```bash
npm install
cp .env.example .env     # fill DATABASE_URL, JWT_SECRET, admin and LLM values
npm run build
npm run dev              # http://localhost:3000
```
UI development: run `npm run dev` and `npm run dev:client` in two terminals.

## Test
```bash
npm test                                             # unit tests
BASE_URL=http://localhost:3000 npm run test:contract # against a running server
BASE_URL=http://localhost:3000 npm run loadtest      # 50 WebSocket clients
```

## Deploy
Build command `npm install && npm run build`, start command `npm start`, health check `/api/health`. Set the variables from `.env.example` (not `PORT`). For more than one instance, set `REDIS_URL` on all of them; without it, run exactly one.

## Behaviour worth knowing
- Free LLM tiers have small daily quotas. When one is used up, new balls keep their template line.
- Predictions are open only for the next over that has not started. 10 points for the right range, 3 for the adjacent one.
- Without an LLM key (or when it fails) commentary uses templates, moderation uses a word list and questions use keyword matching.
- The newest ~5000 balls are kept; `since` older than that returns what is retained.

## Not done
Nothing from the brief is left out. Limits: AI features depend on the LLM quota; wicket push needs HTTPS (or localhost) and, on iPhone, the app added to the home screen.
