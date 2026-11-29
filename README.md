# Six-View Two-Phase Rubik's Cube Solver

A short-solution Rubik's Cube solver for make.fun's "Build the best Rubik's Cube solver,
29 November 2026" bounty: one program that answers every instance of a drawn set — each a
scrambled 3x3x3 cube — with a solving move string as short as it can find in the half-turn
metric.

## How it works

- **The search** is Herbert Kociemba's two-phase algorithm (MIT, derived from cubejs 1.3.2
  by way of the house baseline), ported to C (`solver.c`) and compiled to wasm32 with
  clang -O3 (`solver-wasm.ts` carries the binary as base64): the same coordinates, move
  tables, pruning tables and child order as the baseline's JavaScript — verified to return
  identical solutions at identical node counts — at roughly five times its node rate.
  Tables are built at startup inside the wasm module; nothing is installed.
- **Six rotation views** of each cube: a whole-cube rotation renames the faces, so the
  two-phase search starts somewhere else in the group; solving a view's cube and
  conjugating the answer back solves the original. Each view is also solved **inverted**
  (solving the cube that undoes the scramble, then inverting the moves): twelve diversely
  placed searches for the price of one.
- **Seeded restarts**: each seed permutes the order the search tries children in, so a
  restart walks a different part of the tree and turns up shorter solutions without any
  deeper proof.
- **Deep passes** that only accept solutions strictly shorter than the best so far, across
  all views and directions, until the instance's share of the node budget runs out.

## Determinism and budget

Work is counted in search nodes, never read off the clock: two executions write the same
bytes. One node budget for the whole run (2.2B nodes) is split evenly across the set's
instances; an instance that hits its share early (or reaches a solution at par, which no
set's par sits under 14 moves) leaves the rest to the run. Every answer is replayed on a
copy of the cube before it is written, and no unreadable instance can abort the run: it
answers empty.

## Layout

- `main.ts` — the driver: reads `/input/<id>/cube.txt`, writes `/output/<id>/solution.txt`.
- `cube.mjs` — the cubie model and facelet parsing (from the kit's subject).
- `solver.c` — the two-phase search in C (the port of the baseline's JavaScript search).
- `solver-wasm.ts` — the compiled wasm binary as base64 (built by `build.mjs`).
- `build.mjs` — rebuilds `solver-wasm.ts` from `solver.c` with clang (wasm32, -O3).

## Building

```
node build.mjs   # requires clang with a wasm32 target; the committed binary needs no rebuild
```

## License

MIT (see `LICENSE`).
