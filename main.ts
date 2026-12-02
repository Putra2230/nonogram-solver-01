// Nonogram solver for make.fun's "Build the best nonogram solver, 2 December 2026".
// One program, node /bot/main.ts on Node 22, answers a whole set (i001..i010) in one
// run: it reads /input/<id>/puzzle.txt and writes /output/<id>/solution.txt.
//
// Method (written from scratch for this entry):
//   1. Exact line solving: for every row and column, a forward/backward
//      dynamic program over the clue's blocks finds every cell all
//      consistent placements agree on. Lines are re-solved to a fixed
//      point with dirty flags, so a trial that sets one cell re-solves
//      only its row and column first.
//   2. Probing: every unknown cell is tried filled and empty; a value
//      that contradicts is ruled out, and the cells both trials agree on
//      are kept. Whole passes repeat until a full pass moves nothing.
//   3. Depth-first search: probing runs at every node, then the search
//      branches on the first unknown cell of the line with the fewest
//      unknown cells, filled first. This is what cracks puzzles line
//      solving alone cannot finish.
// Every budget is counted in work units (line solves, search nodes),
// never in wall-clock time, so two executions write the same bytes.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

// Work budgets, in counted units, shared deterministically across the set.
// A puzzle that the exact search cannot crack must not eat the whole budget:
// each puzzle takes at most PER_PUZZLE_WORK, and a reserve is kept for the
// puzzles still to come, so the last puzzle always gets its share.
const TOTAL_WORK = 700000;
const PER_PUZZLE_WORK = 120000;
const RESERVE_PER_REMAINING = 20000;
const MAX_SEARCH_NODES_PER_PUZZLE = 20000;

let workLeft = TOTAL_WORK;

function parsePuzzle(text) {
  const lines = text.trim().split('\n');
  const [width, height] = lines[0].split(' ').map(Number);
  const clue = (l) => (l.trim() === '0' ? [] : l.trim().split(' ').map(Number));
  return {
    width,
    height,
    rows: lines.slice(1, 1 + height).map(clue),
    cols: lines.slice(1 + height, 1 + height + width).map(clue),
  };
}

// One line solved exactly: `line` (UNKNOWN/FILLED/EMPTY cells) against `clue`.
// Writes the cells every consistent placement agrees on into `out` and returns
// true, or returns false when no placement fits (a contradiction).
function solveLine(line, clue, out) {
  const L = line.length;
  const k = clue.length;
  const prefF = new Int32Array(L + 1);
  const prefE = new Int32Array(L + 1);
  for (let i = 0; i < L; i++) {
    prefF[i + 1] = prefF[i] + (line[i] === FILLED ? 1 : 0);
    prefE[i + 1] = prefE[i] + (line[i] === EMPTY ? 1 : 0);
  }
  const noFilled = (a, b) => prefF[b] - prefF[a] === 0;
  const noEmpty = (a, b) => prefE[b] - prefE[a] === 0;
  // Block j of length len placed at s fits the known cells and its neighbours.
  const fitsBlock = (j, s) => {
    const len = clue[j];
    if (s + len > L) return false;
    if (!noEmpty(s, s + len)) return false;
    if (j > 0 && (s < 1 || line[s - 1] === FILLED)) return false;
    if (j < k - 1 && (s + len >= L || line[s + len] === FILLED)) return false;
    return true;
  };
  // fwd[j * (L + 1) + i]: blocks 0..j-1 fit in [0, i).
  const W1 = L + 1;
  const fwd = new Uint8Array((k + 1) * W1);
  for (let i = 0; i <= L; i++) fwd[i] = noFilled(0, i) ? 1 : 0;
  for (let j = 1; j <= k; j++) {
    const len = clue[j - 1];
    for (let i = 1; i <= L; i++) {
      let ok = fwd[j * W1 + i - 1] === 1 && line[i - 1] !== FILLED;
      const s = i - len;
      if (!ok && s >= 0 && fitsBlock(j - 1, s)) {
        ok = j - 1 === 0 ? fwd[s] === 1 : fwd[(j - 1) * W1 + s - 1] === 1;
      }
      fwd[j * W1 + i] = ok ? 1 : 0;
    }
  }
  if (fwd[k * W1 + L] !== 1) return false;
  // bwd[j * (L + 2) + i]: blocks j..k-1 fit in [i, L).
  const W2 = L + 2;
  const bwd = new Uint8Array((k + 1) * W2);
  for (let i = 0; i <= L; i++) bwd[k * W2 + i] = noFilled(i, L) ? 1 : 0;
  for (let j = k - 1; j >= 0; j--) {
    const len = clue[j];
    for (let i = L - 1; i >= 0; i--) {
      let ok = line[i] !== FILLED && bwd[j * W2 + i + 1] === 1;
      const e = i + len;
      if (!ok && e <= L && fitsBlock(j, i)) {
        ok = j === k - 1 ? bwd[k * W2 + e] === 1 : bwd[(j + 1) * W2 + e + 1] === 1;
      }
      bwd[j * W2 + i] = ok ? 1 : 0;
    }
  }
  const canEmpty = new Uint8Array(L);
  for (let c = 0; c < L; c++) {
    // A cell already known filled can never be empty: the fwd/bwd split below
    // does not look at the cell itself, so it must be skipped here, or the
    // solver would unset filled cells and oscillate forever.
    if (line[c] === FILLED) continue;
    for (let j = 0; j <= k; j++) {
      if (fwd[j * W1 + c] === 1 && bwd[j * W2 + c + 1] === 1) {
        canEmpty[c] = 1;
        break;
      }
    }
  }
  const fillMark = new Int32Array(L + 1);
  for (let j = 0; j < k; j++) {
    const len = clue[j];
    for (let s = 0; s + len <= L; s++) {
      if (!fitsBlock(j, s)) continue;
      // A block after the first needs a separator cell before it: with no
      // room for one (s === 0) it cannot start here.
      const left = j === 0 ? fwd[s] === 1 : s >= 1 && fwd[j * W1 + s - 1] === 1;
      if (!left) continue;
      const e = s + len;
      const right = j === k - 1 ? bwd[k * W2 + e] === 1 : bwd[(j + 1) * W2 + e + 1] === 1;
      if (!right) continue;
      fillMark[s]++;
      fillMark[e]--;
    }
  }
  let run = 0;
  for (let c = 0; c < L; c++) {
    run += fillMark[c];
    const canFill = run > 0;
    const canBeEmpty = canEmpty[c] === 1;
    if (!canFill && !canBeEmpty) return false;
    if (line[c] === FILLED && !canFill) return false;
    if (line[c] === EMPTY && !canBeEmpty) return false;
    out[c] = canFill && canBeEmpty ? UNKNOWN : canFill ? FILLED : EMPTY;
  }
  return true;
}

// Line solving to a fixed point on `grid` (changed in place). Returns
// 'solved' | 'stuck' | 'contradiction'; `budget` counts line solves spent.
// With `dirtyRows`/`dirtyCols` given, only those lines are (re-)solved first,
// so a trial that sets one cell costs a few line solves instead of a full pass.
function propagate(puzzle, grid, budget, dirtyRows = null, dirtyCols = null) {
  const { width: W, height: H, rows, cols } = puzzle;
  const rowDirty = dirtyRows ?? new Uint8Array(H).fill(1);
  const colDirty = dirtyCols ?? new Uint8Array(W).fill(1);
  const rowBuf = new Int8Array(W);
  const rowOut = new Int8Array(W);
  const colBuf = new Int8Array(H);
  const colOut = new Int8Array(H);
  let spent = 0;
  for (let more = true; more; ) {
    more = false;
    for (let y = 0; y < H; y++) {
      if (!rowDirty[y]) continue;
      rowDirty[y] = 0;
      let unknown = 0;
      for (let x = 0; x < W; x++) {
        rowBuf[x] = grid[y * W + x];
        if (rowBuf[x] === UNKNOWN) unknown++;
      }
      if (unknown === 0) continue;
      if (++spent > budget) return { status: 'stuck', spent };
      if (!solveLine(rowBuf, rows[y], rowOut)) return { status: 'contradiction', spent };
      for (let x = 0; x < W; x++) {
        if (rowOut[x] !== rowBuf[x]) {
          grid[y * W + x] = rowOut[x];
          colDirty[x] = 1;
          more = true;
        }
      }
    }
    for (let x = 0; x < W; x++) {
      if (!colDirty[x]) continue;
      colDirty[x] = 0;
      let unknown = 0;
      for (let y = 0; y < H; y++) {
        colBuf[y] = grid[y * W + x];
        if (colBuf[y] === UNKNOWN) unknown++;
      }
      if (unknown === 0) continue;
      if (++spent > budget) return { status: 'stuck', spent };
      if (!solveLine(colBuf, cols[x], colOut)) return { status: 'contradiction', spent };
      for (let y = 0; y < H; y++) {
        if (colOut[y] !== colBuf[y]) {
          grid[y * W + x] = colOut[y];
          rowDirty[y] = 1;
          more = true;
        }
      }
    }
  }
  for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) return { status: 'stuck', spent };
  return { status: verify(puzzle, grid) ? 'solved' : 'contradiction', spent };
}

function lineClue(cells) {
  const out = [];
  let n = 0;
  for (const c of cells) {
    if (c === FILLED) n++;
    else if (n > 0) {
      out.push(n);
      n = 0;
    }
  }
  if (n > 0) out.push(n);
  return out;
}

function verify(puzzle, grid) {
  const { width: W, height: H, rows, cols } = puzzle;
  const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
  for (let y = 0; y < H; y++) {
    if (!same(lineClue(grid.subarray(y * W, (y + 1) * W)), rows[y])) return false;
  }
  for (let x = 0; x < W; x++) {
    if (!same(lineClue(Array.from({ length: H }, (_, y) => grid[y * W + x])), cols[x])) return false;
  }
  return true;
}

function countUnknown(grid) {
  let n = 0;
  for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) n++;
  return n;
}

// Line solving with one cell set, on a copy: the copy and its status. Only the
// set cell's row and column start dirty, so a trial costs a few line solves.
function trial(puzzle, grid, cell, value, budget) {
  const g = grid.slice();
  g[cell] = value;
  const { width: W, height: H } = puzzle;
  const dr = new Uint8Array(H);
  const dc = new Uint8Array(W);
  dr[(cell / W) | 0] = 1;
  dc[cell % W] = 1;
  const r = propagate(puzzle, g, budget, dr, dc);
  return { grid: g, status: r.status, spent: r.spent };
}

// Probing on `grid` (changed in place): line solving, then every unknown cell
// tried filled and empty; a value that contradicts is ruled out, the cells
// both trials agree on are kept, and whole passes repeat until a full pass
// moves nothing. Bounded by `budget` line solves.
// Returns 'solved' | 'stuck' | 'contradiction'.
function probe(puzzle, grid, budget) {
  let spent = 0;
  let r = propagate(puzzle, grid, budget);
  spent += r.spent;
  if (r.status !== 'stuck' || spent >= budget) return { status: r.status, spent };
  for (let moved = true; moved; ) {
    moved = false;
    for (let cell = 0; cell < grid.length; cell++) {
      if (grid[cell] !== UNKNOWN) continue;
      const a = trial(puzzle, grid, cell, FILLED, budget - spent);
      spent += a.spent;
      if (a.status === 'solved') {
        grid.set(a.grid);
        return { status: 'solved', spent };
      }
      const b = trial(puzzle, grid, cell, EMPTY, budget - spent);
      spent += b.spent;
      if (spent >= budget) return { status: 'stuck', spent };
      if (b.status === 'solved' && a.status === 'contradiction') {
        grid.set(b.grid);
        return { status: 'solved', spent };
      }
      if (a.status === 'contradiction' && b.status === 'contradiction') return { status: 'contradiction', spent };
      let changed = false;
      if (a.status === 'contradiction') {
        grid.set(b.grid);
        changed = true;
      } else if (b.status === 'contradiction') {
        grid.set(a.grid);
        changed = true;
      } else {
        for (let i = 0; i < grid.length; i++) {
          if (grid[i] === UNKNOWN && a.grid[i] !== UNKNOWN && a.grid[i] === b.grid[i]) {
            grid[i] = a.grid[i];
            changed = true;
          }
        }
        if (changed) {
          const t = propagate(puzzle, grid, budget - spent);
          spent += t.spent;
          if (t.status !== 'stuck') return { status: t.status, spent };
        }
      }
      if (changed) moved = true;
    }
  }
  return { status: 'stuck', spent };
}

// The unknown cell to branch on: the first unknown cell of the line with
// the fewest unknown cells (rows first, then columns), in a fixed order.
function branchCell(puzzle, grid) {
  const { width: W, height: H } = puzzle;
  let best = -1;
  let bestCount = Infinity;
  for (let y = 0; y < H; y++) {
    let n = 0;
    let first = -1;
    for (let x = 0; x < W; x++) if (grid[y * W + x] === UNKNOWN) {
      n++;
      if (first < 0) first = y * W + x;
    }
    if (n > 0 && n < bestCount) {
      bestCount = n;
      best = first;
    }
  }
  for (let x = 0; x < W; x++) {
    let n = 0;
    let first = -1;
    for (let y = 0; y < H; y++) if (grid[y * W + x] === UNKNOWN) {
      n++;
      if (first < 0) first = y * W + x;
    }
    if (n > 0 && n < bestCount) {
      bestCount = n;
      best = first;
    }
  }
  return best;
}

// Depth-first search: at each node, probe (line solving plus cell trials),
// then branch on one cell, filled first. Returns a solved grid or null.
function search(puzzle, grid, budget) {
  let nodes = 0;
  let spent = 0;
  let out = false;
  const settle = (g) => {
    const r = probe(puzzle, g, budget - spent);
    spent += r.spent;
    if (spent >= budget) out = true;
    return r.status;
  };
  const visit = (g) => {
    if (out || nodes >= MAX_SEARCH_NODES_PER_PUZZLE) return null;
    nodes++;
    const status = settle(g);
    if (out || status === 'contradiction') return null;
    if (status === 'solved') return g;
    const cell = branchCell(puzzle, g);
    if (cell < 0) return null;
    for (const v of [FILLED, EMPTY]) {
      const g2 = g.slice();
      g2[cell] = v;
      const found = visit(g2);
      if (found) return found;
      if (out) return null;
    }
    return null;
  };
  const solved = visit(grid.slice());
  return { grid: solved, spent, nodes };
}

function solvePuzzle(puzzle, budget) {
  const grid = new Int8Array(puzzle.width * puzzle.height);
  const p = probe(puzzle, grid, budget);
  workLeft -= p.spent;
  if (p.status === 'solved') return { grid, solved: true, phase: 'probe' };
  if (p.status === 'contradiction') return { grid, solved: false, phase: 'probe-contradiction' };
  // The search shares the puzzle's one budget with the root probe: what the
  // probe spent is gone, so a puzzle cannot spend its budget twice over.
  const remaining = Math.min(budget - p.spent, workLeft);
  if (remaining <= 0) return { grid, solved: false, phase: 'probe-only', nodes: 0 };
  const s = search(puzzle, grid, remaining);
  workLeft -= s.spent;
  if (s.grid) return { grid: s.grid, solved: true, phase: 'search', nodes: s.nodes };
  return { grid, solved: false, phase: 'unsolved', nodes: s.nodes };
}

function gridText(puzzle, grid) {
  const { width: W, height: H } = puzzle;
  const lines = [];
  for (let y = 0; y < H; y++) {
    let s = '';
    for (let x = 0; x < W; x++) s += grid[y * W + x] === FILLED ? '#' : '.';
    lines.push(s);
  }
  return lines.join('\n') + '\n';
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const ids = readdirSync(I).sort();
ids.forEach((id, i) => {
  let puzzle;
  try {
    puzzle = parsePuzzle(readFileSync(join(I, id, 'puzzle.txt'), 'utf8'));
  } catch {
    // A malformed puzzle file must not abort the rest of the set: skip it
    // (it scores 0) and keep answering the remaining instances.
    return;
  }
  // Keep a reserve for the puzzles still to come, so a hard puzzle cannot
  // starve the rest of the set.
  const reserve = RESERVE_PER_REMAINING * (ids.length - i - 1);
  // Small and medium puzzles are the ones the exact search cracks, so they
  // get the full per-puzzle budget; the 60-70 ones resist it within any
  // budget the 60-second wall allows, so they get a smaller share instead
  // of eating time for nothing.
  const cap = puzzle.width * puzzle.height <= 2500 ? PER_PUZZLE_WORK : 60000;
  const budget = Math.max(0, Math.min(cap, workLeft - reserve));
  let grid;
  try {
    ({ grid } = solvePuzzle(puzzle, budget));
  } catch {
    // Never let one puzzle abort the set: answer it with an empty grid
    // (valid format, 0 points) and keep solving the rest.
    grid = new Int8Array(puzzle.width * puzzle.height);
  }
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'solution.txt'), gridText(puzzle, grid));
});
