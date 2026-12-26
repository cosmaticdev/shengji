/**
 * Proves round.ts's computeDeck (a port of game.pyx's _make_deck) byte-exact
 * against the NEW Cython engine's ground truth in testdata/format5_deck.json
 * (dumped by gen_deck5_gt.py), and against the decks recorded in
 * testdata/format5_engine.json.
 *
 * Compared exactly: the 54 per-card copy counts, the number of cards, their
 * point total and the kitty size. Houses the engine's _make_deck rejects must
 * come back null; rejections by read_house's own checks are outside
 * computeDeck's scope and are skipped.
 */

import { computeDeck } from "./round";
import { loadDeck5, loadEngine5 } from "./testutil";

const TEST_TIMEOUT = 300000;

let compared = 0;
let rejected = 0;

describe("computeDeck vs NEW engine _make_deck ground truth (format 5)", () => {
  it(
    "matches copies, ncards, total and ksize for every case",
    () => {
      const failures: string[] = [];
      for (const c of loadDeck5()) {
        const shape = computeDeck(
          c.house,
          c.decks,
          c.players,
          c.ranks,
          c.landlord,
        );
        if (c.error !== undefined) {
          if (c.stage === "read_house") continue; // not computeDeck's check
          rejected += 1;
          if (shape !== null) {
            failures.push(
              `${c.id}: engine rejected (${c.error}), port did not`,
            );
          }
          continue;
        }
        compared += 1;
        if (shape === null) {
          failures.push(`${c.id}: port rejected a house the engine accepts`);
          continue;
        }
        const copies = Array.from(shape.copies);
        if (JSON.stringify(copies) !== JSON.stringify(c.copies)) {
          let at = -1;
          for (let i = 0; i < 54; i++) {
            if (copies[i] !== c.copies?.[i]) {
              at = i;
              break;
            }
          }
          failures.push(
            `${c.id}: copies differ at card ${at} ` +
              `(expected ${c.copies?.[at]}, actual ${copies[at]})`,
          );
        }
        if (shape.ncards !== c.ncards) {
          failures.push(`${c.id}: ncards ${shape.ncards} != ${c.ncards}`);
        }
        if (shape.total !== c.total) {
          failures.push(`${c.id}: total ${shape.total} != ${c.total}`);
        }
        if (shape.ksize !== c.ksize) {
          failures.push(`${c.id}: ksize ${shape.ksize} != ${c.ksize}`);
        }
      }
      if (failures.length) console.log(failures.slice(0, 12).join("\n"));
      expect(failures).toEqual([]);
    },
    TEST_TIMEOUT,
  );

  it(
    "reproduces the decks recorded in the engine play positions",
    () => {
      const failures: string[] = [];
      let n = 0;
      for (const pos of loadEngine5()) {
        const flat = pos.flat;
        if (!flat.house || !flat.copies || !flat.ranks) continue;
        const shape = computeDeck(
          flat.house,
          flat.decks,
          flat.players,
          flat.ranks,
          flat.landlord,
        );
        if (shape === null) {
          failures.push(`${pos.id}: port rejected a house the engine dealt`);
          continue;
        }
        n += 1;
        if (
          JSON.stringify(Array.from(shape.copies)) !==
          JSON.stringify(flat.copies)
        ) {
          failures.push(`${pos.id}: copies differ from the dealt deck`);
        }
        const ncards = flat.copies.reduce((a, b) => a + b, 0);
        if (shape.ncards !== ncards) {
          failures.push(`${pos.id}: ncards ${shape.ncards} != ${ncards}`);
        }
        if (shape.total !== flat.total) {
          failures.push(`${pos.id}: total ${shape.total} != ${flat.total}`);
        }
        if (shape.ksize !== flat.kitty_size) {
          failures.push(
            `${pos.id}: ksize ${shape.ksize} != ${flat.kitty_size}`,
          );
        }
      }
      compared += n;
      if (failures.length) console.log(failures.slice(0, 12).join("\n"));
      expect(failures).toEqual([]);
    },
    TEST_TIMEOUT,
  );

  afterAll(() => {
    console.log(
      `deck5.test.ts: ${compared} decks compared exactly (copies, ncards, total, ` +
        `ksize); ${rejected} engine rejections reproduced`,
    );
  });
});
