// Embeds the compiled wasm into solver-wasm.ts.
import { readFileSync, writeFileSync } from 'node:fs';
const b64 = readFileSync(process.argv[2]).toString('base64');
writeFileSync('solver-wasm.ts', `// The compiled C solver (solver.c) as base64: a faithful port of the two-phase search to
// wasm32 (clang -O3), verified to return identical solutions at identical node counts with the
// baseline's JavaScript. Built by build.mjs; committed as source.
export const SOLVER_WASM_B64 = "${b64}";
`);
console.log('solver-wasm.ts written:', b64.length, 'base64 chars');
