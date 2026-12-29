// Shipping screen on live PowerFab data, laid out and scanned the way
// terra-loads-web works. Opening Shipping for the current job reads every load
// on the job and lists them in the Loads window; the picked load fills the
// workspace with its stacks.
//
// A scan puts the piece on the load: it is assigned to the load in PowerFab
// (when it isn't already) and loaded in the same step, then added to the
// bottom of the active stack. There is no separate assign or load step: if
// PowerFab refuses either half, the assign is undone and a warning says why.
// Deleting a piece or a stack (a hold) takes the pieces off the load.
//
// Truck check (js/check-ui.js) turns the stacks into a checklist, as in
// terra-loads-web; while it is on, scans only check pieces off.
// Every change is a PowerFab write through the API (js/pf-loads.js), followed
// by a fresh read of the loads. The stacks themselves (names, order, which
// piece is in which stack, who scanned it) are kept on terra-tekla-server
// (js/stack-store.js), so every iPad on the load sees them change at once, and
// are never sent to PowerFab. When another iPad changes the open load, its
// stacks show the change straight away and PowerFab is read again for the
// numbers.
//
// A scan shows as a "sending" row on every iPad as soon as it is made, then
// becomes the piece once PowerFab has loaded it, or goes with a warning and
// the bad sound if PowerFab refuses. Scans run one at a time in order, so a
// fast scanner can't race two writes.

import { escapeHtml, toast } from './app.js';
import { fetchParts, findCode as lookupCode, getConfig } from './api.js';
import { getCurrentJob, onCurrentJobChange, openJobPicker } from './current-job.js';
import { checkSummary } from './check.js';
import { initCheck, primeSound, renderCheck, submitCheck } from './check-ui.js';
import { bindHold } from './hold.js';
import * as live from './live.js';
import { clearResult, shortCode, showResult, stayAwake } from './handheld.js';
import { isMobile } from './mobile.js';
import * as bom from './job-bom.js';
import * as codes from './piece-codes.js';
import { jobKey } from './parts.js';
import * as pf from './pf-loads.js';
import { flashFeedback, focusScanner, openKeypad } from './scanner.js';
import * as stacks from './stack-store.js';
import { MAX_PALLET, pieceDetails } from './stack-ops.js';
import { initStacks, renderStacks } from './stacks-ui.js';
import { initPhotos, openPhotos, photoButton, photoOfButton, photosOn } from './photos-ui.js';
import { askPhotos } from './camera.js';
import { queuePhotos } from './photos.js';
import * as timing from './scan-timing.js';
import { claimsText, cleanMark, transmittalCounts, findLoad, formatWeight, lastLoaded, leftToLoad, loadSequences, loadTotals, markLoaded, mergeLoadRows, pickRemaining, splitMarkQty, takeRemaining, toLoad } from './shipping.js';

const $ = (sel) => document.querySelector(sel);

const SHIP_HOLD_MS = 3000;
const DELETE_HOLD_MS = 10000;
const ROW_HOLD_MS = 1500;
// A pallet needs at least this many photos of the whole stack (while photos are on).
export const PALLET_MIN_PHOTOS = 2;

// Everything Shipping knows, all of it read from PowerFab for the open job.
export const ship = {
  job: null,          // job number, e.g. "EPM-001"
  pcid: null,         // its ProductionControlID
  loads: [],          // pf.parseLoads()
  remaining: [],      // pf.parseRemaining()
  selectedId: null,   // ProductionControlLoadID in the workspace
  readAt: null,
  revs: new Map(),    // loadId -> the server's stack revision when that read started
  reading: false,
  error: '',
  busy: 0,            // writes in flight
};

// Truck check on: scans check pieces off instead of loading them.
let checking = false;
// "+ Pallet" tapped: the next scan (or keypad entry) is the pallet's mark.
let palletArmed = false;
// A piece code not on the job's list was scanned: { code, manual } waits for its piece's mark.
let pairing = null;
// "+ Code" pressed: the next scan is a custom barcode (a sticker of our own, any text), whatever the
// job's code pattern says. A barcode already on the list loads its piece; a new one then asks for
// its mark, like any new code.
let codeArmed = false;
let queue = Promise.resolve();
let readSeq = 0;

export function selectedLoad() {
  return findLoad(ship.loads, ship.selectedId);
}

// A stack change the store refuses (a shipped load) is only a warning: any
// PowerFab change has gone through either way.
function safely(fn) {
  try { return fn(); } catch (err) {
    toast(err.message, 5000);
    return null;
  }
}

// ---- Reading ---------------------------------------------------------------

// Reads the job's loads (and, with `remaining`, what is left to ship).
async function read({ remaining = false } = {}) {
  const seq = ++readSeq;
  const job = ship.job;
  if (!job) return;
  ship.reading = true;
  render();
  // What the server's stacks were before PowerFab is read: a stack change made
  // after this isn't undone by what this read finds (js/stack-store.js sync).
  const revs = new Map([...ship.loads.map((l) => [l.id, stacks.serverRev(l.id)])]);
  const revOf = (id) => revs.get(id) ?? stacks.serverRev(id);
  try {
    if (!ship.pcid) ship.pcid = (await pf.readJob(job)).pcid;
    const [loads, rest] = await Promise.all([
      pf.readLoads(ship.pcid),
      remaining || !ship.readAt ? pf.readRemaining(ship.pcid) : null,
      stacks.fetchJob(job),
    ]);
    if (seq !== readSeq || ship.job !== job) return;
    for (const l of loads) l.job = job;
    ship.revs = new Map(loads.map((l) => [l.id, revOf(l.id)]));
    ship.loads = loads;
    if (rest) ship.remaining = rest;
    ship.readAt = new Date();
    ship.error = '';
    if (!findLoad(loads, ship.selectedId)) ship.selectedId = loads.find((l) => !l.shipped)?.id ?? loads[0]?.id ?? null;
  } catch (err) {
    if (seq === readSeq) ship.error = err.message;
  } finally {
    if (seq === readSeq) ship.reading = false;
    render();
  }
  if (seq === readSeq && !ship.error) loadUnstacked();
}

// Pieces on the open load in PowerFab that aren't on the truck (assigned in
// PowerFab itself) aren't in any stack.
// On this app being on a load means loaded, so they are loaded in PowerFab
// and the next read puts them in a stack of their own (js/stack-store.js
// sync). Each piece is tried once per session: one PowerFab refuses gets the
// usual warning and is counted in a note, and scanning it tries again.
const autoTried = new Set(); // "loadId:truckId:loaded"
const autoRefused = new Map(); // loadId -> Set(truckId)

function loadUnstacked() {
  const load = selectedLoad();
  if (!load || load.shipped || ship.busy) return;
  const todo = load.items.filter((it) => it.loaded < it.qty && !autoTried.has(`${load.id}:${it.truckId}:${it.loaded}`));
  if (!todo.length) return;
  for (const it of todo) autoTried.add(`${load.id}:${it.truckId}:${it.loaded}`);
  const jobThen = ship.job;
  change(async () => {
    const current = openLoadFor(jobThen);
    if (current.id !== load.id) return;
    const refused = autoRefused.get(load.id) ?? new Set();
    autoRefused.set(load.id, refused);
    let n = 0;
    let firstErr = null;
    for (const it of todo) {
      try {
        await pf.loadMaterial(load.id, it, it.qty - it.loaded);
        refused.delete(it.truckId);
        n += it.qty - it.loaded;
      } catch (err) {
        refused.add(it.truckId);
        firstErr ??= Object.assign(err, { mark: it.mark });
      }
    }
    if (n) toast(`${n} piece${n === 1 ? '' : 's'} on load ${load.number} in PowerFab loaded into a new stack`, 4000);
    if (firstErr) {
      const more = todo.filter((it) => refused.has(it.truckId)).length - 1;
      throw Object.assign(firstErr, {
        title: 'PowerFab wouldn’t load a piece on this load',
        message: `${firstErr.message}${more > 0 ? ` (and ${more} more piece${more === 1 ? '' : 's'})` : ''}`,
      });
    }
  });
}

// Opens Shipping on a job: clears the old job's data and reads the new one.
export function openJob(job) {
  const number = job ? jobKey(job) : null;
  if (number === ship.job && ship.readAt) return read();
  Object.assign(ship, { job: number, pcid: null, loads: [], remaining: [], selectedId: null, readAt: null, error: '' });
  pairing = null;
  codeArmed = false;
  clearResult();
  render();
  if (number) codes.refresh(number).then(() => render());
  if (number) bom.refresh(number);
  if (number) readParts(number);
  return number ? read({ remaining: true }) : null;
}

// The job's part list marks (PowerFab's assemblies), read in the background: only to tell "none
// left to ship" from "not in PowerFab at all" when a scan is refused.
async function readParts(job) {
  ship.parts = null;
  try {
    const entry = await fetchParts(job);
    if (ship.job === job) ship.parts = new Set(entry.parts.map((p) => cleanMark(p.mark)));
  } catch { /* stays null: the refusal says less */ }
}

export function refresh() {
  if (ship.job) codes.refresh(ship.job);
  if (ship.job) bom.refresh(ship.job);
  return read({ remaining: true });
}

// ---- Writes ----------------------------------------------------------------

// Runs one PowerFab change, then re-reads. Changes queue behind each other.
// Resolves true when the write went through.
//
// `settle` (scans): the change has already put what PowerFab answered into ship.loads, so the job
// isn't read again after it. One read follows once the scanning stops for SETTLE_MS: reading every
// load and everything left on the job after every scan took several PowerFab calls each (PowerFab
// answers one call at a time, and those replies grow with every load the job ships), which is what
// made fast scanning fall further and further behind. Any other change reads first while a settle
// read is still owed, so it never works from numbers older than before.
const SETTLE_MS = 1500;
let settleTimer = null;
let settleRemaining = false;
let pendingWrites = 0;

function settleLater(remaining) {
  settleRemaining ||= remaining;
  clearTimeout(settleTimer);
  settleTimer = setTimeout(() => {
    if (ship.busy || pendingWrites) return settleLater(false);
    const r = takeSettle();
    if (r !== null) read({ remaining: r });
  }, SETTLE_MS);
}

// Whether a settle read is owed (null when not) and with `remaining`; it is then cancelled.
function takeSettle() {
  if (!settleTimer) return null;
  clearTimeout(settleTimer);
  settleTimer = null;
  const r = settleRemaining;
  settleRemaining = false;
  return r;
}

function change(fn, { remaining = false, settle = false, timed = null } = {}) {
  pendingWrites++;
  const run = async () => {
    pendingWrites--;
    ship.busy++;
    timing.began(timed);
    renderScanbar();
    try {
      if (!settle) {
        const owed = takeSettle();
        if (owed !== null) await read({ remaining: owed });
      }
      await fn();
      timing.finish(timed);
      return true;
    } catch (err) {
      timing.finish(timed, { ok: false, error: err.message });
      flashFeedback('bad');
      // Checks made here carry their own title; anything else came back from PowerFab.
      showBlock({ title: err.title ?? 'PowerFab refused that', mark: err.mark ?? '', message: err.message });
      if (settle) settleLater(remaining);
      return false;
    } finally {
      ship.busy--;
      if (settle) {
        settleLater(remaining);
        render();
      } else {
        const owed = takeSettle();
        await read({ remaining: remaining || Boolean(owed) });
      }
    }
  };
  const p = queue.then(run, run);
  queue = p.catch(() => {});
  return p;
}

// Puts a load as PowerFab answered a write into ship.loads (rows `pick` chooses).
function takeAnswer(loadId, reply, pick) {
  const fresh = pf.loadInReply(reply, loadId);
  if (!fresh) return false;
  ship.loads = ship.loads.map((l) => (l.id === loadId ? mergeLoadRows(l, fresh, pick) : l));
  return true;
}

// Checks the load picked when a change was queued is still the one to change.
function openLoadFor(jobThen, mark = '') {
  const load = selectedLoad();
  if (!load) throw new Error('Pick or create a load first.');
  // A scan queued before the job was switched must not land on the new job.
  if (ship.job !== jobThen) throw new Error(`The job changed before ${mark || 'that'} was sent. Do it again.`);
  if (load.shipped) {
    throw Object.assign(new Error(`Load ${load.number} has shipped. Unship it first to change it.`), { title: 'Load already shipped', mark });
  }
  return load;
}

// Puts one piece of `mark` on `load` and returns the PowerFab piece to load:
// one already on the load and not loaded yet, or else one assigned now from
// what the job has left (lowest sequence first).
// A piece code's list may say which sequence the piece is: that one is taken first.
// PowerFab's answer to the assign has the load with its rows, so the job's loads aren't read
// again; only when the answer doesn't have the new row (an older bridge) are they.
// What is left on the job may be out of date (another device took the last one): a refused
// assign reads it again and tries once more.
async function assignOne(load, mark, sequence = null, rec = null) {
  const waiting = (sequence && toLoad(load, mark, sequence)) || toLoad(load, mark);
  if (waiting) return waiting;
  let pick = pickRemaining(mark, ship.remaining, ship.loads, sequence);
  // (Not for a mark the job's part list doesn't have at all: a typo is refused at once.)
  const onJob = !ship.parts || ship.parts.has(mark);
  if (!pick.row && onJob && ship.readAt && Date.now() - ship.readAt > 2000) {
    await timing.step(rec, 'read left to ship', read({ remaining: true }));
    pick = pickRemaining(mark, ship.remaining, ship.loads, sequence);
  }
  if (!pick.row) throw blocked(mark, pick.reason);
  let reply;
  try {
    reply = await timing.step(rec, 'PowerFab assign', pf.addMaterial(load.id, pick.row));
  } catch (err) {
    if (!(err.status >= 400 && err.status < 500) || err.status === 401) throw err;
    // Refused: maybe it was taken a moment ago. Read what is left and try once more.
    await timing.step(rec, 'read left to ship', read({ remaining: true }));
    const current = findLoad(ship.loads, load.id) ?? load;
    const again = (sequence && toLoad(current, mark, sequence)) || toLoad(current, mark);
    if (again) return again;
    pick = pickRemaining(mark, ship.remaining, ship.loads, sequence);
    if (!pick.row) throw blocked(mark, pick.reason);
    reply = await timing.step(rec, 'PowerFab assign', pf.addMaterial(load.id, pick.row));
  }
  ship.remaining = takeRemaining(ship.remaining, pick.row);
  const row = pick.row;
  const ours = (it) => it.itemId === row.itemId && (!row.sequence || !it.sequence || it.sequence === row.sequence);
  let fresh = takeAnswer(load.id, reply, ours) ? findLoad(ship.loads, load.id) : null;
  let item = fresh && (toLoad(fresh, mark, row.sequence) ?? toLoad(fresh, mark));
  if (!item) {
    ship.loads = await timing.step(rec, 'read loads', pf.readLoads(ship.pcid));
    fresh = findLoad(ship.loads, load.id);
    item = toLoad(fresh, mark, row.sequence) ?? toLoad(fresh, mark);
  }
  if (!item) throw new Error(`${mark} was put on load ${load.number} but PowerFab didn’t list it to load. Refresh and scan it again.`);
  return item;
}

// What a scan of `raw` does on the open load: the piece is assigned to the
// load if it isn't already, loaded, and added to the bottom of the active
// stack. A mark PowerFab has none left of is refused with the reason.
// A manual entry (typed, not scanned) needs a photo first while photos are on.
export function scan(raw, { manual = false } = {}) {
  if (codeArmed) {
    codeArmed = false;
    renderScanbar();
    return customCode(raw, { manual });
  }
  if (palletArmed && !checking) {
    setPalletArmed(false);
    return startPallet(raw, { manual });
  }
  // "52312003-4" (a job mark with a quantity after it) is a pallet of 4 of that mark, with the
  // count already given so the keypad isn't asked. A scan that is itself a mark is never split.
  const qtyScan = !checking && !pairing && splitMarkQty(raw);
  if (qtyScan && isJobMark(qtyScan.mark) && !isJobMark(cleanMark(raw))) {
    return startPallet(qtyScan.mark, { manual, preset: qtyScan.qty });
  }
  // A draft check is a throwaway practice run: typed marks need no photo there.
  const needsPhoto = manual && photosOn() && !(checking && stacks.isDraft(selectedLoad()));
  // A barcode on the job's code list (js/piece-codes.js) stands for one piece of its mark, whether
  // or not piece codes are switched on for the job: PowerFab doesn't know barcodes, so it is
  // turned into its mark here, before anything goes to PowerFab.
  const known = !pairing && codes.knownCode(ship.job, raw);
  if (known) {
    const opts = { manual, code: known.code, sequence: known.sequence ?? null };
    return needsPhoto ? manualWithPhoto(known.mark, opts) : scanNow(known.mark, opts);
  }
  // Jobs with piece codes switched on: new codes are paired, and so on.
  if (codes.codesOn(ship.job)) {
    const c = codes.classify(ship.job, raw, { isMark: isJobMark });
    if (pairing && c.kind === 'mark') return pairWith(raw, { manual });
    if (pairing) setPairing(null);
    if (c.kind === 'new-code') return newCode(c.code, { manual });
    if (c.kind === 'code') {
      const opts = { manual, code: c.code, sequence: c.sequence };
      return needsPhoto ? manualWithPhoto(c.mark, opts) : scanNow(c.mark, opts);
    }
  }
  // Not a mark this job has: it may be a barcode this device hasn't read yet (the list changed, or
  // it was offline). Ask the server before calling it unknown.
  if (!pairing && !isJobMark(cleanMark(raw)) && getConfig()) {
    return serverCode(raw).then((hit) => {
      if (!hit) return needsPhoto ? manualWithPhoto(raw) : scanNow(raw, { manual });
      const opts = { manual, code: hit.code, sequence: hit.sequence ?? null };
      return needsPhoto ? manualWithPhoto(hit.mark, opts) : scanNow(hit.mark, opts);
    });
  }
  if (needsPhoto) return manualWithPhoto(raw);
  return scanNow(raw, { manual });
}

// The server's answer for a scan that may be a barcode: { code, mark, sequence } or null. Gives up
// after 2.5 s (offline): the scan then goes on as a mark.
async function serverCode(raw) {
  const text = String(raw ?? '').trim();
  if (!text || text.length > 200) return null;
  try {
    const r = await Promise.race([lookupCode(ship.job, text), new Promise((resolve) => { setTimeout(() => resolve(null), 2500); })]);
    if (!r?.mark) return null;
    codes.refresh(ship.job);
    return { code: r.code ?? text, mark: cleanMark(r.mark), sequence: r.sequence ?? null };
  } catch {
    return null;
  }
}

// Whether the open job has this mark (on a load, or left to ship).
function isJobMark(mark) {
  return ship.remaining.some((r) => r.mark === mark) || ship.loads.some((l) => l.items.some((it) => it.mark === mark));
}

// ---- Piece codes -------------------------------------------------------------
// A code the job's list doesn't have: while the job pairs new codes, the next
// scan of a mark pairs them (kept on the server for every device) and then
// loads, or checks, that piece. Otherwise it is refused.

function setPairing(p) {
  pairing = p;
  renderScanbar();
}

function newCode(code, { manual = false } = {}) {
  if (!selectedLoad()) return scanNow(code, { manual });
  if (!codes.settings(ship.job).learn) {
    flashFeedback('bad');
    showBlock({ title: 'Code not on the list', mark: code, message: `${code} isn’t on job ${ship.job}’s piece code list, and this job doesn’t pair new codes on the devices. Add it on the admin board (Jobs › ${ship.job} › Piece codes).` });
    return null;
  }
  setPairing({ code, manual });
  flashFeedback('flag');
  showResult({ kind: 'ask', title: 'New code', code, text: 'Scan the piece’s mark tag (or type the mark on the Keypad) to pair this code with it.' });
  toast(`New code ${shortCode(code)}: scan its mark to pair it`, 4000);
  return null;
}

function setCodeArmed(on) {
  codeArmed = on;
  if (on) {
    setPalletArmed(false);
    setPairing(null);
    showResult({ kind: 'ask', title: 'Custom barcode', text: 'Scan the barcode you put on the piece. Then scan its mark: one piece of that mark loads in PowerFab.' });
  } else {
    clearResult();
  }
  renderScanbar();
  focusScanner();
}

function customCode(raw, { manual = false } = {}) {
  const code = String(raw ?? '').trim();
  if (!code) return null;
  const k = codes.knownCode(ship.job, code);
  const c = k ? { kind: 'code', code: k.code, mark: k.mark, sequence: k.sequence ?? null } : codes.classify(ship.job, code, { isMark: isJobMark });
  if (c.kind === 'code') {
    const opts = { manual, code: c.code, sequence: c.sequence };
    return checking ? submitCheck(c.mark, opts) : scanNow(c.mark, opts);
  }
  if (isJobMark(cleanMark(code))) {
    flashFeedback('bad');
    showResult({ kind: 'bad', mark: cleanMark(code), title: 'That’s a part mark', text: 'Tap + Code again and scan the custom barcode first, then the mark.' });
    return null;
  }
  if (code.length > 200) {
    flashFeedback('bad');
    showResult({ kind: 'bad', title: 'Barcode too long', text: 'A piece code is at most 200 characters.' });
    return null;
  }
  return newCode(code, { manual });
}

async function pairWith(raw, { manual = false } = {}) {
  const mark = cleanMark(raw);
  const { code, manual: typedCode } = pairing;
  if (!isJobMark(mark)) {
    flashFeedback('bad');
    showResult({ kind: 'bad', mark, title: 'Not a mark on this job', text: `Code ${shortCode(code)} is still waiting: scan its piece’s mark, or Cancel.` });
    return null;
  }
  setPairing(null);
  try {
    await codes.pair(ship.job, code, mark);
  } catch (err) {
    flashFeedback('bad');
    showBlock({ title: 'Code not paired', mark: code, message: err.message });
    return null;
  }
  toast(`Paired ${shortCode(code)} with ${mark}`);
  const opts = { manual: typedCode || manual, code };
  return checking ? submitCheck(mark, opts) : scanNow(mark, opts);
}

// ---- Pallets -----------------------------------------------------------------
// A pallet is a stack of one mark (bolts, clips, plates...): its mark is
// scanned once, the count typed on the keypad, and then, while photos are on,
// at least PALLET_MIN_PHOTOS photos of the whole pallet are taken before
// anything is sent. PowerFab then gets that many assigned and loaded in a few
// writes (one per sequence), and the pallet shows as one line in the stacks.

function setPalletArmed(on) {
  palletArmed = on;
  renderScanbar();
  focusScanner();
}

function armPallet() {
  const load = selectedLoad();
  if (!load) return toast('Open a load first');
  if (load.shipped) return toast(`Load ${load.number} has shipped: hold to unship it to add a pallet.`, 5000);
  setPalletArmed(!palletArmed);
  if (palletArmed) toast('New pallet: scan the mark of one of its pieces, or type it on the Keypad', 5000);
}

// `preset` is a count already given on the scan ("52312003-4"): no keypad, but the same limits.
async function startPallet(raw, { manual = false, preset = null } = {}) {
  const mark = cleanMark(raw);
  const open = selectedLoad();
  if (!mark || !open) return null;
  if (open.shipped) {
    flashFeedback('bad');
    showBlock({ title: 'Load already shipped', mark, message: `Load ${open.number} has shipped. Hold to unship it to add a pallet.` });
    return null;
  }
  // How many the load can still take of the mark, before asking for a count and photos.
  const left = leftToLoad(open, mark, ship.remaining);
  if (!left) {
    flashFeedback('bad');
    const err = blocked(mark, pickRemaining(mark, ship.remaining, ship.loads).reason ?? 'not-on-job');
    showBlock({ title: err.title, mark, message: err.message });
    return null;
  }
  const max = Math.min(left, MAX_PALLET);
  let count = preset;
  if (preset) {
    if (preset > max) {
      flashFeedback('bad');
      showBlock({ title: 'Not that many left', mark, message: `${mark}: ${preset} asked for, but ${max} can go on one pallet now (${left} left to load on ${ship.job}).` });
      return null;
    }
  } else {
    count = await openKeypad({
      mode: 'qty', max, okLabel: photosOn() ? 'Next: photos' : 'Make pallet',
      title: `How many ${mark} on the pallet?`,
      note: `${left} ${mark} left to load on ${ship.job}${left > MAX_PALLET ? ` (at most ${MAX_PALLET} on one pallet)` : ''}.`,
    });
    focusScanner();
  }
  const qty = Number(count);
  if (!count || !(qty >= 1)) return null;
  let shots = [];
  if (photosOn()) {
    shots = await askPhotos({
      title: `Pallet: ${qty} × ${mark}`,
      note: `A pallet needs ${PALLET_MIN_PHOTOS} photos of the whole stack, with the tag in view.`,
      min: PALLET_MIN_PHOTOS,
    });
    focusScanner();
    if (!shots || shots.length < PALLET_MIN_PHOTOS) {
      toast(`Pallet of ${mark} not made: it needs at least ${PALLET_MIN_PHOTOS} photos`, 5000);
      return null;
    }
  }
  return makePallet(open, { mark, qty, shots, manual });
}

// Puts `qty` of `mark` on the load and loads them: first any already on the
// load and not loaded, then more assigned from what the job has left, lowest
// sequence first. One PowerFab write each, not one per piece. Returns
// [{ item, n }] in the order loaded. On a refusal the error carries what was
// loaded before it (err.loaded).
async function loadMany(load, mark, qty) {
  const done = [];
  let left = qty;
  try {
    for (let guard = 0; left > 0 && guard < 50; guard++) {
      const waiting = toLoad(load, mark);
      if (waiting) {
        const n = Math.min(left, waiting.qty - waiting.loaded);
        await pf.loadMaterial(load.id, waiting, n);
        done.push({ item: waiting, n });
        left -= n;
      } else {
        const pick = pickRemaining(mark, ship.remaining, ship.loads);
        if (!pick.row) throw blocked(mark, pick.reason);
        const n = Math.min(left, pick.row.remaining);
        await pf.addMaterial(load.id, pick.row, n);
        ship.remaining = takeRemaining(ship.remaining, pick.row, n);
        ship.loads = await pf.readLoads(ship.pcid);
        load = findLoad(ship.loads, load.id) ?? load;
        const item = toLoad(load, mark, pick.row.sequence) ?? toLoad(load, mark);
        if (!item) throw new Error(`${n} × ${mark} were put on load ${load.number} but PowerFab didn’t list them to load. Refresh and check the pallet.`);
        const k = Math.min(n, item.qty - item.loaded);
        try {
          await pf.loadMaterial(load.id, item, k);
        } catch (err) {
          // Assigning and loading are one step: don't leave them assigned but not loaded.
          await pf.removeMaterial(load.id, item, n).catch(() => {});
          throw Object.assign(err, { title: err.title ?? 'PowerFab wouldn’t load that', mark });
        }
        done.push({ item, n: k });
        left -= k;
      }
      ship.loads = await pf.readLoads(ship.pcid);
      load = findLoad(ship.loads, load.id) ?? load;
    }
    if (left > 0) throw new Error(`Only ${qty - left} of ${qty} × ${mark} could be loaded.`);
  } catch (err) {
    throw Object.assign(err, { loaded: done, mark });
  }
  return done;
}

// Gives the pallet's "sending" rows the details of what PowerFab loaded, in
// order, and returns the ids left over.
function finishRows(load, ids, loaded) {
  let at = 0;
  for (const { item, n } of loaded) {
    const rows = ids.slice(at, at + n);
    at += n;
    if (rows.length) stacks.finishScan(load, rows, pieceDetails(item));
  }
  return ids.slice(at);
}

// Loads `ids.length` of `mark` for a pallet's rows. Resolves with how many
// were loaded; rows PowerFab refused go, with the usual warning.
function loadPalletRows(open, mark, ids) {
  const jobThen = ship.job;
  let loadedCount = 0;
  return change(async () => {
    let loaded = [];
    try {
      const load = openLoadFor(jobThen, mark);
      if (load.id !== open.id) throw Object.assign(new Error(`The open load changed before the pallet of ${mark} was sent. Make it again.`), { title: 'Load changed', mark });
      loaded = await loadMany(load, mark, ids.length);
    } catch (err) {
      loaded = err.loaded ?? [];
      throw err;
    } finally {
      loadedCount = loaded.reduce((n, l) => n + l.n, 0);
      const rest = finishRows(open, ids, loaded);
      if (rest.length) stacks.failScan(open, rest, { mark, title: 'PowerFab refused part of a pallet', message: `${rest.length} of ${ids.length} not loaded` });
    }
  }, { remaining: true }).then(() => loadedCount);
}

async function makePallet(open, { mark, qty, shots, manual }) {
  const job = ship.job;
  const made = safely(() => stacks.addPallet(open, { mark, qty, photos: shots.length, manual }));
  if (!made) return null;
  render();
  const loaded = await loadPalletRows(open, mark, made.entryIds);
  if (!loaded) {
    safely(() => stacks.removeStack(open, made.stackId));
    if (shots.length) toast(`The pallet wasn’t loaded, so its photos weren’t kept`, 5000);
    render();
    return null;
  }
  done(`Pallet of ${loaded === qty ? qty : `${loaded} (not ${qty})`} × ${mark} loaded on load ${open.number}`);
  if (shots.length) {
    try {
      await queuePhotos({ job, load: open.number, mark: made.name, files: shots });
    } catch (err) {
      toast(`Pallet loaded, but its photos couldn’t be kept: ${err.message}`, 6000);
    }
  }
  return made;
}

// Change count on a pallet: more are loaded onto it, or the last ones taken off.
async function palletCount(stackId) {
  const open = selectedLoad();
  if (!open || open.shipped) return;
  const stack = stacks.get(open).stacks.find((st) => st.id === stackId);
  if (!stack?.pallet) return;
  const now = stack.items.length;
  const mark = stack.pallet.mark;
  const left = leftToLoad(open, mark, ship.remaining);
  const value = await openKeypad({
    mode: 'qty', max: Math.min(now + left, MAX_PALLET), initial: String(now), okLabel: 'Change',
    title: `How many ${mark} on ${stack.name}?`,
    note: `Now ${now}. Up to ${now + left} (${left} more left to load on ${ship.job}).`,
  });
  focusScanner();
  const want = Number(value);
  if (!value || !(want >= 1) || want === now) return;
  if (want > now) {
    const ids = safely(() => stacks.growPallet(open, stackId, want - now));
    if (!ids) return;
    render();
    const loaded = await loadPalletRows(open, mark, ids);
    if (loaded) done(`${loaded} more ${mark} loaded on ${stack.name}`);
    return;
  }
  const jobThen = ship.job;
  const off = stack.items.slice(want);
  change(async () => {
    const load = openLoadFor(jobThen, mark);
    await takeOffMany(load, off);
    toast(`${off.length} × ${mark} taken off ${stack.name}`);
  }, { remaining: true });
}

// The iPad camera opens for the typed mark and the entry only goes ahead with at
// least one photo. The photos are kept (and sent) once the entry is made; if
// PowerFab refuses it they are dropped, since the piece isn't on the load.
async function manualWithPhoto(raw, opts = {}) {
  const mark = cleanMark(raw);
  const open = selectedLoad();
  // No load, or a shipped one (outside truck check): refused straight away, no photo needed.
  if (!mark || !open || (open.shipped && !checking)) return scanNow(raw, { ...opts, manual: true });
  const shots = await askPhotos({
    title: `Photo of ${mark}`,
    note: 'Typed in by hand, so it needs a photo of the piece (its mark or tag).',
    min: 1,
  });
  focusScanner();
  if (!shots?.length) {
    toast(`${mark} not added: a manual entry needs a photo`, 5000);
    return null;
  }
  const job = ship.job;
  const result = await scanNow(raw, { ...opts, manual: true });
  if (!result) {
    toast(`${mark} wasn’t added, so its photo${shots.length === 1 ? ' wasn’t' : 's weren’t'} kept`, 5000);
    return result;
  }
  try {
    await queuePhotos({ job, load: open.number, mark, files: shots });
  } catch (err) {
    toast(`${mark} added, but its photo couldn’t be kept: ${err.message}`, 6000);
  }
  return result;
}

// `code` (jobs with piece codes): the piece's own code, kept on its row. One
// already on this load is ignored (nothing changes); one on another load is
// refused before anything goes to PowerFab.
// `sequence`: the sequence the code's list gives, taken first.
function scanNow(raw, { manual = false, code = null, sequence = null } = {}) {
  if (checking) return submitCheck(raw, { manual, code });
  const mark = cleanMark(raw);
  if (!mark) return null;
  // A shipped load is view and truck check only: refuse straight away,
  // without a PowerFab write.
  const open = selectedLoad();
  if (open?.shipped) {
    flashFeedback('bad');
    const message = `Load ${open.number} has shipped, so it is view and truck check only. Tap Truck check to check pieces off, or hold to unship to change it.`;
    showBlock({ title: 'Load already shipped', mark, message });
    safely(() => stacks.refused(open, { mark, title: 'Load already shipped', message }));
    return null;
  }
  if (!open) {
    flashFeedback('bad');
    showBlock({ title: 'No load open', mark, message: 'Pick or create a load first.' });
    return null;
  }
  if (code) {
    const where = stacks.codeOnLoads(ship.job, code);
    // A piece's own code is one piece: scanning it again on this load (even while
    // the first scan is still going to PowerFab) is harmless and changes nothing,
    // so operators can scan away. Plain marks and QR codes are not affected.
    if (where && where.loadId === open.id) {
      const row = document.querySelector(`[data-item-id="${CSS.escape(where.entry.id)}"]`);
      row?.scrollIntoView({ block: 'nearest' });
      flashFeedback('ok', row);
      showResult({ kind: 'ok', mark: where.entry.mark || mark, code, text: `Already on this load, in ${where.stack.name}${where.entry.pending ? ' (still sending)' : ''}. Nothing changed.` });
      return null;
    }
    if (where) {
      flashFeedback('bad');
      showBlock({ title: 'Piece already loaded', mark: code, message: `This ${where.entry.mark} (code ${code}) is already on ${where.loadId === open.id ? 'this load' : `load ${where.loadNumber}`}, in ${where.stack.name}.` });
      return null;
    }
  }
  const jobThen = ship.job;
  const rec = timing.start(code ? `${mark} (${code})` : mark, { ahead: ship.busy + pendingWrites });
  // The row shows (as "sending") on every iPad straight away, in this iPad's
  // active stack; it waits its turn behind any scans still going to PowerFab.
  const entryId = safely(() => stacks.beginScan(open, mark, { manual, code }));
  showResult({ kind: 'wait', mark, code, text: ship.busy ? 'Waiting for the scans before it…' : 'Sending to PowerFab…' });
  render();
  return change(async () => {
    try {
      const load = openLoadFor(jobThen, mark);
      if (load.id !== open.id) throw Object.assign(new Error(`The open load changed before ${mark} was sent. Scan it again.`), { title: 'Load changed', mark });
      if (code) await timing.step(rec, 'code check', codeNotElsewhere(code, load, mark));
      const wasWaiting = Boolean(toLoad(load, mark));
      const item = await assignOne(load, mark, sequence, rec);
      try {
        const reply = await timing.step(rec, 'PowerFab load', pf.loadMaterial(load.id, item));
        // PowerFab answers with the load: take this row's load count from it, or count it here.
        const loadedNow = () => findLoad(ship.loads, load.id)?.items.find((it) => it.truckId === item.truckId)?.loaded ?? 0;
        const before = loadedNow();
        takeAnswer(load.id, reply, (it) => it.truckId === item.truckId);
        if (loadedNow() <= before) ship.loads = ship.loads.map((l) => (l.id === load.id ? markLoaded(l, item.truckId) : l));
      } catch (err) {
        // Assigning and loading are one step: don't leave it assigned but not loaded.
        if (!wasWaiting) await pf.removeMaterial(load.id, item, 1).catch(() => {});
        throw Object.assign(err, { title: err.title ?? 'PowerFab wouldn’t load that', mark });
      }
      if (entryId) stacks.finishScan(load, entryId, pieceDetails(item));
      done(`${mark} loaded on load ${load.number}${item.sequence ? ` (seq ${item.sequence})` : ''}`);
      showLoaded(load, mark, code, item.sequence);
    } catch (err) {
      // Say which mark a barcode stood for: PowerFab only knows the mark.
      if (code && !err.barcode) Object.assign(err, { barcode: true, message: `Barcode ${code} is ${mark} on the code list. ${err.message}` });
      if (entryId) stacks.failScan(open, entryId, { mark, title: err.title ?? 'PowerFab refused that', message: err.message });
      throw err;
    }
  }, { remaining: true, settle: true, timed: rec });
}

// The server's word on where a piece code is (another device may have loaded it
// a moment ago). Not reachable: the scan goes ahead, and the server still
// refuses a code twice when the row arrives.
async function codeNotElsewhere(code, load, mark) {
  let found = null;
  try {
    found = await Promise.race([lookupCode(ship.job, code), new Promise((resolve) => { setTimeout(() => resolve(null), 2000); })]);
  } catch { /* 404: on no load; offline: go ahead */ }
  if (found?.load && found.load.loadId !== load.id) {
    throw Object.assign(new Error(`This ${found.mark ?? mark} (code ${code}) is already on load ${found.load.loadNumber}.`), { title: 'Piece already loaded', mark: code });
  }
}

// The last scan's card after a piece loaded: how many of its mark are on this
// load now, out of what the job has.
function showLoaded(load, mark, code, sequence) {
  let onLoad = 0;
  try { onLoad = stacks.get(load).stacks.reduce((n, st) => n + st.items.filter((e) => e.mark === mark && !e.pending).length, 0); } catch { /* storage blocked */ }
  const of = jobTotal(mark);
  // The transmittal from the job's BOM (js/job-bom.js), when it has one: information only. A small
  // TL (under 100,000 lbs) also says how many of its pieces are on this load.
  const tl = bom.transmittalOf(ship.job, mark);
  const count = tl ? tlCounts(load).find((c) => c.tl === tl) : null;
  const tlText = count ? `${tl}: ${count.onLoad} of ${count.of} on this load` : bom.transmittalText(ship.job, mark);
  showResult({
    kind: 'ok', mark, code,
    text: `Loaded on load ${load.number}${sequence ? ` · seq ${sequence}` : ''}${tlText ? ` · ${tlText}` : ''}`,
    progress: of ? { n: Math.min(onLoad, of), of, label: `on this load, of the job’s ${mark}` } : null,
  });
}

// Pieces of each small transmittal on a load (js/shipping.js transmittalCounts).
// Counts the pieces scanned onto the load's stacks (one row = one piece), which is up to date the
// moment a scan lands; PowerFab's own list of the load is read again a little later.
function tlCounts(load) {
  if (!load || !bom.hasBom(ship.job)) return [];
  let items = load.items;
  try {
    const rows = stacks.get(load).stacks.flatMap((st) => st.items.filter((e) => !e.pending));
    if (rows.length) items = rows.map((e) => ({ mark: e.mark, qty: 1 }));
  } catch { /* storage blocked: PowerFab's list */ }
  return transmittalCounts({ items }, (m) => bom.transmittalOf(ship.job, m), bom.transmittalTotals(ship.job));
}

function tlLine(load) {
  const counts = tlCounts(load);
  if (!counts.length) return '';
  return `<p class="ship-tls" title="Transmittals under 100,000 lbs: pieces on this load, of the TL">${counts.map((c) =>
    `<span class="ship-tl${c.of && c.onLoad >= c.of ? ' done' : ''}">${escapeHtml(c.tl)} <b>${c.onLoad}</b>${c.of ? ` of ${c.of}` : ''}</span>`).join('')}</p>`;
}

// Takes the piece a stack row stands for off the truck and off the load, then
// drops the row. A row PowerFab no longer has loaded is just dropped. While
// PowerFab works on it, the row shows as being taken off on every iPad.
async function takeOff(load, entry) {
  const item = lastLoaded(load, entry.mark, entry.sequence);
  stacks.markRemoving(load, entry.id);
  try {
    if (item) {
      await pf.unloadMaterial(load.id, item, 1);
      await pf.removeMaterial(load.id, item, 1);
    }
  } catch (err) {
    stacks.markRemoving(load, entry.id, false);
    throw err;
  }
  safely(() => stacks.removeEntry(load, entry.id));
}

// takeOff for many rows at once (a pallet): one unload and one remove per
// PowerFab load record, not per piece. Rows PowerFab no longer has loaded are
// just dropped. If PowerFab refuses, the rows not taken off stay.
async function takeOffMany(load, entries) {
  const ids = entries.map((e) => e.id);
  stacks.markRemoving(load, ids);
  const gone = [];
  const groups = new Map();
  for (const e of entries) {
    const key = `${e.mark}|${e.sequence}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(e.id);
  }
  try {
    for (const group of groups.values()) {
      const { mark, sequence } = entries.find((e) => e.id === group[0]);
      for (let guard = 0; group.length && guard < 50; guard++) {
        const item = lastLoaded(load, mark, sequence);
        if (!item?.loads.length) break;
        const n = Math.min(group.length, item.loads.at(-1).qty, item.loaded - item.returned);
        if (n <= 0) break;
        await pf.unloadMaterial(load.id, item, n);
        await pf.removeMaterial(load.id, item, n);
        gone.push(...group.splice(0, n));
        ship.loads = await pf.readLoads(ship.pcid);
        load = findLoad(ship.loads, load.id) ?? load;
      }
      gone.push(...group.splice(0));
    }
  } catch (err) {
    stacks.markRemoving(load, ids.filter((id) => !gone.includes(id)), false);
    safely(() => stacks.removeEntry(load, gone));
    throw err;
  }
  safely(() => stacks.removeEntry(load, gone));
}

function deleteEntry(entryId) {
  const jobThen = ship.job;
  return change(async () => {
    const load = openLoadFor(jobThen);
    const entry = stacks.findEntry(stacks.get(load), entryId)?.entry;
    if (!entry) return;
    await takeOff(load, entry);
    toast(`${entry.mark} taken off load ${load.number}`);
  }, { remaining: true });
}

// Deletes a stack and takes every piece in it off the load, one at a time. If
// PowerFab refuses one, the pieces not done yet stay in the stack.
function deleteStack(stackId) {
  const jobThen = ship.job;
  return change(async () => {
    let load = openLoadFor(jobThen);
    const stack = stacks.get(load).stacks.find((s) => s.id === stackId);
    if (!stack) return;
    const pieces = stack.items.length;
    if (stack.pallet && pieces) {
      await takeOffMany(load, [...stack.items]);
      ship.loads = await pf.readLoads(ship.pcid);
      load = findLoad(ship.loads, load.id) ?? load;
    }
    for (const entry of stack.pallet ? [] : [...stack.items]) {
      await takeOff(load, entry);
      ship.loads = await pf.readLoads(ship.pcid);
      load = findLoad(ship.loads, load.id) ?? load;
    }
    safely(() => stacks.removeStack(load, stackId));
    toast(`Deleted ${stack.name}${pieces ? ` and took its ${pieces} piece${pieces === 1 ? '' : 's'} off the load` : ''}`);
  }, { remaining: true });
}

function done(message) {
  flashFeedback('ok');
  toast(message);
}

function blocked(mark, reason) {
  const where = claimsText(mark, ship.loads);
  const messages = {
    'not-on-job': ship.parts?.has(mark)
      ? ['None left to ship', `${mark} is on ${ship.job}’s part list in PowerFab, but PowerFab has none of it left to ship: it isn’t in production control yet, or none are ready to ship.`]
      : ship.parts
        ? ['Not in PowerFab', `PowerFab doesn’t have ${mark} on job ${ship.job} at all (not on its part list or any load).`]
        : [`Not on job ${ship.job}`, `${mark} isn’t a piece PowerFab has left to ship on ${ship.job}, and isn’t on any of its loads.`],
    'none-left': ['None left to ship', `PowerFab has ${mark} on ${ship.job}, but none left to ship and none on a load.`],
    shipped: ['Already shipped', `Every ${mark} on ${ship.job} has shipped.${where ? ` ${where}.` : ''}`],
    'on-other-loads': ['Already on other loads', `There are no more ${mark} to load: every one the job has left is already on another load.${where ? ` ${where}.` : ''}`],
  };
  const [title, message] = messages[reason] ?? ['Can’t add that', reason];
  return Object.assign(new Error(message), { title, mark });
}

// ---- "Not added" dialog ----------------------------------------------------

export function showBlock({ title, mark, message }) {
  showResult({ kind: 'bad', mark: mark ?? '', title, text: message });
  $('#ship-block-title').textContent = title;
  $('#ship-block-mark').textContent = mark ?? '';
  $('#ship-block-msg').textContent = message;
  const dlg = $('#dlg-ship-block');
  if (!dlg.open) dlg.showModal();
  // Enter from the next scan lands on OK.
  $('#btn-ship-block-ok').focus({ preventScroll: true });
}

// ---- Rendering -------------------------------------------------------------

function shortDate(iso) {
  const d = new Date(`${iso}T12:00:00`);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

function renderStats() {
  const load = selectedLoad();
  const t = loadTotals(load);
  const seqs = loadSequences(load);
  $('#stat-load').textContent = load ? `Load ${load.number}` : '—';
  $('#stat-job').textContent = ship.job ?? '';
  $('#stat-seq').textContent = seqs.length ? seqs.join(', ') : '—';
  $('#stat-pieces').textContent = !load ? '0' : t.loaded < t.pieces ? `${t.loaded} of ${t.pieces}` : t.pieces.toLocaleString('en-US');
  $('#stat-weight').textContent = formatWeight(t.weight);
  $('#ship-badge').hidden = !load?.shipped;
  $('#check-badge').hidden = !(load && checking);
  $('#check-badge').textContent = load && checking && stacks.isDraft(load) ? 'Draft check' : 'Truck check';
  document.body.classList.toggle('mode-check', Boolean(load && checking));
  document.body.classList.toggle('load-shipped', Boolean(load?.shipped));
}

function loadRow(l) {
  const t = loadTotals(l);
  let check = null;
  try { check = checkSummary(stacks.get(l, { saved: true })); } catch { /* storage blocked */ }
  const status = l.shipped ? `Shipped${l.shipDate ? ` ${shortDate(l.shipDate)}` : ''}` : 'Open';
  return `<li class="load-list-item" data-load-id="${escapeHtml(l.id)}">
    <button class="btn load-row${l.id === ship.selectedId ? ' active' : ''}${l.shipped ? ' shipped' : ''}" type="button" data-load-id="${escapeHtml(l.id)}">
      <span class="load-row-name">Load ${escapeHtml(l.number)} <span class="badge ${l.shipped ? '' : 'badge-open'}">${escapeHtml(status)}</span></span>
      <span class="load-row-meta">${t.pieces} pcs${t.loaded < t.pieces ? ` (${t.pieces - t.loaded} not loaded)` : ''} &middot; ${formatWeight(t.weight)}</span>
      ${check ? `<span class="load-row-meta check-meta-line">${escapeHtml(check)}</span>` : ''}
    </button>
    ${l.shipped || l.items.length ? '' : `<button class="btn btn-hold load-delete" type="button" data-hold="delete" data-hold-ms="${DELETE_HOLD_MS}" aria-label="Hold 10 seconds to delete load ${escapeHtml(l.number)}">Hold 10 s<br>to delete</button>`}
  </li>`;
}

function renderLoadList() {
  const list = $('#load-list');
  $('#loads-note').textContent = !ship.job ? ''
    : ship.reading && !ship.readAt ? `Reading ${ship.job} from PowerFab…`
    : ship.readAt ? `${ship.loads.length} load${ship.loads.length === 1 ? '' : 's'} on ${ship.job}, read ${ship.readAt.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}${ship.reading ? ' · reading…' : ''}`
    : '';
  list.innerHTML = !ship.job ? '<li class="muted">Pick a job to see its loads.</li>'
    : ship.loads.length ? ship.loads.map(loadRow).join('')
    : ship.readAt ? '<li class="muted">PowerFab has no loads on this job yet. Tap + New to make one.</li>'
    : '';
}

// How many of `mark` the job has, all sequences: PowerFab's total for each
// sequence that still has pieces left, else what is on loads (all of it is).
function jobTotal(mark) {
  const bySeq = new Map();
  for (const l of ship.loads) {
    for (const it of l.items) if (it.mark === mark) bySeq.set(it.sequence, (bySeq.get(it.sequence) ?? 0) + it.qty);
  }
  for (const r of ship.remaining) if (r.mark === mark && r.total) bySeq.set(r.sequence, r.total);
  return [...bySeq.values()].reduce((n, q) => n + q, 0);
}

// PowerFab's counts for the piece a stack row stands for, shown in its details.
function detailRows(entry) {
  const same = ship.loads.flatMap((l) => l.items.map((it) => ({ it, l })))
    .filter(({ it }) => it.mark === entry.mark && it.sequence === entry.sequence);
  const shipped = same.reduce((n, { it, l }) => n + (l.shipped ? it.loaded : 0), 0);
  const onOpen = same.reduce((n, { it, l }) => n + (l.shipped ? 0 : it.qty), 0);
  const rest = ship.remaining.find((r) => r.mark === entry.mark && r.sequence === entry.sequence);
  const tl = bom.rowsFor(ship.job, entry.mark)[0];
  return [
    ...(tl ? [['Transmittal', bom.transmittalText(ship.job, entry.mark)], ['Due (BOM)', tl.due ?? ''], ['Paint / notes (BOM)', tl.notes ?? '']] : []),
    ['Made', rest?.total || ''],
    ['Left to ship, not on a load', rest?.remaining ?? 0],
    ['On open loads', onOpen],
    ['Shipped', shipped],
  ];
}

// A PowerFab piece row on a shipped load, for returns.
function itemRow(it) {
  const hold = (action, label, title) => `<button class="btn btn-hold" type="button" data-hold="${action}" data-hold-ms="${ROW_HOLD_MS}" title="${title}">${label}</button>`;
  const actions = [it.returned < it.qty ? hold('return', 'Return', 'Hold to return one to the shop') : '', it.returned ? hold('unreturn', 'Undo return', 'Hold to undo a return') : ''];
  const status = it.returned ? `${it.returned} returned` : 'Shipped';
  return `<li class="ship-item is-shipped" data-truck-id="${escapeHtml(it.truckId)}">
    <span class="item-mark">${escapeHtml(it.mark)}</span>
    <span class="ship-item-seq">${it.sequence ? `Seq ${escapeHtml(it.sequence)}` : ''}</span>
    <span class="item-desc">${escapeHtml(it.description)}</span>
    <span class="ship-item-qty">${it.qty > 1 ? `&times;${it.qty}` : ''}</span>
    <span class="item-weight">${formatWeight(it.qty * it.weightEach)}</span>
    <span class="ship-pill shipped">${escapeHtml(status)}</span>
    <span class="item-actions">${actions.join('')}</span>
  </li>`;
}

// Pieces PowerFab refused to load automatically (see loadUnstacked).
function refusedNote(load) {
  if (load.shipped) return '';
  const refused = autoRefused.get(load.id);
  const n = load.items.filter((it) => refused?.has(it.truckId)).reduce((sum, it) => sum + Math.max(0, it.qty - it.loaded), 0);
  return n ? `<p class="ship-diff">PowerFab wouldn’t load ${n} piece${n === 1 ? '' : 's'} on this load, so ${n === 1 ? 'it isn’t' : 'they aren’t'} in a stack. Scan ${n === 1 ? 'it' : 'them'} to try again.</p>` : '';
}

function returnsSection(load) {
  // PowerFab refuses returns from the jobsite.
  if (!load.shipped || load.jobsite || !load.items.length) return '';
  return `<section class="stack"><header class="stack-head"><span class="stack-name">Returns</span>
      <span class="stack-stats">Hold Return to bring a piece back to the shop</span></header>
    <ol class="items">${load.items.map(itemRow).join('')}</ol></section>`;
}

let syncedAt = null; // which load and read the stacks were last synced for

function renderLoad(load) {
  // The stacks are brought in line with what PowerFab has loaded, once per read
  // of the loads. (Drawing while a read is under way still shows the old data,
  // and syncing with it would undo a piece that was just recorded.)
  const syncKey = `${load.id}:${ship.readAt?.getTime()}`;
  let state;
  try {
    if (syncKey !== syncedAt) {
      syncedAt = syncKey;
      stacks.sync(load, ship.revs.get(load.id) ?? 0);
    }
    state = stacks.get(load);
  } catch (err) {
    return `<p class="ship-diff">${escapeHtml(err.message)}</p>`;
  }
  const t = loadTotals(load);
  const head = `
    <header class="ship-head">
      <div>
        <h2>Load ${escapeHtml(load.number)}</h2>
        <p class="muted">${load.shipped ? `Shipped${load.shipDate ? ` ${escapeHtml(shortDate(load.shipDate))}` : ''} · ` : ''}${t.pieces} pcs · ${formatWeight(t.weight)}</p>
        ${tlLine(load)}
      </div>
      <div class="ship-actions">
        ${photoButton(ship.job, load.number)}
        <button class="btn${checking ? ' btn-primary' : ''}" type="button" data-action="truck-check">${checking ? 'Back to loading' : '&#10003; Truck check'}</button>
        ${checking ? '' : '<button class="btn" type="button" data-action="draft-check" title="A practice check: nothing is saved or shared, and typed marks need no photo">&#9998; Draft check</button>'}
        ${load.shipped
          ? `<button class="btn btn-hold" type="button" data-hold="unship" data-hold-ms="${SHIP_HOLD_MS}">Hold to unship</button>`
          : `<button class="btn btn-hold btn-ship" type="button" data-hold="ship" data-hold-ms="${SHIP_HOLD_MS}"${t.pieces && t.loaded >= t.pieces ? '' : ' disabled'} title="Every piece has to be loaded first">Hold to ship</button>`}
        ${load.shipped || load.items.length ? '' : `<button class="btn btn-hold" type="button" data-hold="delete" data-hold-ms="${DELETE_HOLD_MS}">Hold 10 s to delete load</button>`}
      </div>
    </header>`;
  if (checking) return head + renderCheck(state, load);
  const locked = load.shipped
    ? '<p class="ship-locked">Shipped: view and truck check only. Pieces and stacks can’t be scanned on, moved, renamed or taken off. Hold to unship to change this load.</p>'
    : '';
  return head + locked + refusedNote(load) + renderStacks(state, { locked: load.shipped, compact: isMobile() }) + returnsSection(load);
}

function renderWorkspace() {
  const ws = $('#workspace');
  $('#colhead').hidden = !selectedLoad() || checking || isMobile();
  if (!ship.job) {
    ws.innerHTML = `<div class="empty"><h1>Pick a job first</h1>
      <p class="muted">Shipping shows the job’s PowerFab loads.</p>
      <button class="btn btn-primary btn-lg" type="button" data-action="pick-job">Pick a job</button></div>`;
    return;
  }
  if (!getConfig()) {
    ws.innerHTML = '<div class="empty"><h1>No server set up</h1><p class="muted">Open Server settings on the home screen.</p></div>';
    return;
  }
  if (ship.error && !ship.readAt) {
    ws.innerHTML = `<div class="empty"><h1>Couldn’t read ${escapeHtml(ship.job)}</h1><p class="muted">${escapeHtml(ship.error)}</p>
      <button class="btn btn-primary btn-lg" type="button" data-action="refresh">Try again</button></div>`;
    return;
  }
  if (!ship.readAt) {
    ws.innerHTML = `<div class="empty"><p class="muted">Reading ${escapeHtml(ship.job)} from PowerFab…</p></div>`;
    return;
  }
  const load = selectedLoad();
  const warn = ship.error ? `<p class="ship-diff">Last read failed: ${escapeHtml(ship.error)}</p>` : '';
  ws.innerHTML = warn + (load ? renderLoad(load) : `<div class="empty"><h1>No load open</h1>
    <p class="muted">Create a load to start scanning, or open one from Loads.</p>
    <button class="btn btn-primary btn-lg" type="button" data-action="new-load">+ New Load</button></div>`);
}

function renderScanbar() {
  const load = selectedLoad();
  const appearing = Boolean(load) && $('#scanbar').hidden;
  $('#scanbar').hidden = !load;
  $('#colhead').hidden = !load || checking || isMobile();
  if (!load) return;
  // The scan bar shows once the job's loads are read, after the tap that
  // opened Shipping: take focus now, as terra-loads-web does when a load opens.
  if (appearing) setTimeout(focusScanner, 0);
  $('#scanbar').classList.toggle('busy', ship.busy > 0);
  $('#scanbar').classList.toggle('checking', checking);
  let stackName = '—';
  try { stackName = stacks.activeStack(stacks.get(load)).name; } catch { /* storage blocked */ }
  const viewOnly = load.shipped && !checking;
  $('#scanbar').classList.toggle('view-only', viewOnly);
  if (palletArmed && (checking || load.shipped)) palletArmed = false;
  $('#scanbar').classList.toggle('pallet-armed', palletArmed);
  $('#scanbar').classList.toggle('pairing', Boolean(pairing));
  $('#scan-label').textContent = pairing ? `New code ${shortCode(pairing.code)}` : ship.busy ? 'Sending to PowerFab…' : checking ? 'Truck check' : viewOnly ? 'Shipped, view only' : palletArmed ? 'New pallet' : 'Scanning into';
  $('#scan-stack').textContent = pairing ? 'Scan its mark' : checking ? `Load ${load.number}` : viewOnly ? 'Tap Truck check to scan' : palletArmed ? 'Scan the mark (or Keypad)' : stackName;
  $('#btn-pair-cancel').hidden = !pairing && !codeArmed;
  // "+ Code": on jobs with piece codes that pair new codes on the devices.
  const canCode = codes.codesOn(ship.job) && codes.settings(ship.job).learn && !viewOnly;
  if (!canCode) codeArmed = false;
  $('#btn-code').hidden = !canCode || Boolean(pairing) || codeArmed || palletArmed;
  if (codeArmed) {
    $('#scan-label').textContent = 'Custom barcode';
    $('#scan-stack').textContent = 'Scan its barcode';
    $('#btn-new-stack').hidden = true;
    $('#btn-pallet').hidden = true;
  }
  $('#btn-pair-cancel').textContent = codeArmed ? 'Cancel' : 'Cancel new code';
  $('#btn-new-stack').hidden = checking || load.shipped || palletArmed || Boolean(pairing);
  $('#btn-pallet').hidden = checking || load.shipped || Boolean(pairing);
  $('#btn-pallet').textContent = palletArmed ? 'Cancel pallet' : '+ Pallet';
  $('#btn-pallet').classList.toggle('btn-primary', !palletArmed);
  $('#btn-check-done').hidden = !checking;
}

export function render() {
  // A draft check belongs to the load it was started on: opening another load, or
  // leaving the check any other way, throws it away.
  if (!checking || !stacks.isDraft(selectedLoad())) stacks.endDraft();
  renderStats();
  renderLoadList();
  renderWorkspace();
  renderScanbar();
}

// ---- Loads window (a dialog opened from the Loads button) ---------------------

export function setPanel(open) {
  const dlg = $('#loads-panel');
  if (open && !dlg.open) dlg.showModal();
  else if (!open && dlg.open) dlg.close();
}

// ---- New load ----------------------------------------------------------------

// Next number, destination group and capacity, read when the dialog opens.
let newLoadOptions = null;

async function showNewLoad() {
  if (!ship.pcid) {
    toast(ship.job ? 'Still reading the job. Try again in a moment.' : 'Pick a job first');
    return;
  }
  setPanel(false);
  const dlg = $('#dlg-new-load');
  const input = $('#input-load-number');
  $('#new-load-job').textContent = ship.job;
  $('#new-load-error').textContent = '';
  input.value = '';
  newLoadOptions = null;
  dlg.showModal();
  input.focus();
  try {
    const opts = await pf.readNewLoadOptions(ship.pcid);
    newLoadOptions = opts;
    if (!input.value) input.value = opts.nextNumber;
  } catch (err) {
    $('#new-load-error').textContent = err.message;
  }
}

async function submitNewLoad(e) {
  e.preventDefault();
  const dlg = $('#dlg-new-load');
  const number = $('#input-load-number').value.trim().toUpperCase();
  const error = $('#new-load-error');
  if (!number) {
    error.textContent = 'Enter a load number.';
    return;
  }
  if (ship.loads.some((l) => l.number.toUpperCase() === number)) {
    error.textContent = `Load ${number} already exists on ${ship.job}.`;
    return;
  }
  const btn = $('#btn-new-load-create');
  btn.disabled = true;
  error.textContent = 'Creating in PowerFab…';
  try {
    if (await pf.isLoadNumberTaken(ship.pcid, number)) {
      error.textContent = `Load ${number} already exists on ${ship.job}.`;
      return;
    }
    newLoadOptions ??= await pf.readNewLoadOptions(ship.pcid);
    const id = await pf.createLoad(ship.pcid, { number, ...newLoadOptions });
    dlg.close();
    ship.selectedId = id;
    toast(`Created load ${number}`);
    safely(() => stacks.logEvent({ id, number, job: ship.job, items: [] }, 'load-create', `Created load ${number}`));
    await read();
    focusScanner();
  } catch (err) {
    error.textContent = err.message;
  } finally {
    btn.disabled = false;
  }
}

// ---- Wiring ----------------------------------------------------------------

function itemFor(el) {
  const id = el.closest('[data-truck-id]')?.dataset.truckId;
  return selectedLoad()?.items.find((it) => it.truckId === id) ?? null;
}

function onHold(btn) {
  const loadId = btn.closest('[data-load-id]')?.dataset.loadId;
  const load = findLoad(ship.loads, loadId) ?? selectedLoad();
  if (!load) return;
  const item = itemFor(btn);
  // Done in PowerFab, so the stacks don't show it: written to the history.
  const logged = (kind, text, mark = '') => (ok) => {
    if (!ok) return false;
    safely(() => stacks.logEvent(load, kind, text, mark));
    toast(text);
    return true;
  };
  const actions = {
    ship: () => change(() => pf.shipLoad(load.id), { remaining: true }).then(logged('ship', `Load ${load.number} shipped`)),
    unship: () => change(() => pf.unshipLoad(load.id), { remaining: true }).then(logged('unship', `Load ${load.number} is open again`)),
    // Deleting frees the load's pieces, so the remaining list is read again too.
    delete: () => change(() => pf.deleteLoad(load.id), { remaining: true }).then((ok) => {
      if (!ok) return;
      safely(() => stacks.clear(load));
      toast(`Load ${load.number} deleted`);
    }),
    return: () => item && change(() => pf.returnMaterial(load.id, item), { remaining: true }).then(logged('return', `${item.mark} returned`, item.mark)),
    unreturn: () => item && change(() => pf.unreturnMaterial(load.id, item), { remaining: true }).then(logged('unreturn', `Return of ${item.mark} undone`, item.mark)),
  };
  actions[btn.dataset.hold]?.();
}

// Switches between loading and the truck check, or a draft check (`draft`):
// a throwaway one that is gone as soon as it is left.
function setChecking(on, { draft = false } = {}) {
  const load = selectedLoad();
  if (on && !load) {
    toast('Open a load first');
    return;
  }
  const wasDraft = stacks.isDraft(load);
  checking = on;
  pairing = null;
  codeArmed = false;
  clearResult();
  if (!on || !draft) stacks.endDraft();
  if (on) {
    primeSound();
    try { draft ? stacks.startDraft(load) : stacks.startCheck(load); } catch (err) { toast(err.message, 5000); }
  }
  render();
  $('#workspace').scrollTop = 0;
  focusScanner();
  toast(on
    ? draft ? `Draft check of load ${load.number}: nothing is saved` : `Truck check: scan every piece on load ${load.number}`
    : wasDraft ? 'Draft check thrown away. Back to loading' : 'Back to loading');
}

export function canScan() {
  return Boolean(selectedLoad());
}

// Photos window for the open load: of the whole load, a stack or a piece.
function showPhotos(mark = '') {
  const load = selectedLoad();
  if (!load) return;
  let state = null;
  try { state = stacks.get(load); } catch { /* storage blocked: whole load only */ }
  const marks = [...new Set((state?.stacks ?? []).flatMap((st) => st.items.map((it) => it.mark)))];
  const choices = [
    ...(state?.stacks ?? []).map((st) => ({ label: st.name, value: st.name })),
    ...marks.map((m) => ({ label: `Piece ${m}`, value: m })),
  ];
  openPhotos({ job: ship.job, load: load.number, choices, mark });
}

function newStack() {
  const load = selectedLoad();
  if (!load) return;
  const state = safely(() => stacks.addStack(load));
  if (!state) return;
  render();
  focusScanner();
  toast(`Scanning into ${stacks.activeStack(state).name}`);
}

// ---- Changes from the other iPads -----------------------------------------------

let renderTimer = null;
let rereadTimer = null;

// Draws again for a stack change, unless someone is renaming a stack, dragging
// a row or holding a button: that waits, so it isn't cut short.
function renderSoon() {
  clearTimeout(renderTimer);
  renderTimer = setTimeout(() => {
    if (document.querySelector('.stack-rename, .drag-ghost, .holding')) renderSoon();
    else render();
  }, 60);
}

// Another iPad changed PowerFab (loaded, took off, deleted): read the numbers again, once it has
// been quiet for a few seconds. Its stacks arrive live anyway; these are PowerFab's counts, and
// reading them after every scan another device makes slowed that device's scans down (PowerFab
// answers one call at a time). The server also shares one read between devices asking at once.
const REREAD_MS = 4000;
function rereadSoon() {
  clearTimeout(rereadTimer);
  rereadTimer = setTimeout(() => {
    if (ship.busy || ship.reading || pendingWrites) rereadSoon();
    else if (document.hidden) rereadPending = true;
    else read({ remaining: true });
  }, REREAD_MS);
}
let rereadPending = false;
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && rereadPending) {
    rereadPending = false;
    rereadSoon();
  }
});

const POWERFAB_OPS = new Set(['finishScan', 'removeEntry', 'clear']);

function onStackChange(change) {
  if (change.refused) toast(`The server refused a stack change: ${change.refused}`, 5000);
  if (change.remote && POWERFAB_OPS.has(change.op) && findLoad(ship.loads, change.loadId)) rereadSoon();
  if (!ship.job) return;
  if (change.loadId === ship.selectedId || !change.loadId) renderSoon();
  else if ($('#loads-panel').open) renderLoadList();
}

export function initShipping() {
  const ws = $('#workspace');
  stacks.onChange(onStackChange);
  live.on('reconnect', () => { if (ship.job) read({ remaining: true }); });
  live.on('devices', renderSoon);
  initStacks({
    load: selectedLoad, render, toast, deleteEntry, deleteStack, detailRows, jobTotal,
    detailActions: (entry) => photoOfButton(entry.mark, 'this piece'),
    stackActions: (stack) => photoOfButton(stack.name, stack.name),
    photo: showPhotos,
    palletCount,
  });
  initPhotos({ render, closed: focusScanner });
  initCheck({ load: selectedLoad, checking: () => checking, render, toast, exit: () => setChecking(false) });
  ws.addEventListener('click', (e) => {
    const action = e.target.closest('[data-action]')?.dataset.action;
    if (action === 'pick-job') openJobPicker();
    else if (action === 'new-load') showNewLoad();
    else if (action === 'refresh') refresh();
    else if (action === 'truck-check') setChecking(!checking);
    else if (action === 'draft-check') setChecking(true, { draft: true });
    else if (action === 'photos') showPhotos();
  });
  const holdSelector = '[data-hold]:not([data-hold="item"]):not([data-hold="stack"]):not([data-hold^="check-"])';
  bindHold(ws, {
    selector: holdSelector,
    onComplete: onHold,
    onTap: (btn, secs) => toast(`Hold for ${secs} seconds`),
  });
  bindHold($('#load-list'), {
    onComplete: onHold,
    onTap: (btn, secs) => toast(`Hold for ${secs} seconds`),
  });
  $('#load-list').addEventListener('click', (e) => {
    if (e.target.closest('[data-hold]')) return;
    const id = e.target.closest('.load-row')?.dataset.loadId;
    if (!id) return;
    ship.selectedId = id;
    palletArmed = false;
    pairing = null;
    codeArmed = false;
    clearResult();
    setPanel(false);
    render();
    focusScanner();
  });
  $('#btn-loads').addEventListener('click', () => setPanel(true));
  $('#btn-loads-close').addEventListener('click', () => setPanel(false));
  // A tap on the dimmed backdrop closes the window.
  $('#loads-panel').addEventListener('click', (e) => { if (e.target === e.currentTarget) setPanel(false); });
  $('#btn-loads-refresh').addEventListener('click', () => refresh());
  $('#btn-new-load').addEventListener('click', showNewLoad);
  $('#form-new-load').addEventListener('submit', submitNewLoad);
  $('#btn-new-load-cancel').addEventListener('click', () => $('#dlg-new-load').close());
  // The on-screen keypad types the number when the iPad's own keyboard won't
  // come up (a paired barcode scanner counts as a hardware keyboard).
  $('#btn-new-load-keypad').addEventListener('click', async () => {
    const input = $('#input-load-number');
    const value = await openKeypad({ mode: 'mark', title: 'Load number', okLabel: 'Use', initial: input.value, note: 'Just the load number, like 9. Sequences are added in PowerFab on their own.' });
    if (value) input.value = value.trim().toUpperCase();
  });
  $('#btn-new-stack').addEventListener('click', newStack);
  $('#btn-pallet').addEventListener('click', armPallet);
  $('#btn-check-done').addEventListener('click', () => setChecking(false));
  $('#btn-code').addEventListener('click', () => setCodeArmed(true));
  $('#btn-pair-cancel').addEventListener('click', () => {
    if (pairing) toast(`Code ${shortCode(pairing.code)} not paired`);
    codeArmed = false;
    setPairing(null);
    clearResult();
    focusScanner();
  });
  codes.onChange((job) => { if (job && String(job).toUpperCase() === String(ship.job ?? '').toUpperCase()) renderSoon(); });
  onCurrentJobChange((job) => openJob(job));
}

// Opens Shipping on the current job (from the home tile).
export function enterShipping() {
  if (!document.body.classList.contains('at-home')) stayAwake(true);
  openJob(getCurrentJob());
}
