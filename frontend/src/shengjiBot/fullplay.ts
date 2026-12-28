/**
 * Full play-phase application with throw resolution and round-end scoring —
 * an exact TypeScript port of shengji_bot/engine/game.pyx's level_delta,
 * apply_play, _put_down, _objection, _fail_throw, _end_trick (with _sort_play)
 * and _finish, plus agent.pyx's outcome, from
 * https://github.com/cosmaticdev/Shengji-Bot at the format-5 revision.
 *
 * Unlike round.ts's applyPlayPublic — which takes the cards that actually
 * counted from an authoritative server state — applyFullPlay takes the cards
 * the seat to act OFFERS and resolves failed throws itself, exactly as the
 * engine does with full knowledge of every hand: a multi-unit lead that
 * somebody can beat collapses to the beatable unit, the rest is taken back
 * and marked known. endTrickFull and finishRound then score the round,
 * including the friend reveals of finding friends, the rank-jack fall and
 * the kitty bonus.
 *
 * The engine is built with Cython's cdivision=True, so every integer division
 * below truncates toward zero (Math.trunc), which matters for negative point
 * totals after throw-penalty fines.
 */

import {
  NCARD,
  RAINBOW,
  SMALL_JOKER,
  Trump,
  cardPoints,
  formatFromPlay,
  beats,
  setWinner,
  emptyFormat,
  beatable,
} from "./rules";
import { Scale } from "./house";
import { RoundView, applyPlayTrackers, attackPoints } from "./round";

/** game.pyx's MOST: the level delta is clamped to this at the round's end. */
const MOST = 100;

/**
 * Port of game.pyx's level_delta: levels won by the defenders from the
 * attackers' points (zero or less once the attackers take over). `uncapped`
 * is the house's uncapped rule — the engine stores it on the Scale, but the
 * TS Scale (house.ts) keeps it on HouseRules, so it is passed separately.
 * All divisions are C integer divisions (cdivision=True): they truncate
 * toward zero, which differs from Math.floor when the numerator is negative
 * (points above S.free, or negative points after fines).
 */
export function levelDelta(
  S: Scale,
  uncapped: boolean,
  points: number,
): number {
  const turnover = Math.trunc(S.need / S.step);
  let levels: number;
  if (points >= S.need) {
    levels = points < S.free ? 0 : Math.trunc((S.free - points) / S.step) - 1;
  } else if (points >= S.step || S.even !== 0) {
    levels =
      points >= 0
        ? turnover - Math.trunc(points / S.step)
        : turnover + Math.trunc((S.step - 1 - points) / S.step);
  } else if (points >= 5) {
    levels = turnover;
  } else {
    // Nothing, or less than that after fines.
    levels = turnover + 1 + Math.trunc((4 - points) / S.step);
  }
  return uncapped ? levels : Math.max(-3, Math.min(3, levels));
}

/**
 * Port of game.pyx's _objection: the unit of the lead that somebody can
 * beat, or -1. Seats are checked in playing order from the leader's left;
 * only cards of the led suit can object (rules.ts's beatable).
 */
function objection(R: RoundView): number {
  for (let k = 1; k < R.n; k++) {
    const i = beatable(R.T, R.hand[(R.leader + k) % R.n], R.lead);
    if (i >= 0) return i;
  }
  return -1;
}

/**
 * Port of game.pyx's _fail_throw: a failed throw leads only unit `i` of
 * R.lead; everyone saw the rest. Marks the offered cards known to the leader
 * (max with their per-card counts), records how many cards were thrown away,
 * assesses the throw-penalty fine, collapses R.lead to the kept unit and
 * returns the kept cards (which replace the offered ones everywhere downstream,
 * as the engine's `p[0] = kept` does).
 */
export function failThrow(R: RoundView, cards: number[], i: number): number[] {
  const shown = new Uint8Array(NCARD);
  for (const c of cards) shown[c] += 1;
  for (let j = 0; j < NCARD; j++) {
    R.known[R.leader][j] = Math.max(R.known[R.leader][j], shown[j]);
  }
  const kept: number[] = [];
  const u = R.lead.u[i];
  if (R.lead.suit === RAINBOW) {
    for (const c of cards) {
      if (c % 13 === u.c[0] % 13) kept.push(c);
    }
  } else {
    for (let j = 0; j < u.len; j++) {
      for (let w = 0; w < u.w; w++) kept.push(u.c[j]);
    }
  }
  R.thrown = cards.length - kept.length;
  if (R.H.throw_penalty) R.fines[R.leader] += 10;
  // The engine copies the unit struct into slot 0; copy it here too.
  R.lead.u = [{ w: u.w, len: u.len, c: u.c.slice() }];
  R.lead.nu = 1;
  R.lead.size = kept.length;
  return kept;
}

/**
 * Port of game.pyx's _put_down: apply_play once R.lead is set and it is known
 * which unit of a throw fails, if any. `cards` are the cards the seat to act
 * offered; on a failed lead they are replaced by the kept unit's cards.
 */
function putDown(R: RoundView, cards: number[], failed: number): void {
  const seat = R.turn;
  let p = cards;
  if (R.played === 0) {
    R.thrown = 0;
    if (failed >= 0) p = failThrow(R, cards, failed);
    setWinner(R.lead, p, R.win);
    R.winner = seat;
  } else {
    const out = emptyFormat();
    if (beats(R.T, R.lead, R.win, p, out)) {
      R.win = out;
      R.winner = seat;
    }
  }
  // The seen/by/known updates and _note_follow (follows only, gated on
  // isLead inside applyPlayTrackers), exactly as _put_down + _note_follow.
  applyPlayTrackers(R, R.lead, seat, p, R.played === 0);
  for (const c of p) {
    R.hand[seat][c] -= 1;
    R.tpts += cardPoints(c);
  }
  R.hn[seat] -= p.length;
  R.plays[seat] = p.slice();
  R.played += 1;
  if (R.played === R.n) {
    endTrickFull(R);
  } else {
    R.turn = (seat + 1) % R.n;
  }
}

/**
 * Port of game.pyx's apply_play: play cards for the seat to act (R.turn).
 * The play must already be known to be legal. A lead sets the trick's format
 * and resolves objections; a follow only tries to beat the current winner.
 */
export function applyFullPlay(R: RoundView, cards: number[]): void {
  if (R.played === 0) {
    formatFromPlay(R.T, cards, R.lead);
    putDown(R, cards, R.lead.nu > 1 ? objection(R) : -1);
  } else {
    putDown(R, cards, -1);
  }
}

/**
 * Port of game.pyx's _sort_play: insertion sort by the reference's order of
 * all cards, ascending. Used on a COPY of a play (the engine sorts a local
 * Play struct), so the stored play is never reordered.
 */
function sortPlay(T: Trump, cards: number[]): number[] {
  const p = cards.slice();
  for (let i = 1; i < p.length; i++) {
    const c = p[i];
    let j = i;
    while (j > 0 && T.orderAll[p[j - 1]] > T.orderAll[c]) {
      p[j] = p[j - 1];
      j -= 1;
    }
    p[j] = c;
  }
  return p;
}

/**
 * Port of game.pyx's _end_trick, with the parts round.ts's private endTrick
 * deliberately omits: the single_join handling in the friend-reveal scan
 * (a multi-card play is scanned in the reference's card order, and a friend
 * card played by a seat already on the defending team does not count), the
 * rank-jack record and the trick counter. When the round ends it calls
 * finishRound and leaves the completed trick on the table, as the engine
 * does; otherwise the table is cleared for the next trick. The engine leaves
 * the plays and the lead/win formats stale but unread (played is 0, and the
 * encoders gate every lead/win read on played > 0), while this port clears
 * them so a RoundView rebuilt from a flat state compares equal.
 */
export function endTrickFull(R: RoundView): void {
  if (R.ff) {
    for (let k = 0; k < R.n; k++) {
      const s = (R.leader + k) % R.n;
      let p = R.plays[s];
      if (R.H.single_join && p.length > 1) {
        // The first friend card to count makes the others void.
        p = sortPlay(R.T, p);
      }
      for (const c of p) {
        for (let f = 0; f < R.nf; f++) {
          if (R.fcard[f] !== c) continue;
          if (R.fskip[f]) {
            R.fskip[f] -= 1;
          } else if (R.fseat[f] < 0 && !(R.H.single_join && R.team[s] === 1)) {
            R.fseat[f] = s;
            R.team[s] = 1;
          }
        }
      }
    }
    let openCalls = 0;
    for (let f = 0; f < R.nf; f++) if (R.fseat[f] < 0) openCalls += 1;
    if (openCalls === 0 || R.hn[R.leader] === 0) {
      for (let s = 0; s < R.n; s++) {
        if (R.team[s] < 0) R.team[s] = 0;
      }
    }
  }
  const p = R.plays[R.winner];
  R.jack =
    p.length === 1 && p[0] < SMALL_JOKER && p[0] % 13 === 9 ? 1 + R.winner : 0;
  R.pts[R.winner] += R.tpts;
  R.tricks += 1;
  if (R.hn[R.leader] === 0) {
    finishRound(R);
    return;
  }
  R.leader = R.winner;
  R.turn = R.winner;
  R.played = 0;
  R.tpts = 0;
  R.lead = emptyFormat();
  R.win = emptyFormat();
  R.plays = R.plays.map(() => []);
}

/**
 * Port of game.pyx's _finish: score the round once the last trick is over.
 * The attackers' points come from attackPoints; if the attackers won the
 * last trick (and the round was not finished early) the kitty points are
 * added, multiplied by 2^big with the power rule or 2*big without it, where
 * big is the largest unit of the last lead. delta is levelDelta clamped to
 * +/-MOST; defended, fallen (the rank-jack rule) and the finding-friends
 * bonus level follow.
 */
export function finishRound(R: RoundView): void {
  R.att = attackPoints(R);
  if (R.team[R.winner] === 0 && !R.early) {
    let k = 0;
    for (let c = 0; c < NCARD; c++) k += R.kitty[c] * cardPoints(c);
    let big = 0;
    for (let i = 0; i < R.lead.nu; i++) {
      big = Math.max(big, R.lead.u[i].w * R.lead.u[i].len);
    }
    R.bonus = k * (R.H.power ? Math.pow(2, Math.min(big, 20)) : 2 * big);
    R.att += R.bonus;
  }
  R.delta = Math.max(
    -MOST,
    Math.min(MOST, levelDelta(R.S, R.H.uncapped, R.att)),
  );
  R.defended = R.att < R.S.need;
  // Rank jack: the attackers won the last trick with a single jack.
  R.fallen =
    R.H.jacks && R.rank === 9 && R.jack !== 0 && R.team[R.jack - 1] === 0;
  if (R.H.bonus && R.ff && R.defended) {
    let k = 0;
    for (let i = 0; i < R.n; i++) if (R.team[i] === 1) k += 1;
    if (k < R.nf + 1) R.delta += 1;
  }
  R.phase = "done";
}

/**
 * Port of agent.pyx's outcome: (win, levels / 3, points) for one seat, within
 * [-1, 1] when levels are capped. Beyond five levels it makes no difference
 * how many there are, and falling back to two costs the most (levels = -5).
 *
 * The engine computes in C floats: side and half are C floats, the multiply
 * in out[1] is a float multiply while its division by 3.0 is a double one,
 * and out[2]'s subtraction and division are float while its clamp and final
 * multiply are double; each store to out[] rounds back to float32. Math.fround
 * reproduces each rounding (the same pattern as agent.ts's goalValue).
 */
export function outcome(R: RoundView, seat: number): [number, number, number] {
  const side = Math.fround(R.team[seat] === 1 ? 1 : -1);
  const half = Math.fround(R.S.need);
  const levels = R.fallen ? -5 : R.delta;
  const win = R.defended ? side : Math.fround(-side);
  const clampedLevels = Math.max(-5, Math.min(5, levels));
  const levelsOut = Math.fround(Math.fround(side * clampedLevels) / 3.0);
  const ratio = Math.fround(Math.fround(half - R.att) / half);
  const pointsOut = Math.fround(side * Math.max(-1.0, Math.min(1.0, ratio)));
  return [win, levelsOut, pointsOut];
}
