/* Rubik's cube two-phase solver in C, compiled to wasm32.
 * Faithful port of the JS search (cubejs-derived two-phase): same coordinates, tables, order.
 * Driver: multi-view x {cube, inverse} x seed restarts with node budgets. Deterministic.
 */

typedef unsigned char u8;
typedef unsigned short u16;
typedef int i32;
typedef unsigned int u32;
typedef long long i64;
typedef unsigned long long u64;

#define N_TWIST 2187
#define N_FLIP 2048
#define N_FRTOBR 11880
#define N_SLICE1 495
#define N_SLICE2 24
#define N_URFTODLF 20160
#define N_URTODF 20160
#define N_URTOUL 1320
#define N_UBTODF 1320
#define N_PARITY 2

static u8 PARITY_MOVE[2][18] = {
    {1, 0, 1, 1, 0, 1, 1, 0, 1, 1, 0, 1, 1, 0, 1, 1, 0, 1},
    {0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0},
};

/* Phase 2's moves: U, U2, U', R2, F2, D, D2, D', L2, B2. */
static i32 MOVES2[10] = {0, 1, 2, 4, 7, 9, 10, 11, 13, 16};
static u8 IN_MOVES2[18];

/* BASIC moves (U R F D L B) as cubie permutations (from cube.mjs). */
static u8 BASIC_CP[6][8] = {
    {3, 0, 1, 2, 4, 5, 6, 7},
    {4, 1, 2, 0, 7, 5, 6, 3},
    {1, 5, 2, 3, 0, 4, 6, 7},
    {0, 1, 2, 3, 5, 6, 7, 4},
    {0, 2, 6, 3, 4, 1, 5, 7},
    {0, 1, 3, 7, 4, 5, 2, 6},
};
static u8 BASIC_CO[6][8] = {
    {0, 0, 0, 0, 0, 0, 0, 0},
    {2, 0, 0, 1, 1, 0, 0, 2},
    {1, 2, 0, 0, 2, 1, 0, 0},
    {0, 0, 0, 0, 0, 0, 0, 0},
    {0, 1, 2, 0, 0, 2, 1, 0},
    {0, 0, 1, 2, 0, 0, 2, 1},
};
static u8 BASIC_EP[6][12] = {
    {3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11},
    {8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0},
    {0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11},
    {0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11},
    {0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11},
    {0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7},
};
static u8 BASIC_EO[6][12] = {
    {0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0},
    {0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0},
    {0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0},
    {0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0},
    {0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0},
    {0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1},
};

static u16 T_twist[N_TWIST * 18];
static u16 T_flip[N_FLIP * 18];
static u16 T_frtobr[N_FRTOBR * 18];
static u16 T_urftodlf[N_URFTODLF * 18];
static u16 T_urtodf[N_URTODF * 18];
static u16 T_urtoul[N_URTOUL * 18];
static u16 T_ubtodf[N_UBTODF * 18];
/* Phase-1 slice transitions (slice -> slice after move m), precomputed from T_frtobr/24. */
static u16 T_slice1[N_SLICE1 * 18];
static i32 T_merge[336 * 336];
static u8 P_sliceTwist[N_SLICE1 * N_TWIST];
static u8 P_sliceFlip[N_SLICE1 * N_FLIP];
static u8 P_sliceURFtoDLFParity[N_SLICE2 * N_URFTODLF * N_PARITY];
static u8 P_sliceURtoDFParity[N_SLICE2 * N_URTODF * N_PARITY];

static int tables_ready = 0;

/* ---- cube ---- */
typedef struct { u8 cp[8]; u8 co[8]; u8 ep[12]; u8 eo[12]; } Cube;

static void cube_reset(Cube *c) {
    for (int i = 0; i < 8; i++) { c->cp[i] = i; c->co[i] = 0; }
    for (int i = 0; i < 12; i++) { c->ep[i] = i; c->eo[i] = 0; }
}

static void corner_multiply(Cube *c, int mi) {
    u8 cp[8], co[8];
    for (int to = 0; to < 8; to++) {
        int from = BASIC_CP[mi][to];
        cp[to] = c->cp[from];
        co[to] = (c->co[from] + BASIC_CO[mi][to]) % 3;
    }
    for (int i = 0; i < 8; i++) { c->cp[i] = cp[i]; c->co[i] = co[i]; }
}

static void edge_multiply(Cube *c, int mi) {
    u8 ep[12], eo[12];
    for (int to = 0; to < 12; to++) {
        int from = BASIC_EP[mi][to];
        ep[to] = c->ep[from];
        eo[to] = (c->eo[from] + BASIC_EO[mi][to]) % 2;
    }
    for (int i = 0; i < 12; i++) { c->ep[i] = ep[i]; c->eo[i] = eo[i]; }
}

static void turn(Cube *c, int m) {
    int mi = m / 3;
    for (int k = 0; k <= m % 3; k++) { corner_multiply(c, mi); edge_multiply(c, mi); }
}

/* One quarter turn of face mi (for table building: k+1 total quarter turns at entry k). */
static void turn_one(Cube *c, int mi) {
    corner_multiply(c, mi);
    edge_multiply(c, mi);
}

static int is_solved(Cube *c) {
    for (int i = 0; i < 8; i++) if (c->cp[i] != i || c->co[i]) return 0;
    for (int i = 0; i < 12; i++) if (c->ep[i] != i || c->eo[i]) return 0;
    return 1;
}

/* ---- coordinates ---- */
static int twist_get(Cube *c) {
    int v = 0;
    for (int i = 0; i <= 6; i++) v = 3 * v + c->co[i];
    return v;
}

static void twist_set(Cube *c, int twist) {
    int parity = 0, t = twist;
    for (int i = 6; i >= 0; i--) {
        int ori = t % 3; t /= 3;
        c->co[i] = ori; parity += ori;
    }
    c->co[7] = (3 - parity % 3) % 3;
}

static int flip_get(Cube *c) {
    int v = 0;
    for (int i = 0; i <= 10; i++) v = 2 * v + c->eo[i];
    return v;
}

static void flip_set(Cube *c, int flip) {
    int parity = 0, f = flip;
    for (int i = 10; i >= 0; i--) {
        int ori = f % 2; f /= 2;
        c->eo[i] = ori; parity += ori;
    }
    c->eo[11] = (2 - parity % 2) % 2;
}

static i64 cnk(int n, int k) {
    if (n < k) return 0;
    if (k > n / 2) k = n - k;
    i64 s = 1;
    int j = 1;
    for (int i = n; i != n - k; i--) { s *= i; s /= j; j++; }
    return s;
}

static i64 factorial(int n) {
    i64 r = 1;
    for (int i = 2; i <= n; i++) r *= i;
    return r;
}

/* permutation index: corners use cp (8), edges use ep (12). -1 sentinel in i32 arrays. */
static i32 perm_get(int corners, int start, int end, int from_end, i32 *perm) {
    int maxOur = end - start;
    i64 maxB = factorial(maxOur + 1);
    int maxAll = corners ? 7 : 11;
    i32 our[12];
    i64 a = 0, b = 0;
    int x = 0;
    if (from_end) {
        for (int j = maxAll; j >= 0; j--) {
            i32 p = perm[j];
            if (start <= p && p <= end) {
                a += cnk(maxAll - j, x + 1);
                our[maxOur - x] = p;
                x++;
            }
        }
    } else {
        for (int j = 0; j <= maxAll; j++) {
            i32 p = perm[j];
            if (start <= p && p <= end) {
                a += cnk(j, x + 1);
                our[x] = p;
                x++;
            }
        }
    }
    for (int j = maxOur; j >= 1; j--) {
        i64 k = 0;
        while (our[j] != start + j) {
            /* rotate left 0..j */
            i32 t = our[0];
            for (int i = 0; i < j; i++) our[i] = our[i + 1];
            our[j] = t;
            k++;
        }
        b = (j + 1) * b + k;
    }
    return (i32)(a * maxB + b);
}

static void perm_set(int corners, int start, int end, int from_end, i32 index, i32 *perm) {
    int maxOur = end - start;
    i64 maxB = factorial(maxOur + 1);
    int maxAll = corners ? 7 : 11;
    i32 our[12];
    for (int i = 0; i <= maxOur; i++) our[i] = start + i;
    i64 idx = index;
    i64 b = idx % maxB;
    i64 a = idx / maxB;
    for (int j = 1; j <= maxOur; j++) {
        i64 k = b % (j + 1);
        b /= (j + 1);
        while (k > 0) {
            /* rotate right 0..j */
            i32 t = our[j];
            for (int i = j; i > 0; i--) our[i] = our[i - 1];
            our[0] = t;
            k--;
        }
    }
    int x = maxOur;
    for (int i = 0; i <= maxAll; i++) perm[i] = -1;
    if (from_end) {
        for (int j = 0; j <= maxAll; j++) {
            i64 c = cnk(maxAll - j, x + 1);
            if (a - c >= 0) {
                perm[j] = our[maxOur - x];
                a -= c;
                x--;
            }
        }
    } else {
        for (int j = maxAll; j >= 0; j--) {
            i64 c = cnk(j, x + 1);
            if (a - c >= 0) {
                perm[j] = our[x];
                a -= c;
                x--;
            }
        }
    }
}

static int corner_parity(Cube *c) {
    int s = 0;
    for (int i = 7; i >= 1; i--)
        for (int j = i - 1; j >= 0; j--)
            if (c->cp[j] > c->cp[i]) s++;
    return s % 2;
}

/* ---- table building ---- */
static void build_move_table_coord(int size, int (*get)(Cube *), void (*set)(Cube *, int), u16 *table) {
    Cube c;
    for (int i = 0; i < size; i++) {
        cube_reset(&c);
        set(&c, i);
        for (int j = 0; j < 6; j++) {
            for (int k = 0; k < 3; k++) {
                turn_one(&c, j);
                table[i * 18 + j * 3 + k] = (u16)get(&c);
            }
            turn_one(&c, j);
        }
    }
}

static void build_move_table_perm(int corners, int start, int end, int from_end, int size, u16 *table) {
    Cube c;
    i32 perm[12];
    for (int i = 0; i < size; i++) {
        cube_reset(&c);
        if (corners) {
            for (int k = 0; k < 8; k++) perm[k] = k;
            perm_set(1, start, end, from_end, i, perm);
            for (int k = 0; k < 8; k++) c.cp[k] = (u8)perm[k];
        } else {
            for (int k = 0; k < 12; k++) perm[k] = k;
            perm_set(0, start, end, from_end, i, perm);
            for (int k = 0; k < 12; k++) c.ep[k] = (u8)perm[k];
        }
        for (int j = 0; j < 6; j++) {
            for (int k = 0; k < 3; k++) {
                turn_one(&c, j);
                i32 pp[12];
                if (corners) {
                    for (int q = 0; q < 8; q++) pp[q] = c.cp[q];
                    table[i * 18 + j * 3 + k] = (u16)perm_get(1, start, end, from_end, pp);
                } else {
                    for (int q = 0; q < 12; q++) pp[q] = c.ep[q];
                    table[i * 18 + j * 3 + k] = (u16)perm_get(0, start, end, from_end, pp);
                }
            }
            turn_one(&c, j);
        }
    }
}

static void build_pruning(int size, const i32 *moves, int nmoves, i32 (*next)(i32, i32), u8 *table) {
    for (i32 i = 0; i < size; i++) table[i] = 255;
    table[0] = 0;
    i32 done = 1;
    for (u8 depth = 0; done < size; depth++) {
        for (i32 i = 0; i < size; i++) {
            if (table[i] != depth) continue;
            for (int mi = 0; mi < nmoves; mi++) {
                i32 j = next(i, moves[mi]);
                if (table[j] == 255) {
                    table[j] = depth + 1;
                    done++;
                }
            }
        }
    }
}

static i32 next_sliceTwist(i32 i, i32 m) {
    i32 slice = i % N_SLICE1;
    i32 tw = i / N_SLICE1;
    return T_twist[tw * 18 + m] * N_SLICE1 + T_frtobr[slice * 24 * 18 + m] / 24;
}
static i32 next_sliceFlip(i32 i, i32 m) {
    i32 slice = i % N_SLICE1;
    i32 fl = i / N_SLICE1;
    return T_flip[fl * 18 + m] * N_SLICE1 + T_frtobr[slice * 24 * 18 + m] / 24;
}
static i32 next_sliceURFtoDLFParity(i32 i, i32 m) {
    i32 parity = i % 2;
    i32 slice = (i / 2) % N_SLICE2;
    i32 c = i / 2 / N_SLICE2;
    return (T_urftodlf[c * 18 + m] * N_SLICE2 + T_frtobr[slice * 18 + m]) * 2 + PARITY_MOVE[parity][m];
}
static i32 next_sliceURtoDFParity(i32 i, i32 m) {
    i32 parity = i % 2;
    i32 slice = (i / 2) % N_SLICE2;
    i32 c = i / 2 / N_SLICE2;
    return (T_urtodf[c * 18 + m] * N_SLICE2 + T_frtobr[slice * 18 + m]) * 2 + PARITY_MOVE[parity][m];
}

void init_tables(void) {
    if (tables_ready) return;
    for (int m = 0; m < 18; m++) IN_MOVES2[m] = 0;
    for (int i = 0; i < 10; i++) IN_MOVES2[MOVES2[i]] = 1;

    build_move_table_coord(N_TWIST, twist_get, twist_set, T_twist);
    build_move_table_coord(N_FLIP, flip_get, flip_set, T_flip);
    build_move_table_perm(0, 8, 11, 1, N_FRTOBR, T_frtobr);
    build_move_table_perm(1, 0, 5, 0, N_URFTODLF, T_urftodlf);
    build_move_table_perm(0, 0, 5, 0, N_URTODF, T_urtodf);
    build_move_table_perm(0, 0, 2, 0, N_URTOUL, T_urtoul);
    build_move_table_perm(0, 3, 5, 0, N_UBTODF, T_ubtodf);

    /* merge: 336 x 336 */
    {
        i32 epa[12], epb[12];
        for (int x = 0; x < 336; x++) {
            for (int y = 0; y < 336; y++) {
                for (int k = 0; k < 12; k++) { epa[k] = -1; epb[k] = -1; }
                perm_set(0, 0, 2, 0, x, epa);
                perm_set(0, 3, 5, 0, y, epb);
                i32 v;
                int conflict = 0;
                for (int i = 0; i < 8; i++) {
                    if (epa[i] != -1) {
                        if (epb[i] != -1) { conflict = 1; break; }
                        epb[i] = epa[i];
                    }
                }
                v = conflict ? -1 : perm_get(0, 0, 5, 0, epb);
                T_merge[x * 336 + y] = v;
            }
        }
    }

    {
        i32 all18[18];
        for (int i = 0; i < 18; i++) all18[i] = i;
        build_pruning(N_SLICE1 * N_TWIST, all18, 18, next_sliceTwist, P_sliceTwist);
        build_pruning(N_SLICE1 * N_FLIP, all18, 18, next_sliceFlip, P_sliceFlip);
        build_pruning(N_SLICE2 * N_URFTODLF * N_PARITY, MOVES2, 10, next_sliceURFtoDLFParity, P_sliceURFtoDLFParity);
        build_pruning(N_SLICE2 * N_URTODF * N_PARITY, MOVES2, 10, next_sliceURtoDFParity, P_sliceURtoDFParity);
    }
    /* Phase-1 slice transitions: T_slice1[slice][m] = slice after m. */
    for (int s = 0; s < N_SLICE1; s++) {
        for (int m = 0; m < 18; m++) {
            T_slice1[s * 18 + m] = (u16)(T_frtobr[s * 24 * 18 + m] / 24);
        }
    }
    tables_ready = 1;
}

/* ---- NEXT move lists ---- */
static i32 N1[7][18]; /* padded with -1 */
static i32 N1len[7];
static i32 N2[7][10];
static i32 N2len[7];
static int next_ready = 0;

static void build_next(void) {
    if (next_ready) return;
    for (int last = 0; last < 7; last++) {
        int c = 0;
        for (int face = 0; face < 6; face++) {
            if (last == 6 || (face != last && face != last - 3)) {
                N1[last][c++] = face * 3;
                N1[last][c++] = face * 3 + 1;
                N1[last][c++] = face * 3 + 2;
            }
        }
        N1len[last] = c;
        for (int k = c; k < 18; k++) N1[last][k] = -1;
        c = 0;
        for (int mi = 0; mi < 10; mi++) {
            int m = MOVES2[mi];
            int face = m / 3;
            if (last == 6 || (face != last && face != last - 3)) N2[last][c++] = m;
        }
        N2len[last] = c;
        for (int k = c; k < 10; k++) N2[last][k] = -1;
    }
    next_ready = 1;
}

/* ---- the search ---- */
static i32 curN1[7][18];
static i32 curN2[7][10];

static i32 path_[64];
static i32 best_[64];
static i32 bestLen_;
static i64 spent_;
static i64 nodes_budget_;
static int stop_;
static int first_;
static i32 flip0_, twist0_, frtobr0_, slice0_, parity0_, urftodlf0_, urtoul0_, ubtodf0_;

static inline int dist1(int flip, int twist, int slice) {
    int a = P_sliceFlip[N_SLICE1 * flip + slice];
    int b = P_sliceTwist[N_SLICE1 * twist + slice];
    return a > b ? a : b;
}

static inline int dist2(int urtodf, int urftodlf, int frtobr, int parity) {
    int a = P_sliceURtoDFParity[(N_SLICE2 * urtodf + frtobr) * 2 + parity];
    int b = P_sliceURFtoDLFParity[(N_SLICE2 * urftodlf + frtobr) * 2 + parity];
    return a > b ? a : b;
}

static int phase2(int depth, int togo, int urtodf, int urftodlf, int frtobr, int parity, int last) {
    spent_++;
    if (spent_ > nodes_budget_) { stop_ = 1; return 0; }
    if (togo == 0) return dist2(urtodf, urftodlf, frtobr, parity) == 0;
    if (dist2(urtodf, urftodlf, frtobr, parity) > togo) return 0;
    i32 *next = curN2[last];
    int n = N2len[last];
    for (int k = 0; k < n; k++) {
        int m = next[k];
        path_[depth] = m;
        if (phase2(depth + 1, togo - 1, T_urtodf[urtodf * 18 + m], T_urftodlf[urftodlf * 18 + m], T_frtobr[frtobr * 18 + m], PARITY_MOVE[parity][m], m / 3)) return 1;
        if (stop_) return 0;
    }
    return 0;
}

static void start_phase2(int d1) {
    int urftodlf = urftodlf0_;
    int frtobr = frtobr0_;
    int parity = parity0_;
    int urtoul = urtoul0_;
    int ubtodf = ubtodf0_;
    for (int i = 0; i < d1; i++) {
        int m = path_[i];
        urftodlf = T_urftodlf[urftodlf * 18 + m];
        frtobr = T_frtobr[frtobr * 18 + m];
        parity = PARITY_MOVE[parity][m];
        urtoul = T_urtoul[urtoul * 18 + m];
        ubtodf = T_ubtodf[ubtodf * 18 + m];
    }
    int urtodf = T_merge[urtoul * 336 + ubtodf];
    int last = d1 == 0 ? 6 : path_[d1 - 1] / 3;
    int d2min = dist2(urtodf, urftodlf, frtobr, parity);
    for (int d2 = d2min; d1 + d2 < bestLen_; d2++) {
        if (phase2(d1, d2, urtodf, urftodlf, frtobr, parity, last)) {
            for (int i = 0; i < d1 + d2; i++) best_[i] = path_[i];
            bestLen_ = d1 + d2;
            if (first_) stop_ = 1;
            return;
        }
        if (stop_) return;
    }
}

static void phase1(int depth, int togo, int flip, int twist, int slice, int last) {
    spent_++;
    if (spent_ > nodes_budget_) { stop_ = 1; return; }
    if (togo == 0) {
        if (dist1(flip, twist, slice) == 0 && (depth == 0 || !IN_MOVES2[path_[depth - 1]])) start_phase2(depth);
        return;
    }
    if (dist1(flip, twist, slice) > togo) return;
    i32 *next = curN1[last];
    int n = N1len[last];
    for (int k = 0; k < n; k++) {
        int m = next[k];
        path_[depth] = m;
        phase1(depth + 1, togo - 1, T_flip[flip * 18 + m], T_twist[twist * 18 + m], T_slice1[slice * 18 + m], m / 3);
        if (stop_) return;
    }
}

/* JS order(): shuffle with seed. r starts at seed*7919, r = (r*31+17) % 100003 each step. */
static void shuffle(i32 *arr, int len, int seed) {
    i32 r = seed * 7919;
    for (int i = len - 1; i > 0; i--) {
        int j = r % (i + 1);
        i32 t = arr[i]; arr[i] = arr[j]; arr[j] = t;
        r = (r * 31 + 17) % 100003;
    }
}

/* debug: dump the 8 root coordinates + a few table probes for comparison with the JS. */
void dbg_coords(const u8 *cp, const u8 *co, const u8 *ep, const u8 *eo, i32 *out) {
    init_tables();
    Cube c;
    cube_reset(&c);
    for (int i = 0; i < 8; i++) { c.cp[i] = cp[i]; c.co[i] = co[i]; }
    for (int i = 0; i < 12; i++) { c.ep[i] = ep[i]; c.eo[i] = eo[i]; }
    i32 epp[12], cpp[8];
    for (int k = 0; k < 12; k++) epp[k] = c.ep[k];
    for (int k = 0; k < 8; k++) cpp[k] = c.cp[k];
    out[0] = flip_get(&c);
    out[1] = twist_get(&c);
    out[2] = perm_get(0, 8, 11, 1, epp);
    out[3] = perm_get(1, 0, 5, 0, cpp);
    out[4] = perm_get(0, 0, 2, 0, epp);
    out[5] = perm_get(0, 3, 5, 0, epp);
    out[6] = corner_parity(&c);
    out[7] = T_merge[perm_get(0, 0, 2, 0, epp) * 336 + perm_get(0, 3, 5, 0, epp)];
    out[8] = dist1(out[0], out[1], out[2] / 24);
    out[9] = T_twist[out[1] * 18 + 3];
    out[10] = T_frtobr[(out[2] / 24) * 24 * 18 + 3];
    out[11] = T_twist[0 * 18 + 3];   /* twist after R on solved: should match JS */
    out[12] = T_twist[0 * 18 + 3 + 1];
    out[13] = P_sliceTwist[0];
    out[14] = P_sliceTwist[N_SLICE1 * out[1] + out[2] / 24];
    out[15] = P_sliceFlip[N_SLICE1 * out[0] + out[2] / 24];
    out[16] = P_sliceURtoDFParity[(N_SLICE2 * 0 + 0) * 2 + 0];
    out[17] = P_sliceURFtoDLFParity[(N_SLICE2 * out[3] + out[2] % 24) * 2 + out[6]];
}

int search(const u8 *cp, const u8 *co, const u8 *ep, const u8 *eo,
           int maxLength, i64 nodes, int first, int seed,
           i32 *outMoves, i64 *outNodes) {
    init_tables();
    build_next();
    for (int last = 0; last < 7; last++) {
        for (int k = 0; k < N1len[last]; k++) curN1[last][k] = N1[last][k];
        for (int k = 0; k < N2len[last]; k++) curN2[last][k] = N2[last][k];
        if (seed != 0) {
            shuffle(curN1[last], N1len[last], seed);
            shuffle(curN2[last], N2len[last], seed);
        }
    }

    Cube c;
    cube_reset(&c);
    for (int i = 0; i < 8; i++) { c.cp[i] = cp[i]; c.co[i] = co[i]; }
    for (int i = 0; i < 12; i++) { c.ep[i] = ep[i]; c.eo[i] = eo[i]; }

    flip0_ = flip_get(&c);
    twist0_ = twist_get(&c);
    {
        i32 epp[12];
        for (int k = 0; k < 12; k++) epp[k] = c.ep[k];
        frtobr0_ = perm_get(0, 8, 11, 1, epp);
        urtoul0_ = perm_get(0, 0, 2, 0, epp);
        ubtodf0_ = perm_get(0, 3, 5, 0, epp);
    }
    slice0_ = frtobr0_ / 24;
    parity0_ = corner_parity(&c);
    {
        i32 cpp[8];
        for (int k = 0; k < 8; k++) cpp[k] = c.cp[k];
        urftodlf0_ = perm_get(1, 0, 5, 0, cpp);
    }

    spent_ = 0;
    stop_ = 0;
    bestLen_ = maxLength + 1;
    nodes_budget_ = nodes;
    first_ = first;

    for (int d1 = 0; d1 < bestLen_; d1++) {
        if (stop_) break;
        phase1(0, d1, flip0_, twist0_, slice0_, 6);
    }

    int n = bestLen_ <= maxLength ? bestLen_ : 0;
    for (int i = 0; i < n; i++) outMoves[i] = best_[i];
    *outNodes = spent_ > nodes_budget_ ? nodes_budget_ : spent_;
    return n;
}
