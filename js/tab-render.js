// SVG tab renderer (Songsterr-like layout).
import { noteName } from './transcribe.js';

const NS = 'http://www.w3.org/2000/svg';
const el = (tag, attrs = {}, parent) => {
  const e = document.createElementNS(NS, tag);
  for (const k in attrs) e.setAttribute(k, attrs[k]);
  if (parent) parent.appendChild(e);
  return e;
};

const G = {
  gap: 13,         // px between strings
  top: 34,         // space above staff (bar numbers, tempo)
  rhythm: 44,      // space below staff for rhythm stems
  rowGap: 18,
  padL: 16, padR: 12,
  left: 34,        // room for string names
  sectionGap: 26,  // extra space before a bar marked 'space before'
};

export function renderTab(svgHost, song, opts = {}) {
  const width = Math.max(320, opts.width || svgHost.clientWidth || 900);
  const nStr = song.tuning.strings.length;
  const staffH = (nStr - 1) * G.gap;
  const lyrics = (opts.lyrics || []).filter((l) => l.text).sort((a, b) => a.t - b.t);
  const syllables = (opts.syllables || []).filter((w) => w.text).sort((a, b) => a.t - b.t);
  const lyricH = lyrics.length || syllables.length || opts.lyricBand ? 20 : 0; // band under each row for lyrics
  const rowGap = opts.rowGap ?? G.rowGap;
  const rowH = G.top + staffH + G.rhythm + lyricH + rowGap;
  const upS = 4 / song.grid;

  // Where each grid slot sits inside each bar (before stretching rows to the page width).
  const zoom = Math.max(0.4, Math.min(3, opts.zoom || 1));
  const grids = song.bars.map((bar) => widenSlots(barGrid(bar, song, opts.spacing || 'compact', zoom), opts.minSlot || 0));
  const barW = grids.map((g) => G.padL + G.padR + g.content);

  // Pack rows (honouring manual line breaks), then justify.
  // marks[i] = { br: new line before bar i, gap: space before bar i, label: section name }
  const marks = opts.marks || {};
  const gapBefore = (i, first) => (!first && marks[i]?.gap ? G.sectionGap : 0);
  const avail = width - G.left - 8;
  const rows = [];
  const manualEnd = new Set();   // rows that end because the next bar starts a new line
  const perRow = opts.barsPerRow || 0;   // fixed number of bars per line (0 = fill the width)
  let cur = [], curW = 0;
  barW.forEach((w, i) => {
    const forced = cur.length && marks[i]?.br;
    const full = perRow ? cur.length >= perRow : cur.length && curW + gapBefore(i, false) + w > avail;
    if (forced || full) {
      if (forced) manualEnd.add(rows.length);
      rows.push(cur); cur = []; curW = 0;
    }
    curW += gapBefore(i, !cur.length) + w;
    cur.push(i);
  });
  if (cur.length) rows.push(cur);
  // Width the widest row needs without stretching (used to scale "bars per line" to the page).
  const naturalWidth = G.left + 8 + Math.max(0, ...rows.map((ids) =>
    ids.reduce((s2, i, k) => s2 + barW[i] + gapBefore(i, k === 0), 0)));

  svgHost.innerHTML = '';
  // Row tops: evenly stacked, or given by the caller (print places rows on pages itself).
  const rowY = rows.map((_, r) => (opts.rowY && opts.rowY[r] != null ? opts.rowY[r] : r * rowH));
  const height = (rows.length ? rowY[rows.length - 1] + rowH : 0) + 10;
  const svg = el('svg', { width, height, viewBox: `0 0 ${width} ${height}`, class: 'tab-svg' }, svgHost);
  const layers = {
    bg: el('g', { class: 'layer-bg' }, svg),
    loop: el('g', { class: 'layer-loop' }, svg),
    staff: el('g', { class: 'layer-staff' }, svg),
    notes: el('g', { class: 'layer-notes' }, svg),
    cursor: el('g', { class: 'layer-cursor' }, svg),
  };

  const layout = { bars: [], rows: [], width, height, rowH, naturalWidth, noteEls: new Map(), svg, loopLayer: layers.loop };

  rows.forEach((ids, r) => {
    const total = ids.reduce((s, i) => s + barW[i], 0);
    const gaps = ids.reduce((s, i, k) => s + gapBefore(i, k === 0), 0);
    const short = r === rows.length - 1 || manualEnd.has(r); // last row, or ended by a manual line break
    const scale = short && total + gaps < avail * 0.75 ? 1 : (avail - gaps) / total;
    const y0 = rowY[r] + G.top;
    layout.rows.push({ y: rowY[r], yStaff: y0, h: rowH });
    const rowRight = G.left + gaps + total * scale;           // right edge of this row
    const labelW = (t) => t.length * 7.3;                       // rough width of an italic label

    // string names
    song.tuning.strings.forEach((m, s) => {
      const y = y0 + (nStr - 1 - s) * G.gap;
      el('text', { x: G.left - 8, y: y + 3.5, class: 'str-name', 'text-anchor': 'end' }, layers.staff)
        .textContent = noteName(m, false);
    });

    let x = G.left;
    ids.forEach((bi, k) => {
      x += gapBefore(bi, k === 0);
      const w = barW[bi] * scale;
      const bar = song.bars[bi];
      const k2 = (w - G.padL - G.padR) / grids[bi].content;
      const xs = grids[bi].xs.map((v) => v * k2);   // slot boundary -> x offset after padL
      const B = { index: bi, x, y: y0, w, xs, row: r, start: bar.start, end: bar.end };
      layout.bars.push(B);

      // highlight rect (loop / current)
      B.bgEl = el('rect', { x, y: y0 - 22, width: w, height: staffH + 22 + G.rhythm - 8, class: 'bar-bg', 'data-bar': bi }, layers.bg);

      // strings
      for (let s = 0; s < nStr; s++) {
        const y = y0 + s * G.gap;
        el('line', { x1: x, x2: x + w, y1: y, y2: y, class: 'str-line' }, layers.staff);
      }
      // bar lines
      el('line', { x1: x, x2: x, y1: y0, y2: y0 + staffH, class: 'bar-line' }, layers.staff);
      if (k === ids.length - 1) {
        const end = bi === song.bars.length - 1;
        el('line', { x1: x + w, x2: x + w, y1: y0, y2: y0 + staffH, class: end ? 'bar-line end' : 'bar-line' }, layers.staff);
        if (end) el('line', { x1: x + w - 4, x2: x + w - 4, y1: y0, y2: y0 + staffH, class: 'bar-line' }, layers.staff);
      }
      const mk = marks[bi] || {};
      if (bi > 0 && (mk.br || mk.gap || mk.label)) {
        // section start: double bar line
        el('line', { x1: x + 3, x2: x + 3, y1: y0, y2: y0 + staffH, class: 'bar-line' }, layers.staff);
      }
      el('text', { x: x + 3, y: y0 - 8, class: 'bar-num' + (mk.br || mk.gap || mk.label ? ' marked' : '') }, layers.staff).textContent = bi + 1;
      el('rect', { x: x - 2, y: y0 - 21, width: 24, height: 17, class: 'bar-hit', 'data-bar': bi }, layers.cursor)
        .appendChild(el('title')).textContent = `Bar ${bi + 1}: tap for line break / spacing / section name`;
      if (mk.label) {
        // keep the name on the page: shift it left if it would run past the end of the row
        const lx = Math.max(G.left, Math.min(x + (bi === 0 ? 0 : 3), rowRight - labelW(mk.label)));
        el('text', { x: lx, y: y0 - 22, class: 'section-label' }, layers.staff).textContent = mk.label;
      }
      if (bi === 0) {
        // tempo sits on the label line (above the bar number), after the section name if any
        const tx = x + (mk.label ? labelW(mk.label) + 12 : 0);
        const t = el('text', { x: tx, y: y0 - 22, class: 'tempo' }, layers.staff);
        el('tspan', { class: 'q' }, t).textContent = '♩';
        el('tspan', {}, t).textContent = ` = ${song.bpm}`;
      }

      // events
      const stemTop = y0 + staffH + 8;
      const beamY = stemTop + 24;
      const beatGroups = new Map();
      for (const e of bar.events) {
        const ex = x + G.padL + xs[e.slot];
        if (e.type === 'rest') { drawRest(layers.notes, ex, y0, staffH, e.units); continue; }
        const nt = e.note;
        const y = y0 + (nStr - 1 - nt.string) * G.gap;
        const g = el('g', { class: 'note' + (nt.outOfRange ? ' oor' : ''), 'data-id': nt.id }, layers.notes);
        const label = String(nt.fret);
        const tw = label.length * 7.4 + 4;
        el('rect', { x: ex - tw / 2, y: y - 7, width: tw, height: 14, rx: 3, class: 'note-bg' }, g);
        const txt = el('text', { x: ex, y: y + 4.5, 'text-anchor': 'middle', class: 'fret' }, g);
        txt.textContent = label;
        if (nt.legato) {
          const prevUp = nt.legatoDir !== undefined ? nt.legatoDir : 1;
          const x1 = ex - tw / 2 - 9, x2 = ex - tw / 2 - 1;
          el('line', { x1, x2, y1: y + (prevUp > 0 ? 5 : -5), y2: y + (prevUp > 0 ? -5 : 5), class: 'slide' }, g);
        }
        layout.noteEls.set(nt.id, { g, x: ex, y, bar: bi });

        // rhythm
        if (e.units < 16) {
          const len = e.units >= 8 ? 14 : 24;
          el('line', { x1: ex, x2: ex, y1: stemTop, y2: stemTop + len, class: 'stem' }, layers.notes);
        }
        if ([12, 6, 3].includes(e.units)) el('circle', { cx: ex + 5, cy: stemTop + 21, r: 1.8, class: 'dot' }, layers.notes);
        if (e.units < 4 || e.units === 3) {
          const beat = Math.floor(e.slot / song.grid);
          if (!beatGroups.has(beat)) beatGroups.set(beat, []);
          beatGroups.get(beat).push({ x: ex, units: e.units });
        }
      }
      for (const grp of beatGroups.values()) drawBeams(layers.notes, grp, beamY);
      x += w;
    });
  });

  // cursor
  layout.lyricY = (r) => layout.rows[r].yStaff + staffH + G.rhythm + 10; // baseline of the lyric band
  if (lyrics.length || syllables.length) drawLyrics(layout, song, lyrics, layers.notes, staffH, syllables);
  layout.cursor = el('rect', { x: 0, y: 0, width: 2, height: staffH + 24, class: 'cursor', rx: 1 }, layers.cursor);
  layout.cursor.style.display = 'none';
  layout.staffH = staffH;
  return layout;
}

function drawBeams(g, grp, y) {
  const level = (u) => (u <= 1 ? 2 : 1); // 16th = 2 beams, 8th (2) / dotted 8th (3) = 1
  if (grp.length === 1) {
    const { x, units } = grp[0];
    for (let b = 0; b < level(units); b++) {
      el('path', { d: `M${x} ${y - b * 5} q 6 -3 7 -10`, class: 'flag' }, g);
    }
    return;
  }
  const x0 = grp[0].x, x1 = grp[grp.length - 1].x;
  el('line', { x1: x0, x2: x1, y1: y, y2: y, class: 'beam' }, g);
  for (let i = 0; i < grp.length; i++) {
    if (level(grp[i].units) < 2) continue;
    const prev = grp[i - 1], next = grp[i + 1];
    if (next && level(next.units) === 2) {
      el('line', { x1: grp[i].x, x2: next.x, y1: y - 5, y2: y - 5, class: 'beam' }, g);
    } else if (!(prev && level(prev.units) === 2)) {
      const dir = next ? 1 : -1;
      el('line', { x1: grp[i].x, x2: grp[i].x + dir * 7, y1: y - 5, y2: y - 5, class: 'beam' }, g);
    }
  }
}

function drawRest(g, x, y0, staffH, units) {
  const cy = y0 + staffH / 2;
  if (units >= 16) el('rect', { x: x - 5, y: cy - 4, width: 10, height: 4, class: 'rest' }, g);
  else if (units >= 8) el('rect', { x: x - 5, y: cy, width: 10, height: 4, class: 'rest' }, g);
  else if (units >= 4) {
    el('path', { d: `M${x - 2} ${cy - 10} l5 6 l-5 5 l5 6 q-6 -2 -4 4`, class: 'rest-q' }, g);
  } else {
    const n = units >= 2 ? 1 : 2;
    el('path', { d: `M${x + 4} ${cy - 8} l-5 ${12 + (n - 1) * 5}`, class: 'rest-q' }, g);
    for (let i = 0; i < n; i++) {
      el('circle', { cx: x - 2 + i * -1, cy: cy - 7 + i * 5, r: 2, class: 'rest' }, g);
      el('path', { d: `M${x - 2 + i * -1} ${cy - 6 + i * 5} q4 1 ${6 - i} -2`, class: 'rest-q' }, g);
    }
  }
}

/**
 * Slot positions inside one bar.
 * 'compact': each note/rest gets a width from its own length (log scale), so a bar
 *            with one whole note is narrow and busy bars get the room.
 * 'time':    positions are proportional to time (beat 3 is always halfway).
 * Returns { xs: offsets for slot boundaries 0..spb, content: total width }.
 */
function barGrid(bar, song, mode, zoom) {
  const spb = song.spb, upS = 4 / song.grid;
  const xs = new Array(spb + 1).fill(0);
  if (mode === 'time') {
    let minGap = spb;
    const ev = bar.events;
    for (let i = 1; i < ev.length; i++) minGap = Math.min(minGap, ev[i].slot - ev[i - 1].slot);
    if (ev.length) minGap = Math.min(minGap, spb - ev[ev.length - 1].slot);
    let slotW = Math.min(30, Math.max(8, 30 / Math.max(1, minGap))) * zoom;
    slotW = Math.max(slotW, (130 * zoom - G.padL - G.padR) / spb);
    for (let s = 0; s <= spb; s++) xs[s] = s * slotW;
    return { xs, content: spb * slotW };
  }
  const starts = bar.events.map((e) => e.slot).filter((v, i, a) => a.indexOf(v) === i).sort((a, b) => a - b);
  if (starts[0] !== 0) starts.unshift(0);
  let pos = 0;
  starts.forEach((a, i) => {
    const b = i + 1 < starts.length ? starts[i + 1] : spb;
    const ev = bar.events.find((e) => e.slot === a);
    const len16 = Math.max(1, (b - a) * upS);
    let w = (24 + 8 * Math.log2(len16)) * zoom;          // 16th 24px ... whole 56px (at 100%)
    if (ev?.note) w += (String(ev.note.fret).length - 1) * 5 * zoom + (ev.note.legato ? 8 : 0);
    for (let s = a; s <= b; s++) xs[s] = pos + (w * (s - a)) / (b - a);
    pos += w;
  });
  return { xs, content: Math.max(pos, 30 * zoom) };
}

/**
 * Lyrics: each line starts at its time and runs until the next line starts. Words are
 * laid out left to right and continue on the next row when a row ends; if there still
 * isn't room, the last piece is squeezed.
 */
function drawLyrics(layout, song, lyrics, g, staffH, syllables = []) {
  const CH = 6.4; // rough width of a character at the lyric font size
  const bars = new Map(layout.bars.map((B) => [B.index, B]));
  const lastBar = layout.bars[layout.bars.length - 1];
  const rowEnd = new Map(), rowStart = new Map();
  for (const B of layout.bars) {
    rowEnd.set(B.row, Math.max(rowEnd.get(B.row) || 0, B.x + B.w));
    rowStart.set(B.row, Math.min(rowStart.get(B.row) ?? Infinity, B.x));
  }
  const posOf = (t) => {
    const q = (t - song.offset) / song.slotDur;
    let bi = Math.floor(q / song.spb);
    if (bi < 0) return { row: 0, x: rowStart.get(0) };
    if (!bars.has(bi)) return { row: lastBar.row, x: lastBar.x + lastBar.w };
    const B = bars.get(bi);
    return { row: B.row, x: xAt(B, q - bi * song.spb) };
  };
  layout.lyricEls = [];
  const hasWords = (t0, t1) => syllables.some((w) => w.t >= t0 - 1e-3 && w.t < t1 - 1e-3);
  lyrics.forEach((ly, i) => {
    if (hasWords(ly.t, i + 1 < lyrics.length ? lyrics[i + 1].t : Infinity)) return; // shown word by word instead
    const a = posOf(ly.t);
    const b = i + 1 < lyrics.length ? posOf(lyrics[i + 1].t) : { row: lastBar.row, x: rowEnd.get(lastBar.row) };
    const segs = [];
    for (let r = a.row; r <= Math.max(a.row, b.row); r++) {
      const x0 = r === a.row ? a.x - 3 : rowStart.get(r) + 4;
      const x1 = (r === b.row ? b.x : rowEnd.get(r)) - 6;
      if (x1 > x0 + 8 || r === a.row) segs.push({ r, x0, x1: Math.max(x1, x0 + 8) });
    }
    const words = ly.text.split(/\s+/).filter(Boolean);
    const els = [];
    let wi = 0;
    segs.forEach((sg, k) => {
      const last = k === segs.length - 1;
      let line = '';
      while (wi < words.length) {
        const next = line ? `${line} ${words[wi]}` : words[wi];
        if (!last && line && next.length * CH > sg.x1 - sg.x0) break;
        line = next; wi++;
        if (!last && line.length * CH > sg.x1 - sg.x0) break; // one long word
      }
      if (!line) return;
      const y = layout.rows[sg.r].yStaff + staffH + G.rhythm + 10;
      const attrs = { x: sg.x0, y, class: 'lyric' };
      const room = sg.x1 - sg.x0;
      if (line.length * CH > room) { attrs.textLength = room; attrs.lengthAdjust = 'spacingAndGlyphs'; }
      const t = el('text', attrs, g);
      t.textContent = line;
      els.push(t);
    });
    layout.lyricEls.push({ idx: ly.idx, t0: ly.t, t1: i + 1 < lyrics.length ? lyrics[i + 1].t : Infinity, els });
  });
  // words / syllables typed on the tab: centred on their beat, squeezed only if they'd overlap the next one
  syllables.forEach((w, i) => {
    const a = posOf(w.t), nxt = syllables[i + 1] ? posOf(syllables[i + 1].t) : null;
    const room = nxt && nxt.row === a.row ? nxt.x - a.x - 4 : Infinity;
    const y = layout.rows[a.row].yStaff + staffH + G.rhythm + 10;
    const attrs = { x: a.x, y, class: 'lyric word', 'text-anchor': 'middle' };
    const est = w.text.length * CH;
    if (est > room && room > 6) { attrs.textLength = room; attrs.lengthAdjust = 'spacingAndGlyphs'; }
    const t = el('text', attrs, g);
    t.textContent = w.text;
    layout.lyricEls.push({ word: true, t0: w.t, t1: syllables[i + 1] ? syllables[i + 1].t : w.t + 2, els: [t] });
  });
}

/** Make every grid slot at least `min` px wide (used while adding notes, so each beat is easy to click). */
function widenSlots(g, min) {
  if (!min) return g;
  const xs = [0];
  for (let s = 1; s < g.xs.length; s++) xs.push(xs[s - 1] + Math.max(min, g.xs[s] - g.xs[s - 1]));
  return { xs, content: Math.max(g.content, xs[xs.length - 1]) };
}

/** x of a (fractional) grid slot inside bar B. */
function xAt(B, slot) {
  const i = Math.max(0, Math.min(B.xs.length - 2, Math.floor(slot)));
  const f = Math.max(0, Math.min(1, slot - i));
  return B.x + G.padL + B.xs[i] + (B.xs[i + 1] - B.xs[i]) * f;
}
/** Inverse of xAt. */
function slotAt(B, px) {
  const off = px - B.x - G.padL;
  for (let i = 0; i < B.xs.length - 1; i++) {
    if (off < B.xs[i + 1] || i === B.xs.length - 2) {
      const span = B.xs[i + 1] - B.xs[i] || 1;
      return Math.max(0, Math.min(B.xs.length - 1.001, i + (off - B.xs[i]) / span));
    }
  }
  return 0;
}

/** Map playback time -> {x, y, bar} using quantized grid. */
export function cursorPos(layout, song, t) {
  const q = (t - song.offset) / song.slotDur;
  const bi = Math.floor(q / song.spb);
  const B = layout.bars[bi] ? layout.bars.find((b) => b.index === bi) : null;
  if (!B) return null;
  return { x: xAt(B, q - bi * song.spb), y: B.y, bar: bi, B };
}

/** Map an x/y click to a time. */
export function timeAt(layout, song, px, py) {
  const B = layout.bars.find((b) => px >= b.x && px < b.x + b.w && py >= b.y - G.top && py < b.y - G.top + layout.rowH);
  if (!B) return null;
  const slot = Math.min(song.spb - 0.001, slotAt(B, px));
  return { t: song.offset + (B.index * song.spb + slot) * song.slotDur, bar: B.index };
}

/** Rectangles covering the time range [a, b) across bars/rows. */
export function rangeRects(layout, song, a, b) {
  const out = [];
  for (const B of layout.bars) {
    if (b <= B.start || a >= B.end) continue;
    const xa = a <= B.start ? B.x : xAt(B, (a - B.start) / song.slotDur);
    const xb = b >= B.end ? B.x + B.w : xAt(B, (b - B.start) / song.slotDur);
    out.push({ x: xa, y: B.y - 22, width: Math.max(1, xb - xa), height: layout.staffH + 22 + 36 });
  }
  return out;
}

/**
 * Where a click lands on the grid: bar, nearest slot, string, and the slot's start time.
 * Returns null outside the tab.
 */
export function gridAt(layout, song, px, py) {
  const hit = timeAt(layout, song, px, py);
  if (!hit) return null;
  const B = layout.bars.find((b) => b.index === hit.bar);
  const slot = Math.max(0, Math.min(song.spb - 1, Math.round(slotAt(B, px))));
  const nStr = song.tuning.strings.length;
  const s = Math.max(0, Math.min(nStr - 1, nStr - 1 - Math.round((py - B.y) / G.gap)));
  return { bar: hit.bar, slot, s, t: song.offset + (hit.bar * song.spb + slot) * song.slotDur };
}
