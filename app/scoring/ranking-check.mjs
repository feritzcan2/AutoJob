// @ts-check
import {autoApplyThreshold} from './thresholds.mjs';

// A rubric written one criterion per line, each ending in its weight
// ("Hands-on clinical ICU experience: 35"), plus an optional cap line
// ("Cap: if <core requirement> is not met, the total score is at most 60.").
const CAP = /^\W*cap\b.*?\bat most\s+(\d{1,3})\b/i;
const WEIGHT = /[:=–—-]\s*(\d{1,3})\s*%?\s*(?:points?|pts)?\.?\s*$/i;

export function parseRanking(text) {
  const lines = String(text ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const caps = lines.map((line) => line.match(CAP)).filter(Boolean),
    weights = lines
      .filter((line) => !CAP.test(line))
      .map((line) => ({line, match: line.match(WEIGHT)}))
      .filter(({match}) => match)
      .map(({line, match}) => ({
        label: line
          .slice(0, match.index)
          .replace(/^[-*•\d.)\s]+/, '')
          .trim(),
        weight: Number(match[1]),
      }));
  return {
    weights,
    cap: caps.length ? Math.min(...caps.map((m) => Number(m[1]))) : null,
  };
}

// The setup agent's rubric must not let a record that entirely misses the
// heaviest criterion (the core of the target: the profession, specialization or
// must-have feature) qualify for automatic actions on its other criteria alone.
// The check is structural, so it holds for every template and profession.
// Single-line or unweighted rubrics are left to the agent.
export function rankingProblem(criteria) {
  const {weights, cap} = parseRanking(criteria?.ranking);
  if (weights.length < 2) return null;
  const total = weights.reduce((sum, w) => sum + w.weight, 0);
  if (total !== 100)
    return `The weights in criteria.ranking add up to ${total}; write one criterion per line ending in its weight, adding up to exactly 100.`;
  const top = weights.reduce((a, b) => (b.weight > a.weight ? b : a)),
    threshold = autoApplyThreshold(criteria),
    ceiling = Math.min(100 - top.weight, cap ?? 100);
  if (ceiling < threshold) return null;
  return `With this criteria.ranking a record that entirely misses the heaviest criterion ("${top.label}", ${top.weight}) can still score ${ceiling}, which reaches the minimum score for automatic action (${threshold}). Make the heaviest line the core requirement of the target on its own (the main profession, specialization, qualification or must-have feature), with adjacent or transferable skills in separate lines, and give it partial credit only when it is one of several accepted options. Then either raise score_threshold above ${ceiling}, or add a line "Cap: if <the core requirement> is not met, the total score is at most N." with N below ${threshold}.`;
}
