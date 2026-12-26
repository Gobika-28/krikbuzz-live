// "Ask the match": the LLM may only pick an intent. Every number comes from stats().
import { stats, oversText, runRate } from './engine.js';

export const REFUSAL = 'I can only answer from the balls stored for this match, and this data does not answer that.';
export const INTENTS = ['score', 'top_scorer', 'top_bowler', 'run_rate', 'target', 'player', 'fours', 'sixes', 'extras', 'last_over'];
const OUT_OF_SCOPE = /\b(will|predict|career|world cup|ipl|last (year|season|match)|yesterday|tomorrow|weather|toss|strike ?rate|economy|average|(19|20)\d\d)\b/i;

export const findPlayer = (q, balls) =>
  [...new Set(balls.flatMap((b) => [b.batter, b.bowler]))].find((n) => new RegExp(`\\b${n}\\b`, 'i').test(q)) ?? null;

export const isOutOfScope = (q) => OUT_OF_SCOPE.test(q);

export function ruleIntent(q, balls) {
  const t = q.toLowerCase();
  if (/top (run[- ]?)?scorer|(most|highest) runs|highest scor/.test(t)) return 'top_scorer';
  if (/top (wicket|bowler)|most wickets|best bowler/.test(t)) return 'top_bowler';
  if (findPlayer(q, balls)) return 'player';
  if (/run ?rate/.test(t)) return 'run_rate';
  if (/target|need|chase|required/.test(t)) return 'target';
  if (/last over|previous over/.test(t)) return 'last_over';
  if (/\bfours?\b/.test(t)) return 'fours';
  if (/\bsix(es)?\b/.test(t)) return 'sixes';
  if (/extras|wides/.test(t)) return 'extras';
  if (/\bscore\b|how many (runs|wickets)|wickets (down|fallen)|how many overs/.test(t)) return 'score';
  return null;
}

export function answer(intent, question, balls) {
  if (!balls.length || !INTENTS.includes(intent)) return REFUSAL;
  const s = stats(balls);
  const last = balls.at(-1);
  const inn = s.innings[last.innings];
  const name = findPlayer(question, balls);
  const best = (list, key) => {
    const max = Math.max(...list.map((p) => p[key]));
    return { max, names: list.filter((p) => p[key] === max).map((p) => p.name).join(' and ') };
  };
  switch (intent) {
    case 'score':
      return `${inn.team} are ${inn.runs}/${inn.wickets} after ${oversText(inn.legal)} overs.`;
    case 'top_scorer': {
      const t = best(s.batters, 'runs');
      return `Top scorer in this match: ${t.names} with ${t.max} runs.`;
    }
    case 'top_bowler': {
      const t = best(s.bowlers, 'wickets');
      return t.max ? `Most wickets in this match: ${t.names} with ${t.max}.` : 'No wickets have fallen yet.';
    }
    case 'run_rate':
      return `${inn.team}'s current run rate is ${runRate(inn.runs, inn.legal)}.`;
    case 'target': {
      if (!inn.target) return 'This is the first innings, so there is no target yet.';
      const need = Math.max(inn.target - inn.runs, 0);
      return need ? `${inn.team} need ${need} more runs from ${120 - inn.legal} balls.` : `${inn.team} have reached the target of ${inn.target}.`;
    }
    case 'player': {
      if (!name) return REFUSAL;
      const bat = s.batters.find((p) => p.name === name);
      const bowl = s.bowlers.find((p) => p.name === name);
      return [
        bat && `${name} has ${bat.runs} runs from ${bat.balls} balls (${bat.fours} fours, ${bat.sixes} sixes).`,
        bowl && `${name} has bowled ${oversText(bowl.balls)} overs for ${bowl.runs} runs and ${bowl.wickets} wickets.`,
      ].filter(Boolean).join(' ');
    }
    case 'fours':
    case 'sixes': {
      const n = s.batters.reduce((a, p) => a + p[intent], 0);
      return `${n} ${intent} have been hit in this match.`;
    }
    case 'extras':
      return `${inn.team}'s innings has ${inn.extras} extras so far.`;
    case 'last_over': {
      const done = balls.filter((b) => b.innings === last.innings);
      const legalNow = inn.legal % 6 === 0 ? last.over : last.over - 1;
      if (legalNow < 1) return 'No over has been completed in this innings yet.';
      const runs = done.filter((b) => b.over === legalNow).reduce((a, b) => a + b.total, 0);
      return `Over ${legalNow} went for ${runs} runs.`;
    }
  }
  return REFUSAL;
}
