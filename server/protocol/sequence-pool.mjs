// Laboratory design without fixed sequences (Config.sequencePool): every participant gets two different PRs, one in each of the two
// modes. A combination is (PR of session 1, mode of session 1, PR of session 2, mode of session 2); with 10 PRs and 2 modes there are
// 10 x 9 x 2 = 180. None is used a second time before all of them have been used. Pure: no database here.
import { randomInt } from 'node:crypto';

export const hasPool = (cfg) => Array.isArray(cfg?.sequencePool?.prConfigIds) && cfg.sequencePool.prConfigIds.length >= 2
  && Array.isArray(cfg.sequencePool.modes) && cfg.sequencePool.modes.length === 2;

export function allCombos({ prConfigIds, modes }) {
  const out = [];
  for (const pr1 of prConfigIds) {
    for (const pr2 of prConfigIds) {
      if (pr1 === pr2) continue;
      for (const [mode1, mode2] of [modes, [modes[1], modes[0]]]) out.push({ pr1, mode1, pr2, mode2 });
    }
  }
  return out;
}

const keyOf = (c) => `${c.pr1}:${c.mode1}|${c.pr2}:${c.mode2}`;

/**
 * The next combination: among the least used ones (so nothing repeats while an unused one is left), the one whose PRs have been seen
 * least, then whose PR was least often in this very place (session number + mode), then a random one.
 * @param pool { prConfigIds, modes }
 * @param used combinations already given out ([{ pr1, mode1, pr2, mode2 }])
 */
export function pickCombo(pool, used, random = (n) => randomInt(n)) {
  const uses = new Map(); // combination -> times given
  const seen = new Map(); // PR -> times given
  const cell = new Map(); // PR in session i with mode m -> times given
  const bump = (m, k) => m.set(k, (m.get(k) ?? 0) + 1);
  for (const c of used) {
    bump(uses, keyOf(c));
    bump(seen, c.pr1);
    bump(seen, c.pr2);
    bump(cell, `1:${c.pr1}:${c.mode1}`);
    bump(cell, `2:${c.pr2}:${c.mode2}`);
  }
  const scored = allCombos(pool).map((c) => ({
    c,
    score: [
      uses.get(keyOf(c)) ?? 0,
      Math.max(seen.get(c.pr1) ?? 0, seen.get(c.pr2) ?? 0),
      (seen.get(c.pr1) ?? 0) + (seen.get(c.pr2) ?? 0),
      Math.max(cell.get(`1:${c.pr1}:${c.mode1}`) ?? 0, cell.get(`2:${c.pr2}:${c.mode2}`) ?? 0),
      (cell.get(`1:${c.pr1}:${c.mode1}`) ?? 0) + (cell.get(`2:${c.pr2}:${c.mode2}`) ?? 0),
    ],
  }));
  const compare = (a, b) => a.score.reduce((d, v, i) => d || v - b.score[i], 0);
  const best = scored.reduce((m, x) => (compare(x, m) < 0 ? x : m));
  const candidates = scored.filter((x) => compare(x, best) === 0);
  return candidates[random(candidates.length)].c;
}
