// Print preview: lays the tab out on real pages (portrait/landscape, A4/Letter).
import { renderTab } from './tab-render.js';

const PX = 96 / 25.4;           // CSS px per mm
const MARGIN = 12;              // mm
const PAPERS = { a4: [210, 297], letter: [215.9, 279.4] };

let styleEl = null;

/**
 * Build the pages into `root`. Returns { pages, wmm, hmm }.
 * o: { orient, paper, size, hspace, vspace, linesPerPage, spacing, marks, lyrics, title, subtitle }
 */
export function buildPrint(root, song, o) {
  const [pw, ph] = PAPERS[o.paper] || PAPERS.a4;
  const [wmm, hmm] = o.orient === 'landscape' ? [ph, pw] : [pw, ph];
  const cw = (wmm - 2 * MARGIN) * PX, ch = (hmm - 2 * MARGIN) * PX;

  // Lay out the tab off screen. `scale` is the print size of everything (config: print.size).
  const tmp = document.createElement('div');
  tmp.style.cssText = `position:absolute;left:-100000px;top:0;width:${cw}px`;
  document.body.appendChild(tmp);
  const base = { spacing: o.spacing, zoom: o.hspace, marks: o.marks, lyrics: o.lyrics, syllables: o.syllables, rowGap: 0 };
  let scale = o.size || 0.8;
  const HEADER = 64, FOOTER = 22;

  // Rows without any gap: their count and height.
  let L0 = renderTab(tmp, song, { ...base, width: cw / scale });
  let nRows = L0.rows.length;
  let rowH0 = L0.rowH;
  // Room for rows on each page (in layout units, i.e. before scaling).
  const room = (k) => (ch - FOOTER - (k === 0 ? HEADER : 0)) / scale;

  // Place rows on pages: a fixed number per page spread evenly over the page, or as many
  // as fit with the chosen vertical gap.
  const lpp = o.linesPerPage || 0;
  if (lpp) {
    // Elements are only shrunk if even gap-less rows can't fit that many lines.
    const fit = Math.min(room(0) / Math.min(lpp, nRows), room(1) / lpp) / rowH0;
    if (fit < 1) {
      scale *= fit;
      L0 = renderTab(tmp, song, { ...base, width: cw / scale }); // smaller = more bars per line = fewer lines
      rowH0 = L0.rowH; nRows = L0.rows.length;
    }
  }
  const gap = lpp ? 0 : 18 * (o.vspace ?? 1);   // layout px between lines in Auto mode
  const pages = [];                              // [{ rows: [r...], pitch }]
  for (let r = 0; r < nRows;) {
    const k = pages.length, h = room(k);
    let n = lpp ? lpp : Math.max(1, Math.floor((h + gap) / (rowH0 + gap)));
    n = Math.min(n, nRows - r);
    // Lines per page: spread the lines so the last one ends at the bottom of the page
    // (but never further apart than 2.5 rows).
    const pitch = lpp ? (lpp > 1 ? Math.min((h - rowH0) / (lpp - 1), rowH0 * 2.5) : rowH0) : rowH0 + gap;
    pages.push({ rows: Array.from({ length: n }, (_, i) => r + i), pitch, h });
    r += n;
  }
  if (!pages.length) pages.push({ rows: [], pitch: rowH0, h: room(0) });
  const STRIDE = Math.ceil(room(0) + rowH0) + 200; // pages are stacked apart in one layout
  const rowY = [];
  pages.forEach((pg, k) => pg.rows.forEach((r, i) => { rowY[r] = k * STRIDE + i * pg.pitch; }));
  const L = renderTab(tmp, song, { ...base, width: cw / scale, rowY });
  for (const sel of ['.layer-cursor', '.layer-loop', '.bar-hit']) L.svg.querySelectorAll(sel).forEach((e) => e.remove());
  L.svg.querySelectorAll('.active, .selected, .cur').forEach((e) => e.classList.remove('active', 'selected', 'cur'));
  const markup = L.svg.innerHTML;
  const fullW = L.width;
  tmp.remove();

  root.innerHTML = '';
  const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;');
  pages.forEach((pg, i) => {
    const sheet = document.createElement('div');
    sheet.className = 'print-page';
    sheet.style.width = `${wmm}mm`;
    sheet.style.height = `${hmm - 0.6}mm`; // a hair under the sheet so no blank pages are added
    sheet.style.padding = `${MARGIN}mm`;
    let html = '';
    if (i === 0) {
      html += `<header class="print-head"><h1>${esc(o.title || 'Untitled')} <span>Bass Tab</span></h1><p>${esc(o.subtitle || '')}</p></header>`;
    }
    if (pg.rows.length) {
      const y0 = i * STRIDE, h = (pg.rows.length - 1) * pg.pitch + rowH0;
      html += `<svg class="tab-svg" width="${fullW * scale}" height="${h * scale}" viewBox="0 ${y0} ${fullW} ${h}">${markup}</svg>`;
    }
    html += `<footer class="print-foot">${esc(o.title || '')} · page ${i + 1} of ${pages.length}</footer>`;
    sheet.innerHTML = html;
    root.appendChild(sheet);
  });

  // Page size for the browser's print dialog.
  if (!styleEl) { styleEl = document.createElement('style'); document.head.appendChild(styleEl); }
  const size = `${o.paper === 'letter' ? 'letter' : 'A4'} ${o.orient === 'landscape' ? 'landscape' : 'portrait'}`;
  styleEl.textContent = `@page { size: ${size}; margin: 0; }`;
  // vertical space actually used (for showing it when Lines per page decides it)
  const usedGap = pages[0] ? (pages[0].pitch - rowH0) / 18 : 0;
  return { pages: pages.length, wmm, hmm, scale, vspace: usedGap, linesOnFirstPage: pages[0] ? pages[0].rows.length : 0 };
}

/** Scale the sheets so they fit the preview area's width. */
export function fitPreview(root, availW) {
  for (const sheet of root.querySelectorAll('.print-page')) {
    const w = sheet.offsetWidth, h = sheet.offsetHeight;
    const s = Math.min(1, (availW - 24) / w);
    let wrap = sheet.parentElement;
    if (!wrap.classList.contains('print-wrap')) {
      wrap = document.createElement('div');
      wrap.className = 'print-wrap';
      sheet.replaceWith(wrap);
      wrap.appendChild(sheet);
    }
    wrap.style.width = `${w * s}px`;
    wrap.style.height = `${h * s}px`;
    sheet.style.transform = `scale(${s})`;
  }
}
