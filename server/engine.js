// Pure cricket logic: no database, no network. Everything here is unit tested.
export const TEAMS = [
  { name: 'Chennai Chargers', players: ['Arun', 'Vikram', 'Sanjay', 'Karthik', 'Imran', 'Rahul', 'Dinesh', 'Manoj', 'Suresh', 'Naveen', 'Ashwin'] },
  { name: 'Mumbai Mariners', players: ['Rohan', 'Aditya', 'Nikhil', 'Farhan', 'Kunal', 'Sameer', 'Tejas', 'Yash', 'Harsh', 'Pranav', 'Zaid'] },
];
export const MAX_OVERS = 20;

const newInnings = (innings, target = null) => ({
  innings, target, runs: 0, wickets: 0, legal: 0,
  striker: 0, nonStriker: 1, nextBatter: 2, done: false,
});

export const newState = (cycle = 1) => ({ cycle, ...newInnings(1) });

export const oversText = (legal) => `${Math.floor(legal / 6)}.${legal % 6}`;
export const runRate = (runs, legal) => (legal ? Number(((runs * 6) / legal).toFixed(2)) : 0);

// The state the next delivery will be bowled from (handles innings and match rollover).
function ready(state) {
  if (!state.done) return state;
  if (state.innings === 1) return { cycle: state.cycle, ...newInnings(2, state.runs + 1) };
  return newState(state.cycle + 1);
}

export function applyBall(prev, ball) {
  const s = { ...ready(prev) };
  s.runs += ball.total;
  if (ball.legal) s.legal += 1;
  if (ball.wicket) {
    s.wickets += 1;
    s.striker = s.nextBatter;
    s.nextBatter += 1;
  } else if (ball.runs % 2 === 1) {
    [s.striker, s.nonStriker] = [s.nonStriker, s.striker];
  }
  if (ball.legal && s.legal % 6 === 0) [s.striker, s.nonStriker] = [s.nonStriker, s.striker];
  s.done = s.wickets >= 10 || s.legal >= MAX_OVERS * 6 || (s.target !== null && s.runs >= s.target);
  return s;
}

export function nextBall(prev, rng = Math.random) {
  const s = ready(prev);
  const batting = TEAMS[s.innings - 1];
  const bowling = TEAMS[2 - s.innings];
  const over = Math.floor(s.legal / 6) + 1;
  const ball = {
    cycle: s.cycle, innings: s.innings, over, ball: (s.legal % 6) + 1,
    batter: batting.players[s.striker], bowler: bowling.players[10 - ((over - 1) % 5)],
    team: batting.name, runs: 0, extras: 0, extraType: null, legal: true, wicket: false,
  };
  const r = rng();
  if (r < 0.04) Object.assign(ball, { extras: 1, extraType: rng() < 0.75 ? 'wide' : 'no-ball', legal: false });
  else if (r < 0.09) ball.wicket = true;
  else {
    const x = rng();
    ball.runs = x < 0.34 ? 0 : x < 0.68 ? 1 : x < 0.78 ? 2 : x < 0.80 ? 3 : x < 0.93 ? 4 : 6;
  }
  ball.total = ball.runs + ball.extras;
  const after = applyBall(prev, ball);
  ball.score = {
    runs: after.runs, wickets: after.wickets, overs: oversText(after.legal),
    runRate: runRate(after.runs, after.legal), target: after.target, inningsOver: after.done,
  };
  return ball;
}

// The next over that has not started yet: the only one open for predictions.
export function nextOver(s) {
  if (s.done) return s.innings === 1 ? { cycle: s.cycle, innings: 2, over: 1 } : { cycle: s.cycle + 1, innings: 1, over: 1 };
  if (s.legal === 0 && !s.started) return { cycle: s.cycle, innings: s.innings, over: 1 };
  const current = s.started ? Math.floor(s.legal / 6) + 1 : s.legal / 6;
  if (current < MAX_OVERS) return { cycle: s.cycle, innings: s.innings, over: current + 1 };
  return s.innings === 1 ? { cycle: s.cycle, innings: 2, over: 1 } : { cycle: s.cycle + 1, innings: 1, over: 1 };
}

// `started` is true while an over is in progress (including a wide as its first delivery).
export function advance(prev, ball) {
  const s = applyBall(prev, ball);
  s.started = !(ball.legal && s.legal % 6 === 0) && !s.done;
  return s;
}

export const overEnded = (ball, state) => state.done || (ball.legal && state.legal % 6 === 0);

export const BUCKETS = ['0-5', '6-10', '11+'];
export const bucketOf = (runs) => (runs <= 5 ? '0-5' : runs <= 10 ? '6-10' : '11+');
export function points(predicted, runs) {
  const diff = Math.abs(BUCKETS.indexOf(predicted) - BUCKETS.indexOf(bucketOf(runs)));
  return diff === 0 ? 10 : diff === 1 ? 3 : 0;
}

export function templateCommentary(b) {
  const who = `${b.bowler} to ${b.batter}`;
  if (b.wicket) return `${who}: OUT! ${b.batter} has to walk back.`;
  if (b.extraType) return `${who}: ${b.extraType}, an extra run.`;
  if (b.runs === 6) return `${who}: SIX! That is out of here.`;
  if (b.runs === 4) return `${who}: FOUR! Races to the rope.`;
  if (b.runs === 0) return `${who}: dot ball, well bowled.`;
  return `${who}: ${b.runs} run${b.runs > 1 ? 's' : ''}.`;
}

// Scorecard for one match cycle, computed only from stored balls.
export function stats(balls) {
  const batters = {}, bowlers = {}, innings = {};
  for (const b of balls) {
    const bat = (batters[b.batter] ??= { name: b.batter, team: b.team, runs: 0, balls: 0, fours: 0, sixes: 0 });
    const bowl = (bowlers[b.bowler] ??= { name: b.bowler, runs: 0, balls: 0, wickets: 0 });
    bat.runs += b.runs;
    if (b.extraType !== 'wide') bat.balls += 1;
    if (b.runs === 4) bat.fours += 1;
    if (b.runs === 6) bat.sixes += 1;
    bowl.runs += b.total;
    if (b.legal) bowl.balls += 1;
    if (b.wicket) bowl.wickets += 1;
    const inn = (innings[b.innings] ??= { team: b.team, runs: 0, wickets: 0, legal: 0, extras: 0, target: b.score.target });
    inn.runs += b.total;
    inn.extras += b.extras;
    if (b.legal) inn.legal += 1;
    if (b.wicket) inn.wickets += 1;
  }
  return { batters: Object.values(batters), bowlers: Object.values(bowlers), innings };
}
