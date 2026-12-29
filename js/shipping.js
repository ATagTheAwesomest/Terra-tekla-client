// Pure helpers for Shipping on live PowerFab data (see js/pf-loads.js for the
// shapes). No DOM, storage or requests here.

import { normalizeMark } from './parts.js';

// A scanned or typed mark as PowerFab spells it: trimmed, upper case, without
// the trailing "-" older loads used to flag hand-typed marks.
export function cleanMark(raw) {
  return normalizeMark(raw).replace(/-+$/, '');
}

// "52312003-4" is mark 52312003 with a quantity of 4. Only a whole number after
// the last "-" counts, so a mark like 1001-C1, 1001-1 (if that is itself a mark,
// which the caller checks first) or a hand-typed 1099-X1- is not a quantity.
export function splitMarkQty(raw) {
  const m = /^(.+)-(\d{1,3})$/.exec(normalizeMark(raw));
  if (!m) return null;
  const qty = Number(m[2]);
  const mark = cleanMark(m[1]);
  if (!mark || qty < 1) return null;
  return { mark, qty };
}

export function findLoad(loads, id) {
  return loads.find((l) => l.id === id) ?? null;
}

// Sequences on a load, as PowerFab numbers them (not read from the mark).
export function loadSequences(load) {
  const seqs = new Set((load?.items ?? []).map((it) => it.sequence).filter(Boolean));
  return [...seqs].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
}

// The load's first piece of `mark` on it but not all loaded yet, in `sequence`
// when one is given.
export function toLoad(load, mark, sequence = null) {
  return (load?.items ?? []).find((it) => it.mark === mark && it.loaded < it.qty
    && (sequence === null || it.sequence === sequence)) ?? null;
}

// The load's last piece of `mark` (and `sequence`) that is on the truck and not
// returned: the one a stack row stands for when it is deleted.
export function lastLoaded(load, mark, sequence = null) {
  return [...(load?.items ?? [])].reverse().find((it) => it.mark === mark && it.loaded - it.returned > 0
    && (sequence === null || it.sequence === sequence)) ?? null;
}

// Totals of one stack of scanned pieces (js/stack-store.js entries).
export function stackTotals(stack) {
  return {
    pieces: stack.items.length,
    weight: stack.items.reduce((n, entry) => n + (Number(entry.weight) || 0), 0),
  };
}

// The remaining row a scan of `mark` assigns from: the lowest sequence with a
// piece left. PowerFab's QuantityRemaining already leaves out pieces assigned
// to any load (checked on EPM-001), so a piece can never be added more times
// than the job has it. Returns { row } or { reason } explaining why none is.
// `sequence`, when given (a piece code's list says which), is taken first.
export function pickRemaining(mark, remaining, loads, sequence = null) {
  const left = remaining.filter((r) => r.mark === mark && r.remaining > 0);
  const row = (sequence && left.find((r) => r.sequence === sequence))
    || left.sort((a, b) => a.sequence.localeCompare(b.sequence, 'en', { numeric: true }))[0];
  if (row) return { row };
  const onLoads = loads.filter((l) => l.items.some((it) => it.mark === mark));
  if (!onLoads.length) return { reason: remaining.some((r) => r.mark === mark) ? 'none-left' : 'not-on-job' };
  return { reason: onLoads.every((l) => l.shipped) ? 'shipped' : 'on-other-loads' };
}

// How many more of `mark` a load can take: pieces already on it and not
// loaded, plus what the job has left that isn't on any load.
export function leftToLoad(load, mark, remaining) {
  const waiting = (load?.items ?? []).filter((it) => it.mark === mark).reduce((n, it) => n + Math.max(0, it.qty - it.loaded), 0);
  const rest = remaining.filter((r) => r.mark === mark).reduce((n, r) => n + Math.max(0, r.remaining), 0);
  return waiting + rest;
}

// After assigning `qty` of a remaining row, what PowerFab now has left. Saves
// re-reading the whole (large) remaining list on every scan.
export function takeRemaining(remaining, row, qty = 1) {
  return remaining.map((r) => (r === row ? { ...r, remaining: Math.max(0, r.remaining - qty) } : r));
}

// A load with some of its rows taken from `fresh`, the same load as a PowerFab write answered it
// (ProductionControlLoadMaterial_Add and _Load answer the load they changed, with its material):
// the rows `pick(row)` chooses are updated, or added when the load didn't have them yet. Saves
// reading every load of the job again after each scan. Rows a write answered without a load count
// (QuantityLoaded) keep the count this device had.
export function mergeLoadRows(load, fresh, pick) {
  if (!load || !fresh) return load;
  const items = load.items.map((it) => ({ ...it }));
  for (const f of fresh.items.filter(pick)) {
    const have = items.find((it) => it.truckId === f.truckId);
    if (!have) items.push({ ...f });
    else Object.assign(have, { qty: f.qty }, f.loads.length || f.loaded ? { loaded: f.loaded, loads: f.loads } : {});
  }
  return {
    ...load,
    items,
    pieces: items.reduce((n, it) => n + it.qty, 0),
    loaded: items.reduce((n, it) => n + it.loaded, 0),
    weight: Math.round(items.reduce((n, it) => n + it.qty * it.weightEach, 0) * 100) / 100,
  };
}

// One more piece of a row loaded, when PowerFab's answer didn't say (see mergeLoadRows).
export function markLoaded(load, truckId, qty = 1) {
  if (!load) return load;
  const items = load.items.map((it) => (it.truckId === truckId ? { ...it, loaded: Math.min(it.qty, it.loaded + qty) } : it));
  return { ...load, items, loaded: items.reduce((n, it) => n + it.loaded, 0) };
}

// Where the job's pieces of `mark` sit on loads other than `exceptId`:
// "Load 3: 2 (shipped Oct 2); Load 5: 1".
export function claimsText(mark, loads, exceptId = null) {
  return loads.filter((l) => l.id !== exceptId).map((l) => {
    const qty = l.items.filter((it) => it.mark === mark).reduce((n, it) => n + it.qty, 0);
    return qty ? `Load ${l.number}: ${qty}${l.shipped ? ` (shipped${l.shipDate ? ` ${l.shipDate}` : ''})` : ''}` : '';
  }).filter(Boolean).join('; ');
}

// Transmittals under this many lbs get a piece count on the load (shipping often takes a small TL whole).
export const SMALL_TL_LBS = 100000;

// How many pieces of each small transmittal are on a load: [{ tl, onLoad, of }], in TL order.
// tlOf(mark) is the mark's TL ('' for none); totals is Map(TL -> { pieces, weight }) from the BOM.
export function transmittalCounts(load, tlOf, totals, limit = SMALL_TL_LBS) {
  const on = new Map();
  for (const it of load?.items ?? []) {
    const tl = tlOf(it.mark);
    if (tl) on.set(tl, (on.get(tl) ?? 0) + it.qty);
  }
  return [...on.entries()]
    .filter(([tl]) => totals.get(tl)?.weight > 0 && totals.get(tl).weight < limit)
    .sort(([a], [b]) => a.localeCompare(b, 'en', { numeric: true }))
    .map(([tl, n]) => ({ tl, onLoad: n, of: totals.get(tl).pieces }));
}

// Totals for the header and the side panel.
export function loadTotals(load) {
  const items = load?.items ?? [];
  return {
    pieces: items.reduce((n, it) => n + it.qty, 0),
    loaded: items.reduce((n, it) => n + it.loaded, 0),
    weight: items.reduce((n, it) => n + it.qty * it.weightEach, 0),
  };
}

// Running count of each mark across the load, in stack then row order, against
// how many of that mark are on the load: Map(entryId -> { n, of }).
export function pieceCounts(state) {
  const totals = new Map();
  for (const stack of state.stacks) for (const e of stack.items) totals.set(e.mark, (totals.get(e.mark) ?? 0) + 1);
  const seen = new Map();
  const counts = new Map();
  for (const stack of state.stacks) {
    for (const e of stack.items) {
      const n = (seen.get(e.mark) ?? 0) + 1;
      seen.set(e.mark, n);
      counts.set(e.id, { n, of: totals.get(e.mark) });
    }
  }
  return counts;
}

// Sequences in one stack, sorted the way PowerFab numbers them.
export function stackSequences(stack) {
  return [...new Set(stack.items.map((e) => e.sequence).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
}

export function formatWeight(lbs) {
  return `${Math.round(lbs).toLocaleString('en-US')} lbs`;
}
