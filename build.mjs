// Rebuilds solver-wasm.ts from solver.c with clang (wasm32, -O3, no runtime).
// The committed solver-wasm.ts needs no rebuild; this documents how it was made.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

execFileSync('clang', [
  '--target=wasm32', '-O3', '-nostdlib',
  '-Wl,--no-entry', '-Wl,--export-all',
  '-Wl,--initial-memory=16777216', '-Wl,--max-memory=134217728',
  '-Wl,-z,stack-size=262144',
  '-o', 'solver.wasm', 'solver.c',
], { stdio: 'inherit' });

const b64 = readFileSync('solver.wasm').toString('base64');
writeFileSync('solver-wasm.ts', `// The compiled C solver (solver.c) as base64: a faithful port of the two-phase search to
// wasm32 (clang -O3), giving ~5x the JS node rate. Built by build.mjs; committed as source.
export const SOLVER_WASM_B64 = "${b64}";
`);
console.log(`solver-wasm.ts written (${b64.length} base64 chars)`);
