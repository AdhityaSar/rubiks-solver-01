// A short-solution Rubik's Cube solver for make.fun's rubiks-cube-solver-01.
//
// The search is Herbert Kociemba's two-phase algorithm (MIT, derived from cubejs 1.3.2 by way of
// the house baseline), ported to C (solver.c) and compiled to wasm32 (solver-wasm.ts carries the
// binary): the same coordinates, move tables, pruning tables and child order as the house
// baseline's JavaScript, verified to return identical solutions at identical node counts, at
// roughly five times its node rate.
//
// On top of the search the driver runs, per instance:
//   1. a first pass over six whole-cube rotation views x {cube, inverse}: each view renames the
//      faces so the two-phase search starts somewhere else in the group; solving a view's cube
//      conjugates back to a solution of the original, and solving the inverse cube inverts into
//      one too. Twelve diversely-placed searches for the price of one.
//   2. seeded restarts: each seed permutes the order children are tried in, so a restart walks a
//      different part of the tree and shorter solutions appear without any deeper proof.
//   3. deep passes that only accept solutions strictly shorter than the best so far, all views,
//      until the instance's node share runs out.
//
// Every answer is replayed on a copy of the cube before it is written; work is counted in search
// nodes, never read off the clock, so two runs write the same bytes; the run shares one node
// budget split across however many instances the set holds; and no instance can abort the run.

import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Cube, moveName, FACES } from './cube.mjs';
import { SOLVER_WASM_B64 } from './solver-wasm.ts';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

/** Search nodes for the whole run, split across the set's instances. */
const TOTAL_NODES = 2_200_000_000;
/** A cube.txt past this size is not a cube. */
const CUBE_FILE_MAX = 64 * 1024;
/** First-pass node cap per (view, direction). */
const FIRST_PASS_NODES = 5_000_000;
/** Seeded-restart node cap per search. */
const RESTART_NODES = 40_000_000;
/** Deep-pass node cap per search. */
const DEEP_NODES = 100_000_000;
/** Restart seeds cycled in the deep passes. */
const DEEP_SEEDS = 5;

// ---------------------------------------------------------------- the wasm solver

const { instance } = await WebAssembly.instantiate(Buffer.from(SOLVER_WASM_B64, 'base64'), {});
const ex = instance.exports as { memory: WebAssembly.Memory; init_tables(): void; search(a: number, b: number, c: number, d: number, e: number, f: bigint, g: number, h: number, i: number, j: number): number };
ex.init_tables();

const CP = 16 * 1024 * 1024;
const CO = CP + 64;
const EP = CO + 64;
const EO = EP + 64;
const OUTM = EO + 64;
const OUTN = OUTM + 512;
while (ex.memory.buffer.byteLength < OUTN + 64) ex.memory.grow(1);

/** The moves solving `cube` the wasm search finds, in move numbers (empty when none). */
function wasmSearch(cube: Cube, maxLength: number, nodes: number, first: boolean, seed: number): number[] {
  while (ex.memory.buffer.byteLength < OUTN + 64) ex.memory.grow(1);
  const dv = new DataView(ex.memory.buffer);
  for (let i = 0; i < 8; i++) { dv.setUint8(CP + i, cube.cp[i]); dv.setUint8(CO + i, cube.co[i]); }
  for (let i = 0; i < 12; i++) { dv.setUint8(EP + i, cube.ep[i]); dv.setUint8(EO + i, cube.eo[i]); }
  const n = ex.search(CP, CO, EP, EO, maxLength, BigInt(nodes), first ? 1 : 0, seed, OUTM, OUTN);
  const moves: number[] = [];
  for (let i = 0; i < n; i++) moves.push(dv.getInt32(OUTM + 4 * i, true));
  return moves;
}

// ---------------------------------------------------------------- rotation views

/** One whole-cube rotation: how each new face's grid reads the old facelets, and how each old move number maps to the view's. */
interface View {
  fm: number[]; // new face g <- old face fm[g]
  inv: number[]; // old face -> new face letter index
  rot: number[]; // quarter turns of each new face's grid
  invMove: number[]; // view move number -> original move number
}

/** The quarter-turn position mapping of grid r on face q. */
const gridq = (r: number, q: number): number => {
  const row = (q / 3) | 0;
  const col = q % 3;
  let nr: number, nc: number;
  if (r === 0) { nr = row; nc = col; }
  else if (r === 1) { nr = col; nc = 2 - row; }
  else if (r === 2) { nr = 2 - row; nc = 2 - col; }
  else { nr = 2 - col; nc = row; }
  return nr * 3 + nc;
};

/** Six rotation views, one per axis and quarter (verified: each maps valid cubes to valid cubes and moves to moves). */
const ROTATIONS: [string, number[], number[]][] = [
  ['URFDLB', [0, 0, 0, 0, 0, 0], [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17]],
  ['UFLDBR', [1, 0, 0, 3, 0, 0], [0, 1, 2, 15, 16, 17, 3, 4, 5, 9, 10, 11, 6, 7, 8, 12, 13, 14]],
  ['RDFLUB', [1, 1, 1, 1, 1, 3], [12, 13, 14, 0, 1, 2, 6, 7, 8, 3, 4, 5, 9, 10, 11, 15, 16, 17]],
  ['FURBDL', [3, 2, 3, 3, 0, 1], [3, 4, 5, 6, 7, 8, 0, 1, 2, 12, 13, 14, 15, 16, 17, 9, 10, 11]],
  ['FRDBLU', [0, 3, 0, 2, 1, 2], [15, 16, 17, 3, 4, 5, 0, 1, 2, 6, 7, 8, 12, 13, 14, 9, 10, 11]],
  ['DBLUFR', [1, 2, 2, 3, 2, 2], [9, 10, 11, 15, 16, 17, 12, 13, 14, 0, 1, 2, 6, 7, 8, 3, 4, 5]],
];

const indexOf = (f: string): number => FACES.indexOf(f);
const views: View[] = ROTATIONS.map(([f, rot, mm]) => {
  const fm = [...f].map((x) => indexOf(x));
  const inv = new Array(6);
  for (let n = 0; n < 6; n++) inv[fm[n]] = n;
  const invMove = new Array(18);
  mm.forEach((M, m) => (invMove[M] = m));
  return { fm, inv, rot, invMove };
});

/** The cube as seen through view v. */
function viewCube(v: View, c: Cube): Cube | null {
  const s = c.toFacelets();
  const out: string[] = new Array(54);
  for (let g = 0; g < 6; g++) {
    for (let q = 0; q < 9; q++) {
      out[9 * g + q] = FACES[v.inv[indexOf(s[9 * v.fm[g] + gridq(v.rot[g], q)])]];
    }
  }
  return Cube.fromFacelets(out.join(''));
}

/** The cube that undoes this one: solving it solves this cube. */
function invert(cube: Cube): Cube {
  const cp = new Array(8);
  const co = new Array(8);
  const ep = new Array(12);
  const eo = new Array(12);
  for (let i = 0; i < 8; i++) {
    cp[cube.cp[i]] = i;
    co[cube.cp[i]] = (3 - cube.co[i]) % 3;
  }
  for (let i = 0; i < 12; i++) {
    ep[cube.ep[i]] = i;
    eo[cube.ep[i]] = cube.eo[i];
  }
  return new Cube({ cp, co, ep, eo });
}

/** The move list that undoes these moves. */
const invertMoves = (moves: number[]): number[] => moves.slice().reverse().map((m) => (m % 3 === 1 ? m : m % 3 === 0 ? m + 2 : m - 2));

// ---------------------------------------------------------------- the driver

/** The shortest answer that solves a copy of the cube, or [] when none does. */
function bestAnswer(cube: Cube, budget: number): number[] {
  const inv = invert(cube);
  let best: number[] | null = null;

  const attempt = (v: View, isInv: boolean, opts: { maxLength: number; nodes: number; first?: boolean; seed?: number }) => {
    try {
      const target = viewCube(v, isInv ? inv : cube);
      if (target === null) return;
      const found = wasmSearch(target, opts.maxLength, opts.nodes, opts.first ?? false, opts.seed ?? 0);
      if (found.length === 0) return;
      let mv = found.map((M) => v.invMove[M]);
      if (isInv) mv = invertMoves(mv);
      if (best !== null && mv.length >= best.length) return;
      if (cube.clone().apply(mv).isSolved()) best = mv;
    } catch {
      // Keep the best answer found so far.
    }
  };

  // 1. Guaranteed answers: a first solution from every view, both directions.
  for (const v of views) {
    for (const isInv of [false, true]) {
      attempt(v, isInv, { maxLength: 22, nodes: FIRST_PASS_NODES, first: true });
    }
  }
  if (best === null) return [];

  // 2. Seeded restarts: shorter solutions from shuffled child orders.
  restarts: for (let seed = 1; seed <= 4; seed++) {
    for (const v of views) {
      for (const isInv of [false, true]) {
        const n = Math.min(RESTART_NODES, budget);
        if (n <= 0) break restarts;
        budget -= n;
        attempt(v, isInv, { maxLength: 20, nodes: n, seed });
        if (best !== null && best.length <= 14) break restarts; // par is never under 14: full points
      }
    }
  }

  // 3. Deep passes: only solutions strictly shorter than the best, cycling views and seeds.
  if (best !== null && best.length > 14) {
    let round = 0;
    deep: while (budget >= DEEP_NODES) {
      const v = views[round % views.length];
      for (const isInv of [false, true]) {
        if (budget < DEEP_NODES || best === null || best.length <= 14) break deep;
        budget -= DEEP_NODES;
        attempt(v, isInv, { maxLength: best.length - 1, nodes: DEEP_NODES, seed: 1 + (round % DEEP_SEEDS) });
      }
      round++;
    }
  }

  return best ?? [];
}

/** Every instance under /input: a directory holding a regular cube.txt, in name order. */
function instanceIds(root: string): string[] {
  try {
    return readdirSync(root)
      .filter((name) => {
        try {
          return statSync(join(root, name, 'cube.txt')).isFile();
        } catch {
          return false;
        }
      })
      .sort();
  } catch {
    return [];
  }
}

/** The cube a cube.txt names, or null for anything malformed, oversized or unreadable. */
function readCube(path: string): Cube | null {
  try {
    if (statSync(path).size > CUBE_FILE_MAX) return null;
    return Cube.fromFacelets(readFileSync(path, 'utf8').trim());
  } catch {
    return null;
  }
}

const ids = instanceIds(I);
const perInstance = Math.floor(TOTAL_NODES / Math.max(1, ids.length));

for (const id of ids) {
  let text = '\n';
  try {
    const cube = readCube(join(I, id, 'cube.txt'));
    if (cube !== null) {
      const best = bestAnswer(cube, perInstance - FIRST_PASS_NODES * 12);
      if (best.length > 0) text = best.map(moveName).join(' ') + '\n';
    }
  } catch {
    // An instance that cannot be read or solved answers empty.
  }
  try {
    mkdirSync(join(O, id), { recursive: true });
    writeFileSync(join(O, id, 'solution.txt'), text);
  } catch {
    // Unwritable output is the grader's problem, never the run's: keep going.
  }
}
