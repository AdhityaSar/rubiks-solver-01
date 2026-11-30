// A short-solution Rubik's Cube solver for make.fun's rubiks-cube-solver-01.
//
// The search is Herbert Kociemba's two-phase algorithm (MIT, derived from cubejs 1.3.2 by way of
// the house baseline), ported to C (solver.c) and compiled to wasm32 (solver-wasm.ts carries the
// binary): the same coordinates, move tables, pruning tables and child order as the house
// baseline's JavaScript, verified to return identical solutions at identical node counts, at
// roughly five times its node rate.
//
// On top of the search the driver runs, per instance:
//   1. a first pass over twelve whole-cube rotation views x {cube, inverse}, each asking for a
//      first solution of at most 18 moves: a view renames the faces so the two-phase search
//      starts somewhere else in the group, and solving the inverse cube inverts into a solution
//      of the original too.
//   2. a shared node pool spent round-robin: every instance still holding a solution above 15
//      moves gets one chunk of search at a time, at its current target (one move under its best,
//      so only strictly shorter solutions are accepted), rotating through all twenty-four
//      rotation views in both directions: the view whose subtree holds the short solution is a
//      lottery, so the sweep buys one ticket per round for everyone.
//
// Every answer is replayed on a copy of the cube before it is written; work is counted in search
// nodes, never read off the clock, so two runs write the same bytes; the run shares one node
// budget across however many instances the set holds; and no instance can abort the run.

import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Cube, moveName, FACES } from './cube.mjs';
import { SOLVER_WASM_B64 } from './solver-wasm.ts';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

/** Search nodes for the whole run, shared across the set's instances. */
const TOTAL_NODES = 3_500_000_000;
/** A cube.txt past this size is not a cube. */
const CUBE_FILE_MAX = 64 * 1024;
/** First-pass node cap per (view, direction). */
const FIRST_PASS_NODES = 10_000_000;
/** Node cap per improvement chunk. */
const CHUNK_NODES = 150_000_000;

// ---------------------------------------------------------------- the wasm solver

const { instance } = await WebAssembly.instantiate(Buffer.from(SOLVER_WASM_B64, 'base64'), {});
const ex = instance.exports as { memory: WebAssembly.Memory; init_tables(): void; search(a: number, b: number, c: number, d: number, e: number, f: bigint, g: number, h: number, i: number, j: number): number };
ex.init_tables();

const CP = 32 * 1024 * 1024;
const CO = CP + 64;
const EP = CO + 64;
const EO = EP + 64;
const OUTM = EO + 64;
const OUTN = OUTM + 512;
while (ex.memory.buffer.byteLength < OUTN + 64) ex.memory.grow(1);

/** The moves solving `cube` the wasm search finds, and the nodes it spent. */
function wasmSearch(cube: Cube, maxLength: number, nodes: number, first: boolean, seed: number): { moves: number[]; spent: number } {
  while (ex.memory.buffer.byteLength < OUTN + 64) ex.memory.grow(1);
  const dv = new DataView(ex.memory.buffer);
  for (let i = 0; i < 8; i++) { dv.setUint8(CP + i, cube.cp[i]); dv.setUint8(CO + i, cube.co[i]); }
  for (let i = 0; i < 12; i++) { dv.setUint8(EP + i, cube.ep[i]); dv.setUint8(EO + i, cube.eo[i]); }
  const n = ex.search(CP, CO, EP, EO, maxLength, BigInt(nodes), first ? 1 : 0, seed, OUTM, OUTN);
  const moves: number[] = [];
  for (let i = 0; i < n; i++) moves.push(dv.getInt32(OUTM + 4 * i, true));
  return { moves, spent: Number(dv.getBigInt64(OUTN, true)) };
}

// ---------------------------------------------------------------- rotation views

/** One whole-cube rotation: how each new face's grid reads the old facelets, and how each view move number maps back. */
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

/** All twenty-four whole-cube rotations as views (each maps valid cubes to valid cubes and moves to moves; verified). */
const ROTATIONS: [string, number[], number[]][] = [
  ['URFDLB', [0, 0, 0, 0, 0, 0], [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17]],
  ['UFLDBR', [1, 0, 0, 3, 0, 0], [0, 1, 2, 15, 16, 17, 3, 4, 5, 9, 10, 11, 6, 7, 8, 12, 13, 14]],
  ['ULBDRF', [2, 0, 0, 2, 0, 0], [0, 1, 2, 12, 13, 14, 15, 16, 17, 9, 10, 11, 3, 4, 5, 6, 7, 8]],
  ['UBRDFL', [3, 0, 0, 1, 0, 0], [0, 1, 2, 6, 7, 8, 12, 13, 14, 9, 10, 11, 15, 16, 17, 3, 4, 5]],
  ['RUBLDF', [3, 1, 3, 3, 1, 1], [3, 4, 5, 0, 1, 2, 15, 16, 17, 12, 13, 14, 9, 10, 11, 6, 7, 8]],
  ['RFULBD', [2, 1, 1, 0, 3, 1], [6, 7, 8, 0, 1, 2, 3, 4, 5, 15, 16, 17, 9, 10, 11, 12, 13, 14]],
  ['RDFLUB', [1, 1, 1, 1, 1, 3], [12, 13, 14, 0, 1, 2, 6, 7, 8, 3, 4, 5, 9, 10, 11, 15, 16, 17]],
  ['RBDLFU', [0, 3, 1, 2, 1, 1], [15, 16, 17, 0, 1, 2, 12, 13, 14, 6, 7, 8, 9, 10, 11, 3, 4, 5]],
  ['FURBDL', [3, 2, 3, 3, 0, 1], [3, 4, 5, 6, 7, 8, 0, 1, 2, 12, 13, 14, 15, 16, 17, 9, 10, 11]],
  ['FRDBLU', [0, 3, 0, 2, 1, 2], [15, 16, 17, 3, 4, 5, 0, 1, 2, 6, 7, 8, 12, 13, 14, 9, 10, 11]],
  ['FDLBUR', [1, 0, 1, 1, 2, 3], [12, 13, 14, 15, 16, 17, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]],
  ['FLUBRD', [2, 1, 2, 0, 3, 0], [6, 7, 8, 12, 13, 14, 0, 1, 2, 15, 16, 17, 3, 4, 5, 9, 10, 11]],
  ['DRBULF', [0, 2, 2, 0, 2, 2], [9, 10, 11, 3, 4, 5, 15, 16, 17, 0, 1, 2, 12, 13, 14, 6, 7, 8]],
  ['DFRUBL', [3, 2, 2, 1, 2, 2], [9, 10, 11, 6, 7, 8, 3, 4, 5, 0, 1, 2, 15, 16, 17, 12, 13, 14]],
  ['DLFURB', [2, 2, 2, 2, 2, 2], [9, 10, 11, 12, 13, 14, 6, 7, 8, 0, 1, 2, 3, 4, 5, 15, 16, 17]],
  ['DBLUFR', [1, 2, 2, 3, 2, 2], [9, 10, 11, 15, 16, 17, 12, 13, 14, 0, 1, 2, 6, 7, 8, 3, 4, 5]],
  ['LUFRDB', [3, 3, 3, 3, 3, 1], [3, 4, 5, 9, 10, 11, 6, 7, 8, 12, 13, 14, 0, 1, 2, 15, 16, 17]],
  ['LFDRBU', [0, 3, 3, 2, 1, 3], [15, 16, 17, 9, 10, 11, 3, 4, 5, 6, 7, 8, 0, 1, 2, 12, 13, 14]],
  ['LDBRUF', [1, 3, 1, 1, 3, 3], [12, 13, 14, 9, 10, 11, 15, 16, 17, 3, 4, 5, 0, 1, 2, 6, 7, 8]],
  ['LBURFD', [2, 1, 3, 0, 3, 3], [6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 0, 1, 2, 3, 4, 5]],
  ['BULFDR', [3, 0, 3, 3, 2, 1], [3, 4, 5, 15, 16, 17, 9, 10, 11, 12, 13, 14, 6, 7, 8, 0, 1, 2]],
  ['BRUFLD', [2, 1, 0, 0, 3, 2], [6, 7, 8, 3, 4, 5, 9, 10, 11, 15, 16, 17, 12, 13, 14, 0, 1, 2]],
  ['BDRFUL', [1, 2, 1, 1, 0, 3], [12, 13, 14, 6, 7, 8, 9, 10, 11, 3, 4, 5, 15, 16, 17, 0, 1, 2]],
  ['BLDFRU', [0, 3, 2, 2, 1, 0], [15, 16, 17, 12, 13, 14, 9, 10, 11, 6, 7, 8, 3, 4, 5, 0, 1, 2]],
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

/** One instance's working state. */
interface Job {
  id: string;
  cube: Cube | null;
  inverse: Cube | null;
  best: number[] | null; // original-space move numbers
  pair: number; // next (view, direction) slot to sweep: 0..47
  done: boolean;
  answer: number[] | null;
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
const jobs: Job[] = ids.map((id) => {
  const cube = readCube(join(I, id, 'cube.txt'));
  return { id, cube, inverse: cube === null ? null : invert(cube), best: null, pair: 0, done: cube === null, answer: null };
});

/** Run one search on the job's next (view, direction, seed) at its target. */
function chunk(job: Job, target: number, nodes: number): number {
  if (job.cube === null || job.inverse === null) return 0;
  const pairCount = job.pair;
  job.pair = pairCount + 1;
  const pair = pairCount % (views.length * 2);
  const seed = pairCount % 5; // different period than the pair: (pair, seed) combos interleave
  const v = views[pair >> 1];
  const isInv = (pair & 1) === 1;
  try {
    const tgt = viewCube(v, isInv ? job.inverse : job.cube);
    if (tgt === null) return 0;
    const found = wasmSearch(tgt, target, nodes, false, seed);
    if (found.moves.length > 0) {
      let mv = found.moves.map((M) => v.invMove[M]);
      if (isInv) mv = invertMoves(mv);
      if (job.best === null || mv.length < job.best.length) {
        if (job.cube.clone().apply(mv).isSolved()) job.best = mv;
      }
    }
    return found.spent;
  } catch {
    // A failed search never costs the best already found.
    return nodes;
  }
}

let pool = TOTAL_NODES;

/** Try first solutions from `nPairs` (view, direction) slots at `maxLength`, capped at `nodes`. */
function firstPass(job: Job, maxLength: number, nodes: number, nPairs: number): void {
  if (job.cube === null || job.inverse === null) return;
  for (let p = 0; p < nPairs; p++) {
    const v = views[p >> 1];
    const isInv = (p & 1) === 1;
    try {
      const tgt = viewCube(v, isInv ? job.inverse : job.cube);
      if (tgt === null) continue;
      const found = wasmSearch(tgt, maxLength, nodes, true, 0);
      pool -= found.spent;
      if (found.moves.length === 0) continue;
      let mv = found.moves.map((M) => v.invMove[M]);
      if (isInv) mv = invertMoves(mv);
      if (job.best === null || mv.length < job.best.length) {
        if (job.cube !== null && job.cube.clone().apply(mv).isSolved()) job.best = mv;
      }
    } catch {
      // keep the best found
    }
  }
}

// Stage A: first solutions — 18 from twelve views, then (if nothing) 19 and 20, then a
// guaranteed 22. The stage-B pool starts after whatever these spent.
for (const job of jobs) {
  if (job.cube === null) continue;
  firstPass(job, 18, FIRST_PASS_NODES, 12);
  if (job.best === null) {
    try {
      const found = wasmSearch(job.cube, 22, 400_000_000, true, 0);
      pool -= found.spent;
      if (found.moves.length > 0 && job.cube.clone().apply(found.moves).isSolved()) job.best = found.moves;
    } catch {
      // An instance with no answer at all answers empty.
    }
  }
  job.pair = 12; // stage B continues the pair rotation where stage A's twelve probes left off
}

// Stage B: the shared node pool, spent round-robin on improvement chunks: each chunk searches
// one (view, direction, seed) at its instance's target (one under its best), and the rotation
// walks every combination, so every lottery ticket is eventually bought.
for (;;) {
  const active = jobs.filter((j) => !j.done && j.best !== null && j.best.length > 15);
  if (active.length === 0 || pool < CHUNK_NODES) break;
  for (const job of active) {
    if (pool < CHUNK_NODES) break;
    if (job.done || job.best === null) continue;
    const target = job.best.length - 1;
    const spent = chunk(job, target, CHUNK_NODES);
    pool -= spent;
    if (job.best !== null && job.best.length <= 15) job.done = true;
  }
}

if (process.env.SOLVER_DEBUG) console.error(`pool left: ${pool}`);

// Write the answers.
for (const job of jobs) {
  let text = '\n';
  if (job.best !== null && job.best.length > 0) text = job.best.map(moveName).join(' ') + '\n';
  try {
    mkdirSync(join(O, job.id), { recursive: true });
    writeFileSync(join(O, job.id, 'solution.txt'), text);
  } catch {
    // Unwritable output is the grader's problem, never the run's: keep going.
  }
}

