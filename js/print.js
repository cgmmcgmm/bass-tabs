// Print preview: lays the tab out on real pages (portrait/landscape, A4/Letter).
import { renderTab } from './tab-render.js';

const PX = 96 / 25.4;           // CSS px per mm
const MARGIN = 12;              // mm
const PAPERS = { a4: [210, 297], letter: [215.9, 279.4] };

let styleEl = null;

/**
 * Build the pages into `root`. Returns { pages, wmm, hmm }.
 * o: { orient, paper, zoom, spacing, marks, title, subtitle }
 */
export function buildPrint(root, song, o) {
  const [pw, ph] = PAPERS[o.paper] || PAPERS.a4;
  const [wmm, hmm] = o.orient === 'landscape' ? [ph, pw] : [pw, ph];
  const cw = (wmm - 2 * MARGIN) * PX, ch = (hmm - 2 * MARGIN) * PX;

  // Lay out the whole tab at the page's content width, off screen.
  const tmp = document.createElement('div');
  tmp.style.cssText = `position:absolute;left:-100000px;top:0;width:${cw}px`;
  document.body.appendChild(tmp);
  const L = renderTab(tmp, song, { width: cw, spacing: o.spacing, zoom: o.zoom, marks: o.marks });
  for (const sel of ['.layer-cursor', '.layer-loop', '.bar-hit']) L.svg.querySelectorAll(sel).forEach((e) => e.remove());
  L.svg.querySelectorAll('.active, .selected, .cur').forEach((e) => e.classList.remove('active', 'selected', 'cur'));
  const markup = L.svg.innerHTML;
  const fullW = L.width;
  tmp.remove();

  // Paginate whole rows.
  const HEADER = 64, FOOTER = 22;
  const pages = [];
  let page = { rows: [] }, used = HEADER;
  for (const r of L.rows) {
    if (page.rows.length && used + r.h > ch - FOOTER) { pages.push(page); page = { rows: [] }; used = 0; }
    page.rows.push(r); used += r.h;
  }
  if (page.rows.length || !pages.length) pages.push(page);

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
      const y0 = pg.rows[0].y, h = pg.rows.reduce((s, r) => s + r.h, 0);
      html += `<svg class="tab-svg" width="${fullW}" height="${h}" viewBox="0 ${y0} ${fullW} ${h}">${markup}</svg>`;
    }
    html += `<footer class="print-foot">${esc(o.title || '')} · page ${i + 1} of ${pages.length}</footer>`;
    sheet.innerHTML = html;
    root.appendChild(sheet);
  });

  // Page size for the browser's print dialog.
  if (!styleEl) { styleEl = document.createElement('style'); document.head.appendChild(styleEl); }
  const size = `${o.paper === 'letter' ? 'letter' : 'A4'} ${o.orient === 'landscape' ? 'landscape' : 'portrait'}`;
  styleEl.textContent = `@page { size: ${size}; margin: 0; }`;
  return { pages: pages.length, wmm, hmm };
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
