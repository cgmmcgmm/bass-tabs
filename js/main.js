import { TUNINGS, segmentNotes, estimateTempo, arrange, positionsFor, noteName, toAsciiTab } from './transcribe.js';
import { renderTab, cursorPos, timeAt, rangeRects, gridAt } from './tab-render.js';
import { pluck, click, makeDemo, encodeWav, SYNTH_PRESETS } from './synth.js';
import { toMidi } from './midi.js';
import { buildPrint, fitPreview } from './print.js';
import { folderKey, rememberFolder, recallFolder, folderPermission, filesFromFolder } from './folders.js';
import { Mixer } from './mixer.js';
import { loadConfig } from './config.js';
import { KINDS, autoLabel, setAutoLabels, setUnknownLabel } from './kinds.js';
import { helper, connectHelper, setHelperUrl, separate, fetchStem } from './helper.js';

const CONFIG = await loadConfig();
if (CONFIG.auto_labels) setAutoLabels(CONFIG.auto_labels);
setUnknownLabel(CONFIG.mixer.unknown_label);

const $ = (id) => document.getElementById(id);
const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
const mixer = new Mixer();
const audio = mixer; // same API as an <audio> element (currentTime, play, pause, ...)
const ANALYSIS_SR = 11025;
const HOP = 128;

const state = {
  feat: null, seg: null, song: null, layout: null, title: '',
  selected: null, loop: null, loopOn: false, metro: false, countIn: false,
  speed: 1, playing: false, countingIn: false,
  tabTrack: null, // id of the track the tab is transcribed from
  barMarks: {},   // bar index -> { br, gap, label }: manual line breaks / spacing / section names
  lyrics: { text: '', at: {}, syl: [] }, // at: line index -> start time (s); syl: words typed on the tab [{ t, text }]
  minBars: 0,     // keep at least this many bars (empty bars added by hand)
  editMode: false, noteLen: 4, // 'Add notes' mode; length for new notes in 16ths
};

/* ---------- settings ---------- */
for (const [k, t] of Object.entries(TUNINGS)) {
  const o = document.createElement('option'); o.value = k; o.textContent = t.name; $('tuning').appendChild(o);
}
function applyConfigDefaults() {
  const c = CONFIG;
  const set = (id, v) => { if (v !== undefined && v !== '') { $(id).value = v; $(id).dispatchEvent(new Event('input')); } };
  if (c.instrument.tuning !== 'auto' && TUNINGS[c.instrument.tuning]) { $('tuning').value = c.instrument.tuning; $('tuning').dataset.auto = 'no'; }
  else $('tuning').dataset.auto = '';
  set('max-fret', c.instrument.frets);
  if (['compact', 'time'].includes(c.layout.spacing)) $('spacing').value = c.layout.spacing;
  set('zoom', c.layout.zoom);
  if (['1', '2', '4', 'fine'].includes(String(c.lyrics.step))) $('ly-step').value = String(c.lyrics.step);
  if (c.print.orientation === 'landscape') document.querySelector('input[name=orient][value=landscape]').checked = true;
  if (c.print.paper === 'letter') $('print-paper').value = 'letter';
  if (c.print.size) $('print-size').value = c.print.size;
  if (c.print.spacing) $('print-space').value = c.print.spacing;
  if (c.print.vertical_space != null && c.print.vertical_space !== '') $('print-vspace').value = c.print.vertical_space;
  if (+c.print.lines_per_page > 0) $('print-lpp').value = String(Math.min(20, +c.print.lines_per_page));
  set('grid', +c.rhythm.grid === 16 ? 4 : 2);
  set('beats', c.rhythm.beats_per_bar);
  set('sens', c.detection.onset_sensitivity);
  set('min-note', c.detection.min_note_ms);
  set('min-conf', c.detection.pitch_confidence);
  set('gate', c.detection.noise_gate_db);
  set('vol-synth', c.playback.tab_synth_volume);
  if (SYNTH_PRESETS[c.playback.synth_preset]) $('synth-preset').value = c.playback.synth_preset;
  set('vol-metro', c.playback.metronome_volume);
}
const fmt = { sens: (v) => v, 'min-note': (v) => v + ' ms', 'min-conf': (v) => v, gate: (v) => v + ' dB' };
for (const id of Object.keys(fmt)) {
  const upd = () => ($(id + '-out').textContent = fmt[id]($(id).value));
  $(id).addEventListener('input', upd); upd();
}
const segOpts = () => ({
  sensitivity: +$('sens').value, minNoteMs: +$('min-note').value, minConf: +$('min-conf').value, gateDb: +$('gate').value,
});
const arrOpts = () => ({
  bpm: Math.max(20, +$('bpm').value || 120), offset: +$('offset').value || 0,
  grid: +$('grid').value, beatsPerBar: +$('beats').value,
  tuning: TUNINGS[$('tuning').value], maxFret: Math.max(5, Math.min(30, +$('max-fret').value || 20)),
  transpose: state.transpose || 0,
  minBars: state.minBars || 0,
});

/* ---------- loading ---------- */
function showView(v) {
  $('empty').hidden = v !== 'empty';
  $('progress').hidden = v !== 'progress';
  $('song').hidden = v !== 'song';
}
function setProgress(label, p) {
  $('progress-label').textContent = label;
  $('progress-fill').style.width = Math.round(p * 100) + '%';
}

const AUDIO_RE = /\.(wav|wave|mp3|m4a|aac|mp4|ogg|oga|opus|flac|aif|aiff|caf|webm)$/i;
const PROJECT_RE = /\.(basstab|json)$/i;
const baseName = (n) => n.replace(/\.[^.]+$/, '');
// "My Song - bass.wav" -> "My Song"
const songTitle = (n) => baseName(n)
  .replace(/\s*-\s*(bass|drums|vocals|other|guitar|piano|keys|metronome)(-.*)?$/i, '') // "Song - bass", Moises "Song-bass-D minor-119bpm-440hz"
  .trim() || baseName(n);
const guessBass = (tracks) => {
  const key = String(CONFIG.mixer.tab_track_match || 'bass').toLowerCase();
  return tracks.find((t) => t.name.toLowerCase().includes(key)) || tracks[0];
};

/** Entry point for files from the picker, drag & drop or a folder. */
async function openFiles(fileList, { add = false, handles = null } = {}) {
  const files = [...fileList];
  const project = files.find((f) => PROJECT_RE.test(f.name));
  const audioFiles = files.filter((f) => f !== project && (AUDIO_RE.test(f.name) || f.type.startsWith('audio/')));
  if (handles) { // remember where things came from, so pickers can open there next time
    for (const h of handles) if (AUDIO_RE.test(h.name)) state.audioHandle = h;
    const ph = handles.find((h) => PROJECT_RE.test(h.name));
    if (ph) state.projectHandle = ph;
  }
  try {
    if (project) return await loadProject(JSON.parse(await project.text()), audioFiles, baseName(baseName(project.name)), project.name);
    if (!audioFiles.length) {
      if (files.length) alert('No audio files found. Choose WAV, MP3, M4A (or a saved .basstab project).');
      return;
    }
    if (add && state.song) await addTracks(audioFiles);
    else await newProject(audioFiles);
  } catch (err) {
    console.error(err);
    alert(err.message || String(err));
    showView(state.song ? 'song' : 'empty');
  }
}

async function decodeAll(files, opts = () => ({})) {
  const out = [];
  for (let i = 0; i < files.length; i++) {
    setProgress(`Loading ${files[i].name}…`, 0.02 + 0.06 * (i / files.length));
    try { out.push(await mixer.addFile(files[i], opts(files[i]))); }
    catch (e) { console.error(e); alert(`Couldn't decode "${files[i].name}" as audio. Try WAV, MP3 or M4A.`); }
  }
  return out;
}

async function newProject(files) {
  pause();
  showView('progress');
  mixer.clear();
  state.feat = null; state.seg = null; state.song = null;
  state.loop = null; state.loopOn = false; state.selected = null; mixer.setLoop(null);
  state.barMarks = {}; state.minBars = 0; undoStack.length = 0; redoStack.length = 0;
  state.lyrics = { text: '', at: {}, syl: [] }; $('lyrics-text').value = '';
  setTranspose(0);
  if (CONFIG.instrument.tuning !== 'auto' && TUNINGS[CONFIG.instrument.tuning]) $('tuning').dataset.auto = 'no';
  else $('tuning').dataset.auto = '';
  const loaded = await decodeAll(files);
  if (!loaded.length) { showView('empty'); return; }
  const tab = guessBass(loaded.map((l) => l.track));
  state.title = songTitle(tab.name);
  await transcribeTrack(tab.id, loaded.find((l) => l.track === tab).buffer, { tempo: true, tuning: true });
  renderMixer();
}

async function addTracks(files) {
  const loaded = await decodeAll(files);
  renderMixer();
  if (loaded.length) toast(`Added ${loaded.map((l) => l.track.name).join(', ')}`);
}

/** Analyze one track and build the tab from it. */
async function transcribeTrack(id, buffer, { tempo = false, tuning = false, notes = null } = {}) {
  const track = mixer.tracks.find((t) => t.id === id);
  if (!buffer) buffer = await mixer.ctx.decodeAudioData(await track.file.arrayBuffer());
  showView('progress'); setProgress('Resampling…', 0.08);
  const len = Math.ceil(buffer.duration * ANALYSIS_SR);
  const off = new OfflineAudioContext(1, len, ANALYSIS_SR);
  const src = off.createBufferSource(); src.buffer = buffer; src.connect(off.destination); src.start();
  const samples = (await off.startRendering()).getChannelData(0).slice();
  state.feat = await analyze(samples);
  state.tabTrack = id;
  setProgress('Transcribing…', 1);
  showView('song');
  if (notes) {
    state.seg = { notes, tuningShift: 0, onsets: [] };
    rearrange();
  } else retranscribe(tempo, tuning);
  updateTime();
}

/* ---------- projects ---------- */
const SETTING_IDS = ['ly-step', 'print-size', 'print-lpp', 'print-vspace', 'print-space', 'spacing', 'zoom', 'synth-preset', 'tuning', 'max-fret', 'bpm', 'offset', 'beats', 'grid', 'sens', 'min-note', 'min-conf', 'gate', 'vol-synth', 'vol-metro'];

function projectData() {
  const tab = mixer.tracks.find((t) => t.id === state.tabTrack);
  return {
    app: 'bass-tabs', version: 1, savedAt: new Date().toISOString(), title: state.title,
    tracks: mixer.tracks.map((t) => ({ name: t.name, size: t.size, vol: t.vol, mute: t.mute, solo: t.solo, tab: t.id === state.tabTrack, protect: t.protect || undefined, label: t.label, kind: t.kind, ...(t.remote ? { remote: t.remote } : {}) })),
    tabTrack: tab?.name || null,
    settings: Object.fromEntries(SETTING_IDS.map((id) => [id, $(id).value])),
    tuningManual: $('tuning').dataset.auto === 'no',
    barMarks: Object.keys(state.barMarks).length ? state.barMarks : undefined,
    minBars: state.minBars || undefined,
    lyrics: state.lyrics.text || state.lyrics.syl?.length ? state.lyrics : undefined,
    speed: state.speed, transpose: state.transpose || 0, metro: state.metro, countIn: state.countIn,
    loop: state.loop ? { a: state.loop.a, b: state.loop.b, on: state.loopOn } : null,
    notes: state.seg ? state.seg.notes.map((n) => ({
      start: +n.start.toFixed(4), end: +n.end.toFixed(4), midi: n.midi, vel: +n.vel.toFixed(3),
      ...(n.legato ? { legato: true } : {}), ...(n.deleted ? { deleted: true } : {}), ...(n.pinned ? { pinned: n.pinned } : {}),
      ...(n.manual ? { manual: true } : {}),
    })) : null,
  };
}

async function saveProject() {
  if (!state.song) return;
  const name = (state.title || 'bass-tab') + '.basstab';
  const blob = new Blob([JSON.stringify(projectData(), null, 1)], { type: 'application/json' });
  if (window.showSaveFilePicker) {
    try {
      const startIn = state.projectHandle || state.audioHandle || state.projectDir;
      const h = await window.showSaveFilePicker({
        suggestedName: name, id: 'bass-tabs-save', ...(startIn ? { startIn } : {}),
        types: [{ description: 'Bass Tabs project', accept: { 'application/json': ['.basstab'] } }],
      });
      const w = await h.createWritable(); await w.write(blob); await w.close();
      state.projectHandle = h;
      if (state.projectDir) rememberFolder(folderKey(h.name), state.projectDir);
      toast('Project saved. Keep it in the same folder as the audio files.');
      return;
    } catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  toast('Project downloaded. Move it next to the audio files to reopen them together.');
}

async function loadProject(proj, files, fallbackTitle, projectFileName = '') {
  if (proj.app !== 'bass-tabs') throw new Error('That file is not a Bass Tabs project.');
  pause();
  showView('progress');
  mixer.clear(); state.feat = null; state.seg = null; state.song = null; state.selected = null;
  const byName = new Map(files.map((f) => [f.name.toLowerCase(), f]));
  const wanted = proj.tracks.map((t) => ({ t, f: byName.get(t.name.toLowerCase()) }));
  let missing = wanted.filter((w) => !w.f).map((w) => w.t.name);
  const key = folderKey(projectFileName);
  const fill = (found) => {
    for (const f of found) {
      const w = wanted.find((x) => !x.f && x.t.name.toLowerCase() === f.name.toLowerCase());
      if (w) w.f = f;
    }
    missing = wanted.filter((w) => !w.f).map((w) => w.t.name);
  };
  // 1) the folder this project's audio was found in last time (if the browser still allows it)
  const known = missing.length ? await recallFolder(key) : null;
  if (known && (await folderPermission(known)) === 'granted') {
    try { fill(await filesFromFolder(known, missing)); state.projectDir = known; } catch (e) { console.warn(e); }
  }
  if (missing.length) {
    showView(state.song ? 'song' : 'empty');
    const remotes = Object.fromEntries(proj.tracks.filter((t) => t.remote).map((t) => [t.name, t.remote]));
    const extra = await askForMissing(missing, remotes, { key, known });
    for (const f of extra) {
      const w = wanted.find((x) => !x.f && x.t.name.toLowerCase() === f.name.toLowerCase());
      if (w) w.f = f;
    }
    missing = wanted.filter((w) => !w.f).map((w) => w.t.name);
    showView('progress');
  }
  const loaded = await decodeAll(wanted.filter((w) => w.f).map((w) => w.f), (f) => {
    const t = proj.tracks.find((x) => x.name.toLowerCase() === f.name.toLowerCase());
    return { vol: t.vol, mute: t.mute, solo: t.solo, protect: t.protect, remote: t.remote, label: t.label, kind: t.kind };
  });
  for (const [id, v] of Object.entries(proj.settings || {})) if ($(id)) { $(id).value = v; $(id).dispatchEvent(new Event('input')); }
  $('tuning').dataset.auto = proj.tuningManual ? 'no' : '';
  state.title = proj.title || fallbackTitle;
  state.barMarks = proj.barMarks || {};
  state.minBars = proj.minBars || 0;
  state.lyrics = proj.lyrics ? { text: proj.lyrics.text || '', at: proj.lyrics.at || {}, syl: proj.lyrics.syl || [] } : { text: '', at: {}, syl: [] };
  $('lyrics-text').value = state.lyrics.text;
  setSpeed(proj.speed || 1);
  state.transpose = 0; setTranspose(proj.transpose || 0);
  state.metro = !!proj.metro; $('metro').classList.toggle('on', state.metro);
  state.countIn = !!proj.countIn; $('countin').classList.toggle('on', state.countIn);
  if (!loaded.length && !proj.tracks.length) { // a tab written by hand: no audio at all
    state.feat = null; state.tabTrack = null;
    state.seg = { notes: (proj.notes || []).map((n, i) => ({ ...n, id: i, legato: !!n.legato, fromOnset: true })), tuningShift: 0, onsets: [] };
    showView('song');
    rearrange(); renderMixer(); updateTime();
    toast(`Opened "${state.title}"`);
    return;
  }
  if (!loaded.length) {
    showView('empty');
    alert(`None of this project's audio files were selected.\nChoose the project together with: ${proj.tracks.map((t) => t.name).join(', ')}`);
    return;
  }
  const tab = loaded.find((l) => l.track.name.toLowerCase() === (proj.tabTrack || '').toLowerCase()) || loaded[0];
  const notes = tab.track.name.toLowerCase() === (proj.tabTrack || '').toLowerCase() && proj.notes
    ? proj.notes.map((n, i) => ({ ...n, id: i, legato: !!n.legato, fromOnset: true }))
    : null;
  await transcribeTrack(tab.track.id, tab.buffer, { notes, tempo: !notes });
  if (proj.loop) { state.loop = { a: proj.loop.a, b: proj.loop.b }; setLoopOn(!!proj.loop.on); if (!proj.loop.on) { state.loop = { a: proj.loop.a, b: proj.loop.b }; applyLoopHighlight(); } }
  renderMixer();
  if (missing.length) alert(`Still missing (you can add them later from the Mixer):\n${missing.join('\n')}`);
  else toast(`Opened "${state.title}"`);
}

/** Ask the user to locate a project's audio files. Resolves to File[] (possibly empty). */
function askForMissing(names, remotes = {}, { key = '', known = null } = {}) {
  const dlg = $('missing');
  $('missing-list').innerHTML = names.map((n) => `<li>${n.replace(/</g, '&lt;')}</li>`).join('');
  const fsa = !!window.showDirectoryPicker;
  const startIn = known || state.projectHandle || state.audioHandle;
  $('missing-folder').hidden = !fsa;
  $('missing-folder').textContent = state.projectHandle ? "Open the project's folder…" : 'Look in a folder…';
  $('missing-known').hidden = !(fsa && known);
  if (known) $('missing-known').textContent = `Use folder “${known.name}”`;
  $('missing-hint').hidden = !fsa;
  const fromHelper = names.filter((n) => remotes[n]);
  $('missing-helper').hidden = !(helper.url && fromHelper.length);
  return new Promise((resolve) => {
    const done = (files) => { dlg.close(); resolve(files); };
    const fromDir = async (dir) => {
      const found = await filesFromFolder(dir, names);
      if (found.length) { rememberFolder(key, dir); state.projectDir = dir; } // next time: automatic
      return found;
    };
    $('missing-known').onclick = async () => {
      if ((await folderPermission(known, true)) === 'granted') done(await fromDir(known));
    };
    $('missing-helper').onclick = async () => {
      $('missing-helper').textContent = 'Fetching…';
      const files = [];
      for (const n of fromHelper) {
        try { const r = await fetchStem(remotes[n]); files.push(new File([r.file], n, { type: 'audio/wav' })); }
        catch (e) { console.warn(e); }
      }
      $('missing-helper').textContent = 'Get stems from the helper';
      done(files);
    };
    $('missing-files').onchange = (e) => { const f = [...e.target.files]; e.target.value = ''; done(f); };
    $('missing-files').closest('label').onclick = window.showOpenFilePicker ? async (e) => {
      e.preventDefault();
      try {
        const hs = await window.showOpenFilePicker({ multiple: true, id: 'bass-tabs-open', ...(startIn ? { startIn } : {}) });
        done(await Promise.all(hs.map((h) => h.getFile())));
      } catch (err) { if (err.name !== 'AbortError') alert(err.message); }
    } : null;
    $('missing-folder').onclick = async () => {
      try {
        const dir = await window.showDirectoryPicker({ id: 'bass-tabs-folder', ...(startIn ? { startIn } : {}) });
        const found = await fromDir(dir);
        if (!found.length) { alert(`None of the files were in “${dir.name}”.`); return; }
        done(found);
      } catch (e) { if (e.name !== 'AbortError') alert(e.message); }
    };
    $('missing-skip').onclick = () => done([]);
    dlg.oncancel = () => resolve([]);
    dlg.showModal();
  });
}

/* ---------- stem separation (PC helper) ---------- */
function renderHelperStatus() {
  const st = $('helper-status');
  if (helper.url) {
    st.textContent = `Connected: ${helper.url} (${helper.info.device === 'cuda' ? 'GPU' : 'CPU'})`;
    st.className = 'small ok';
  } else {
    st.textContent = 'Not connected. Start the helper on your PC (helper/start.bat) and open the app from it, or enter its address.';
    st.className = 'small muted';
  }
  $('helper-url').value = helper.url || CONFIG.helper.url || '';
  renderMixer();
}
$('helper-connect').onclick = async () => {
  $('helper-status').textContent = 'Connecting…';
  await setHelperUrl($('helper-url').value);
  renderHelperStatus();
  if (!helper.url) $('helper-status').textContent = "Couldn't reach a helper at that address.";
};

let splitAbort = null;
function openSplit(track) {
  const dlg = $('split');
  $('split-name').textContent = track.name;
  const sel = $('split-model');
  sel.innerHTML = Object.entries(helper.info.models).map(([k, v]) => `<option value="${k}">${k} — ${v}</option>`).join('');
  $('split-progress').hidden = true; $('split-msg').textContent = '';
  $('split-start').disabled = false;
  $('split-start').onclick = () => runSplit(track, sel.value);
  $('split-cancel').onclick = () => { splitAbort?.abort(); dlg.close(); };
  dlg.showModal();
}

async function runSplit(track, model) {
  const fill = $('split-fill'), msg = $('split-msg');
  $('split-progress').hidden = false; $('split-start').disabled = true;
  splitAbort = new AbortController();
  const phases = { upload: [0, 0.1], separate: [0.1, 0.9], download: [0.9, 1] };
  try {
    msg.textContent = 'Preparing audio…';
    let wav = track.file;
    if (!/\.wav$/i.test(track.name)) {
      const buf = await ctx.decodeAudioData(await track.file.arrayBuffer());
      wav = encodeWav([...Array(buf.numberOfChannels).keys()].map((c) => buf.getChannelData(c)), buf.sampleRate);
    }
    const stems = await separate(wav, track.name, model, ({ phase, progress, message }) => {
      const [a, b] = phases[phase];
      fill.style.width = Math.round((a + (b - a) * (progress || 0)) * 100) + '%';
      msg.textContent = message || '';
    }, splitAbort.signal);
    msg.textContent = 'Adding stems…';
    const base = baseName(track.name);
    const added = [];
    for (const s of stems) {
      const name = `${base} - ${s.name}`;
      const { track: nt } = await mixer.addFile(new File([s.file], name, { type: 'audio/wav' }), { remote: s.remote });
      added.push(nt);
    }
    mixer.update(track.id, { mute: true });
    $('split').close();
    const bass = added.find((t) => /- bass\.wav$/i.test(t.name));
    if (bass && state.tabTrack === track.id) {
      state.title = base;
      await transcribeTrack(bass.id, null, { tempo: true, tuning: true });
      toast(`Added ${added.length} stems. The tab is now made from the bass stem; the original is muted.`);
    } else toast(`Added ${added.length} stems; the original track is muted.`);
    renderMixer();
  } catch (e) {
    if (e.name === 'AbortError') return;
    console.error(e);
    msg.textContent = 'Error: ' + e.message;
    $('split-start').disabled = false;
  }
}

/* ---------- mixer panel ---------- */
function updateSub() {
  const nt = mixer.tracks.length;
  $('song-sub').textContent = (state.subBase || '') + (nt > 1 ? ` · ${nt} tracks` : '');
}
mixer.addEventListener('tracks', updateSub);
function renderMixer() {
  const list = $('mixer-tracks');
  list.innerHTML = '';
  for (const t of mixer.tracks) {
    const row = document.createElement('div');
    row.className = 'mix-row';
    autoLabel(t);
    const K = KINDS[t.kind] || KINDS.other;
    const esc = (x) => String(x).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
    row.innerHTML = `
      <label class="tab-src" title="Make the tab from this track"><input type="radio" name="tabsrc" ${t.id === state.tabTrack ? 'checked' : ''}><span>TAB</span></label>
      <button class="ticon" style="--c:${K.color}" title="Instrument: ${K.label} (click to change)" aria-label="Instrument: ${K.label}">${K.icon}</button>
      <div class="mix-meta">
        <input class="mix-label" value="${esc(t.label)}" aria-label="Track label" spellcheck="false">
        <span class="mix-file" title="${esc(t.name)}">${esc(t.name)}</span>
      </div>
      <button class="ms ${t.mute ? 'on' : ''}" data-k="mute" title="Mute">M</button>
      <button class="ms solo ${t.solo ? 'on' : ''}" data-k="solo" title="Solo">S</button>
      <button class="ms lock ${t.protect ? 'on' : ''}" data-k="protect" title="Keep original pitch when transposing (e.g. your own recording)" aria-label="Protect from transpose">🔒</button>
      <input type="range" min="0" max="1" step="0.01" value="${t.vol}" aria-label="Volume of ${esc(t.label)}">
      ${helper.url ? '<button class="ms split" title="Split into stems with Demucs">✂</button>' : ''}
      <button class="x rm" title="Remove track" aria-label="Remove track">×</button>`;
    const lab = row.querySelector('.mix-label');
    lab.onchange = () => { t.label = lab.value.trim() || K.label; lab.value = t.label; };
    lab.onkeydown = (e) => { if (e.key === 'Enter' || e.key === 'Escape') lab.blur(); };
    row.querySelector('.ticon').onclick = (e) => openKindMenu(t, e.currentTarget);
    row.querySelector('.split')?.addEventListener('click', () => openSplit(t));
    row.querySelector('input[type=range]').oninput = (e) => mixer.update(t.id, { vol: +e.target.value });
    row.querySelectorAll('.ms[data-k]').forEach((b) => (b.onclick = () => {
      mixer.update(t.id, { [b.dataset.k]: !t[b.dataset.k] }); b.classList.toggle('on', t[b.dataset.k]);
    }));
    row.querySelector('.rm').onclick = () => {
      if (t.id === state.tabTrack && !confirm(`"${t.label}" is the track the tab was made from. Remove it anyway? (The tab stays.)`)) return;
      mixer.removeTrack(t.id);
      if (t.id === state.tabTrack) state.tabTrack = null;
      renderMixer(); updateTime();
    };
    row.querySelector('input[type=radio]').onchange = async () => {
      if (!confirm(`Make the tab from "${t.label}"? This re-runs detection and discards note edits.`)) { renderMixer(); return; }
      pause();
      state.title = baseName(t.name);
      await transcribeTrack(t.id, null, { tempo: true, tuning: true });
      renderMixer();
    };
    list.appendChild(row);
  }
  $('mixer-empty').hidden = mixer.tracks.length > 0;
}

function openKindMenu(t, anchor) {
  const m = $('kind-menu');
  m.innerHTML = Object.entries(KINDS).map(([k, K]) =>
    `<button data-k="${k}" class="${k === t.kind ? 'on' : ''}"><span class="ticon" style="--c:${K.color}">${K.icon}</span>${K.label}</button>`).join('');
  const r = anchor.getBoundingClientRect();
  m.style.left = Math.min(r.left, window.innerWidth - 180) + 'px';
  m.style.bottom = (window.innerHeight - r.top + 6) + 'px';
  m.hidden = false;
  m.querySelectorAll('button').forEach((b) => (b.onclick = () => {
    const old = KINDS[t.kind]?.label;
    t.kind = b.dataset.k;
    if (!t.label || t.label === old) t.label = KINDS[t.kind].label; // keep custom labels
    m.hidden = true;
    renderMixer();
  }));
  setTimeout(() => document.addEventListener('pointerdown', function close(e) {
    if (!m.contains(e.target)) { m.hidden = true; document.removeEventListener('pointerdown', close); }
  }), 0);
}

/* ---------- print preview ---------- */
function openPrint() {
  if (!state.song) return;
  pause();
  document.body.classList.add('print-open');
  $('print-dialog').hidden = false;
  updatePrint();
}
function closePrint() {
  document.body.classList.remove('print-open');
  $('print-dialog').hidden = true;
  $('print-root').innerHTML = '';
}
function updatePrint() {
  if ($('print-dialog').hidden) return;
  const lpp = +$('print-lpp').value;
  $('print-vspace').disabled = !!lpp;
  $('print-vspace-out').textContent = $('print-vspace').value + '%';
  $('print-size-out').textContent = $('print-size').value + '%';
  $('print-space-out').textContent = $('print-space').value + '%';
  const info = buildPrint($('print-root'), state.song, {
    orient: document.querySelector('input[name=orient]:checked').value,
    paper: $('print-paper').value,
    size: +$('print-size').value / 100,
    hspace: +$('print-space').value / 100,
    vspace: +$('print-vspace').value / 100,
    linesPerPage: lpp,
    spacing: $('spacing').value,
    marks: state.barMarks,
    lyrics: placedLyrics(),
    syllables: state.lyrics.syl || [],
    title: state.title,
    subtitle: state.subBase,
  });
  $('print-pages').textContent = `${info.pages} page${info.pages > 1 ? 's' : ''}`;
  if (!lpp) state.autoLpp = info.linesOnFirstPage;
  const used = Math.round(info.scale * 100);
  if (used < +$('print-size').value) $('print-size-out').textContent = `${used}% (to fit)`; // shrunk to fit the lines
  if (lpp) $('print-vspace-out').textContent = Math.max(0, Math.round(info.vspace * 100)) + '%'; // chosen to fill the page
  requestAnimationFrame(() => fitPreview($('print-root'), $('print-root').clientWidth));
}
$('print-btn').onclick = openPrint;
// Printing from the browser menu without the preview: build the pages anyway.
let autoPrint = false;
window.addEventListener('beforeprint', () => { if (state.song && $('print-dialog').hidden) { autoPrint = true; openPrint(); } });
window.addEventListener('afterprint', () => { if (autoPrint) { autoPrint = false; closePrint(); } });
$('print-close').onclick = closePrint;
$('print-go').onclick = () => window.print();
document.querySelectorAll('input[name=orient]').forEach((r) => (r.onchange = updatePrint));
$('print-paper').onchange = updatePrint;
for (const id of ['print-size', 'print-vspace', 'print-space']) {
  $(id).addEventListener('input', () => { $(id + '-out').textContent = $(id).value + '%'; });
  $(id).addEventListener('change', updatePrint);
}
// − / +: from Auto, start at the number of lines Auto fits now; − below 1 goes back to Auto.
const stepLpp = (d) => {
  const cur = +$('print-lpp').value || state.autoLpp || 6;
  const v = +$('print-lpp').value ? cur + d : cur + (d > 0 ? 1 : -1);
  $('print-lpp').value = String(Math.max(0, Math.min(20, v))); // 0 = Auto
  updatePrint();
};
$('print-lpp-down').onclick = () => stepLpp(-1);
$('print-lpp-up').onclick = () => stepLpp(1);
$('print-lpp').onchange = updatePrint;
window.addEventListener('resize', () => { if (!$('print-dialog').hidden) fitPreview($('print-root'), $('print-root').clientWidth); });

/* ---------- lyrics ---------- */
const lyricLines = () => state.lyrics.text.split('\n').map((l) => l.trim()).filter(Boolean);
function placedLyrics() {
  const lines = lyricLines();
  return Object.entries(state.lyrics.at)
    .filter(([i]) => +i < lines.length)
    .map(([i, t]) => ({ idx: +i, text: lines[+i], t }));
}
// Lyric step (seconds): 1 beat, an 8th, a 16th, or 'fine' = 20 ms with no snapping.
const lyStep = () => {
  const v = $('ly-step').value, beat = 60 / state.song.bpm;
  return v === 'fine' ? 0.02 : beat / +v;
};
const snapBeat = (t) => {
  if ($('ly-step').value === 'fine') return Math.round(t * 1000) / 1000;
  const P = lyStep();
  return state.song.offset + Math.round((t - state.song.offset) / P) * P;
};
function placeNextLyric(t) {
  const lines = lyricLines();
  const i = lines.findIndex((_, k) => state.lyrics.at[k] === undefined);
  if (i < 0) { toast(lines.length ? 'All lyric lines are placed.' : 'Paste the lyrics first.'); return; }
  pushUndo();
  state.lyrics.at[i] = Math.max(0, snapBeat(t));
  render(); renderLyricsPanel();
}
function renderLyricsPanel() {
  const lines = lyricLines();
  const list = $('ly-list');
  list.innerHTML = '';
  const barOf = (t) => Math.floor((t - state.song.offset) / (state.song.slotDur * state.song.spb)) + 1;
  lines.forEach((text, i) => {
    const t = state.lyrics.at[i];
    const li = document.createElement('li');
    li.className = t === undefined ? 'unplaced' : '';
    li.innerHTML = `<button class="ly-at" title="${t === undefined ? 'Not placed yet' : 'Go there'}">${t === undefined ? '—' : 'Bar ' + barOf(t)}</button>
      <input class="ly-text" spellcheck="false" aria-label="Lyric line ${i + 1}">
      ${t === undefined ? '' : '<button class="ms" data-d="-1" title="Earlier by one step">◀</button><button class="ms" data-d="1" title="Later by one step">▶</button><button class="ms ly-split" title="Split into words on the tab (one per beat), to fix one by one">✂</button><button class="x" title="Remove placement (keeps the line)">×</button>'}
      <button class="ms ly-del" title="Delete this line">🗑</button>`;
    const inp = li.querySelector('.ly-text');
    inp.value = text;
    inp.onchange = () => editLine(i, inp.value);
    inp.onkeydown = (e) => { if (e.key === 'Enter') inp.blur(); };
    li.querySelector('.ly-del').onclick = () => deleteLine(i);
    li.querySelector('.ly-split')?.addEventListener('click', () => splitLine(i));
    li.querySelector('.ly-at').onclick = () => { if (t !== undefined) seek(t); };
    li.querySelectorAll('[data-d]').forEach((b) => (b.onclick = () => {
      pushUndo();
      state.lyrics.at[i] = Math.max(0, Math.round((state.lyrics.at[i] + +b.dataset.d * lyStep()) * 1000) / 1000);
      render(); renderLyricsPanel();
    }));
    li.querySelector('.x')?.addEventListener('click', () => { pushUndo(); delete state.lyrics.at[i]; render(); renderLyricsPanel(); });
    list.appendChild(li);
  });
  const placed = lines.filter((_, i) => state.lyrics.at[i] !== undefined).length;
  const words = (state.lyrics.syl || []).length;
  $('ly-count').textContent = (lines.length ? `${placed} of ${lines.length} lines placed` : '') + (words ? ` · ${words} words on the tab` : '');
}

/* line editing in the list */
function setLines(lines, remap) {
  state.lyrics.text = lines.join('\n');
  $('lyrics-text').value = state.lyrics.text;
  if (remap) {
    const at = {};
    for (const [k, v] of Object.entries(state.lyrics.at)) { const j = remap(+k); if (j != null) at[j] = v; }
    state.lyrics.at = at;
  }
  render(); renderLyricsPanel();
}
function editLine(i, text) {
  text = text.trim();
  if (!text) return deleteLine(i);
  pushUndo();
  const lines = lyricLines(); lines[i] = text; setLines(lines);
}
function deleteLine(i) {
  pushUndo();
  const lines = lyricLines(); lines.splice(i, 1);
  setLines(lines, (k) => (k < i ? k : k > i ? k - 1 : null));
}
// Spread a placed line onto the tab, one word per beat ("beau-ti-ful" -> one syllable per beat).
function splitLine(i) {
  const t0 = state.lyrics.at[i];
  if (t0 === undefined) return;
  const parts = lyricLines()[i].split(/\s+/).flatMap((w) => w.split(/(?<=-)/)).filter(Boolean);
  const beat = 60 / state.song.bpm;
  pushUndo();
  parts.forEach((text, k) => setWord(t0 + k * beat, text, false));
  render(); renderLyricsPanel();
  toast('Split into words, one per beat. Turn on “Type on the tab” and click a word to fix it.');
}

/* ---------- words typed on the tab ---------- */
const findWord = (t) => (state.lyrics.syl || []).findIndex((w) => Math.abs(w.t - t) < 1e-3);
function setWord(t, text, undoable = true) {
  if (!state.lyrics.syl) state.lyrics.syl = [];
  const i = findWord(t), cur = i >= 0 ? state.lyrics.syl[i].text : '';
  text = text.trim();
  if (text === cur) return;
  if (undoable) pushUndo();
  if (i >= 0) state.lyrics.syl.splice(i, 1);
  if (text) state.lyrics.syl.push({ t: Math.round(t * 1000) / 1000, text });
  state.lyrics.syl.sort((a, b) => a.t - b.t);
}
let wordAt = null; // time of the word being typed
function setLyType(on) {
  state.lyType = on;
  $('ly-type').classList.toggle('on', on);
  if (on && state.editMode) setEditMode(false);
  if (!on) closeWordInput(true);
  $('tab-host').classList.toggle('typing', on);
  render();
}
function openWordInput(t) {
  const song = state.song, L = state.layout;
  const p = cursorPos(L, song, t + 1e-6);
  if (!p) return;
  wordAt = t;
  const inp = $('ly-input'), host = $('tab-host');
  const i = findWord(t);
  inp.value = i >= 0 ? state.lyrics.syl[i].text : '';
  const svgR = L.svg.getBoundingClientRect(), hostR = host.getBoundingClientRect();
  inp.hidden = false;
  inp.style.left = (svgR.left - hostR.left + p.x - inp.offsetWidth / 2) + 'px';
  inp.style.top = (svgR.top - hostR.top + L.lyricY(p.B.row) - 15) + 'px';
  inp.focus(); inp.select();
  $('ly-where').textContent = `Bar ${p.bar + 1}, beat ${Math.floor(((t - song.offset) / (60 / song.bpm)) % song.beatsPerBar + 1e-6) + 1}`;
}
function closeWordInput(save) {
  const inp = $('ly-input');
  if (inp.hidden) return;
  if (save && wordAt != null) setWord(wordAt, inp.value);
  inp.hidden = true; wordAt = null; $('ly-where').textContent = '';
  render(); renderLyricsPanel();
}
function moveWordInput(t) {
  setWord(wordAt, $('ly-input').value);
  render(); renderLyricsPanel();
  openWordInput(Math.max(state.song.offset, t));
}
// one step for typed words: the Step setting, but never finer than the tab's grid
const wordStep = () => Math.max(state.song.slotDur, $('ly-step').value === 'fine' ? 0 : lyStep());
$('ly-type').onclick = () => setLyType(!state.lyType);
$('ly-input').addEventListener('keydown', (e) => {
  const t = wordAt, song = state.song;
  if (t == null) return;
  const st = wordStep();
  const snap = (x) => song.offset + Math.round((x - song.offset) / st) * st;
  if (e.key === ' ') { // Space: next step (Shift+Space: back)
    e.preventDefault();
    if (e.shiftKey) moveWordInput(snap(t - wordStep())); else moveWordInput(snap(t + wordStep()));
  } else if (e.key === 'Tab') { // Tab: next bass note (Shift+Tab: previous)
    e.preventDefault();
    const notes = state.playList;
    const n = e.shiftKey ? [...notes].reverse().find((x) => x.qStart < t - 1e-3) : notes.find((x) => x.qStart > t + 1e-3);
    moveWordInput(n ? n.qStart : snap(t + (e.shiftKey ? -1 : 1) * wordStep()));
  } else if (e.key === 'Backspace' && !e.target.value) { // empty: delete and go back
    e.preventDefault();
    setWord(t, '');
    render(); renderLyricsPanel();
    openWordInput(Math.max(song.offset, snap(t - wordStep())));
  } else if (e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) { // nudge this word
    e.preventDefault();
    const text = e.target.value, nt = snap(t + (e.key === 'ArrowRight' ? 1 : -1) * wordStep());
    if (Math.abs(nt - t) < 1e-4 || nt < song.offset) return;
    pushUndo();
    setWord(t, '', false); setWord(nt, text, false);
    render(); renderLyricsPanel();
    openWordInput(nt);
  } else if (e.key === 'Enter') { e.preventDefault(); closeWordInput(true); }
  else if (e.key === 'Escape') { e.preventDefault(); $('ly-input').hidden = true; wordAt = null; $('ly-where').textContent = ''; }
});
$('ly-input').addEventListener('blur', () => setTimeout(() => {
  if (document.activeElement !== $('ly-input')) closeWordInput(true);
}, 150));
$('lyrics-btn').onclick = () => {
  const p = $('lyrics-panel');
  p.hidden = !p.hidden;
  $('lyrics-btn').classList.toggle('on', !p.hidden);
  if (!p.hidden && state.song) { $('lyrics-text').value = state.lyrics.text; renderLyricsPanel(); }
};
$('lyrics-close').onclick = () => { $('lyrics-panel').hidden = true; $('lyrics-btn').classList.remove('on'); };
$('lyrics-text').addEventListener('input', debounce(() => {
  state.lyrics.text = $('lyrics-text').value;
  if (state.song) { render(); renderLyricsPanel(); }
}, 300));
$('ly-tap').onclick = () => { if (state.song) placeNextLyric(audio.currentTime - 0.08); }; // small allowance for reaction time
$('ly-click').onclick = () => { state.lyClick = !state.lyClick; $('ly-click').classList.toggle('on', state.lyClick); };
$('ly-clear').onclick = () => {
  if (Object.keys(state.lyrics.at).length && confirm('Remove all lyric placements? (The text stays.)')) { state.lyrics.at = {}; render(); renderLyricsPanel(); }
};

/* ---------- bar menu: line breaks, spacing, section names ---------- */
function openBarMenu(bi, anchor) {
  const m = $('bar-menu');
  const mk = state.barMarks[bi] || {};
  $('bar-menu-title').textContent = `Bar ${bi + 1}`;
  $('bar-br').classList.toggle('on', !!mk.br);
  $('bar-gap').classList.toggle('on', !!mk.gap);
  $('bar-br').hidden = $('bar-gap').hidden = bi === 0;
  $('bar-label').value = mk.label || '';
  const set = (patch) => {
    const next = { ...(state.barMarks[bi] || {}), ...patch };
    if (!next.br) delete next.br;
    if (!next.gap) delete next.gap;
    if (!next.label) delete next.label;
    if (Object.keys(next).length) state.barMarks[bi] = next; else delete state.barMarks[bi];
    $('bar-br').classList.toggle('on', !!next.br);
    $('bar-gap').classList.toggle('on', !!next.gap);
    render();
  };
  $('bar-ins-before').onclick = () => { m.hidden = true; insertBar(bi); };
  $('bar-ins-after').onclick = () => { m.hidden = true; insertBar(bi + 1); };
  $('bar-dup').onclick = () => { m.hidden = true; duplicateBar(bi); };
  $('bar-del').onclick = () => { m.hidden = true; deleteBar(bi); };
  $('bar-br').onclick = () => set({ br: !(state.barMarks[bi] || {}).br });
  $('bar-gap').onclick = () => set({ gap: !(state.barMarks[bi] || {}).gap });
  $('bar-label').oninput = debounce(() => set({ label: $('bar-label').value.trim() }), 250);
  $('bar-label').onkeydown = (e) => { if (e.key === 'Enter' || e.key === 'Escape') { set({ label: $('bar-label').value.trim() }); m.hidden = true; } };
  const r = anchor.getBoundingClientRect();
  m.hidden = false;
  m.style.left = Math.max(8, Math.min(r.left, window.innerWidth - m.offsetWidth - 8)) + 'px';
  m.style.top = Math.min(r.bottom + 6, window.innerHeight - m.offsetHeight - 90) + 'px';
  // one "click outside closes it" listener at a time (a leftover one would close the next menu at once)
  if (barMenuClose) document.removeEventListener('pointerdown', barMenuClose);
  barMenuClose = (e) => {
    if (!m.contains(e.target)) { m.hidden = true; document.removeEventListener('pointerdown', barMenuClose); barMenuClose = null; }
  };
  setTimeout(() => barMenuClose && document.addEventListener('pointerdown', barMenuClose), 0);
}
let barMenuClose = null;
window.addEventListener('scroll', () => { $('bar-menu').hidden = true; }, { passive: true });

let toastTimer;
function toast(msg) {
  const el = $('toast');
  el.textContent = msg; el.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => (el.hidden = true), 3500);
}

function analyze(samples) {
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL('./analysis-worker.js', import.meta.url));
    w.onmessage = (e) => {
      if (e.data.type === 'progress') setProgress('Detecting pitch & onsets…', 0.08 + 0.9 * e.data.p);
      else { w.terminate(); resolve(e.data); }
    };
    w.onerror = (e) => { w.terminate(); reject(new Error(e.message)); };
    w.postMessage({ samples, sr: ANALYSIS_SR, hop: HOP }, [samples.buffer]);
  });
}

/* ---------- pipeline ---------- */
function retranscribe(detectTempo, pickTuning) {
  if (!state.feat) return;
  const manual = (state.seg?.notes || []).filter((n) => n.manual && !n.deleted);
  state.seg = segmentNotes(state.feat, segOpts());
  if (manual.length) { // notes added by hand survive re-detection
    let id = state.seg.notes.reduce((m, n) => Math.max(m, n.id), -1);
    for (const n of manual) state.seg.notes.push({ ...n, id: ++id });
  }
  if (pickTuning && state.seg.notes.length) {
    // choose a tuning that can reach the lowest (robust) note
    const lows = state.seg.notes.map((n) => n.midi).sort((a, b) => a - b);
    const low = lows[Math.min(lows.length - 1, Math.floor(lows.length * 0.02))];
    if ($('tuning').dataset.auto !== 'no') {
      $('tuning').value = low >= 28 ? 'std4' : low >= 27 ? 'eb4' : low >= 26 ? 'drop4' : 'std5';
    }
  }
  if (detectTempo) autoTempo();
  rearrange();
}
// "...-119bpm-..." (Moises) or "120 BPM" in a track's file name
function bpmFromNames() {
  for (const t of mixer.tracks) {
    const m = t.name.match(/(?:^|[^0-9.])(\d{2,3}(?:\.\d+)?)\s*bpm(?![a-z])/i);
    if (m && +m[1] >= 40 && +m[1] <= 250) return +m[1];
  }
  return 0;
}
function autoTempo() {
  if (!state.feat) return; // a tab written by hand has no audio to measure
  const hint = bpmFromNames();
  const { bpm, offset } = estimateTempo(state.feat, state.seg.notes, +$('beats').value, hint);
  if (hint) toast(`Tempo ${hint} BPM taken from the file name.`);
  $('bpm').value = bpm; $('offset').value = offset;
}
function rearrange() {
  if (!state.seg) return;
  const o = arrOpts();
  state.song = arrange(state.seg.notes, o);
  const lastBarEnd = state.song.bars[state.song.bars.length - 1].end;
  mixer.setMinDuration(Math.max(0, lastBarEnd + 0.5)); // play to the end of the tab even past the audio
  // playback order + slide chains (legato note that starts where the previous one ends)
  state.playList = state.song.notes.filter((n) => !n.hidden).sort((a, b) => a.qStart - b.qStart);
  state.playList.forEach((n, i) => {
    const prev = state.playList[i - 1];
    n.chainNext = null;
    n.chainPrev = n.legato && prev && Math.abs(n.qStart - prev.qEnd) < state.song.slotDur / 2 ? prev : null;
    if (n.chainPrev) prev.chainNext = n;
  });
  $('offset').value = Math.round(state.song.offset * 1000) / 1000;
  const cents = Math.round(state.seg.tuningShift * 100);
  $('tuning-info').textContent = `Detected ${state.song.notes.length} notes. Recording is tuned ${
    Math.abs(cents) < 4 ? 'to A440' : (cents > 0 ? '+' : '') + cents + ' cents from A440'}.`;
  const t = o.tuning.strings.map((m) => noteName(m, false)).join(' ');
  $('song-title').textContent = state.title || 'Untitled';
  const tr = o.transpose ? ` · transposed ${o.transpose > 0 ? '+' : '−'}${Math.abs(o.transpose)}` : '';
  state.subBase = `Electric Bass · ${t} · ${o.bpm} BPM · ${state.song.bars.length} bars${tr}`;
  updateSub();
  $('save').hidden = false;
  render();
}

function render() {
  if (!state.song) return;
  const host = $('tab-host');
  state.layout = renderTab($('tab-svg-host'), state.song, { width: host.clientWidth, spacing: $('spacing').value, zoom: +$('zoom').value / 100, marks: state.barMarks, lyrics: placedLyrics(), syllables: state.lyrics.syl || [], lyricBand: !!state.lyType,
    minSlot: state.editMode || state.lyType ? 26 : 0 });
  applyLoopHighlight();
  if (state.selected != null) selectNote(state.selected, false);
  updateCursor(true);
}

/* ---------- audio graph ---------- */
const ctx = mixer.ctx;
const synthGain = ctx.createGain(), metroGain = ctx.createGain();
synthGain.connect(ctx.destination); metroGain.connect(ctx.destination);
function applyVolumes() {
  synthGain.gain.value = +$('vol-synth').value * 1.5;
  metroGain.gain.value = +$('vol-metro').value;
}
$('vol-synth').addEventListener('input', applyVolumes);
for (const [k, P] of Object.entries(SYNTH_PRESETS)) {
  const o = document.createElement('option'); o.value = k; o.textContent = P.label; $('synth-preset').appendChild(o);
}
// Audition a preset: a short bass phrase, even if the synth fader is down.
$('synth-preset').addEventListener('change', async () => {
  if (ctx.state !== 'running') await ctx.resume();
  const g = ctx.createGain(); g.gain.value = Math.max(0.5, +$('vol-synth').value) * 1.5; g.connect(ctx.destination);
  const t = ctx.currentTime + 0.05, pr = $('synth-preset').value;
  [[28, 0, 0.22], [28, 0.25, 0.22], [40, 0.5, 0.22], [31, 0.75, 0.22], [33, 1.0, 0.45]]
    .forEach(([m, at, d]) => pluck(ctx, g, t + at, m, d, 0.8, [], 0.06, pr));
});
$('vol-metro').addEventListener('input', applyVolumes);
applyVolumes();

/* ---------- transport ---------- */
const loopRange = () => {
  if (!state.loop || !state.song) return null;
  return [state.loop.a, state.loop.b];
};
// snap a time to the nearest grid slot (16th / 8th)
const snap = (t) => {
  const { offset, slotDur } = state.song;
  return offset + Math.round((t - offset) / slotDur) * slotDur;
};
const barAt = (t) => {
  const bars = state.song.bars;
  return bars.find((b) => t >= b.start - 1e-6 && t < b.end) || (t < bars[0].start ? bars[0] : bars[bars.length - 1]);
};

async function play() {
  if (!state.song || state.playing || state.countingIn) return;
  if (ctx.state !== 'running') await ctx.resume();
  audio.playbackRate = state.speed;
  const lr = state.loopOn && loopRange();
  if (lr && (audio.currentTime < lr[0] - 0.01 || audio.currentTime >= lr[1])) audio.currentTime = Math.max(0, lr[0]);
  if (audio.currentTime < 0.01 && state.song.offset > 0 && !lr) {
    // start at first bar if there's leading silence
    audio.currentTime = Math.max(0, state.song.bars[0].start - 0.05);
  }
  if (state.countIn) {
    state.countingIn = true; setPlayIcon(true);
    const beat = 60 / state.song.bpm / state.speed;
    const now = ctx.currentTime + 0.05;
    for (let i = 0; i < state.song.beatsPerBar; i++) click(ctx, metroGain, now + i * beat, i === 0);
    await new Promise((r) => setTimeout(r, (0.05 + beat * state.song.beatsPerBar) * 1000 - 30));
    state.countingIn = false;
    if (!state.wantPlay) { setPlayIcon(false); return; }
  }
  try { await audio.play(); } catch (e) { console.warn(e); }
}
function pause() { state.wantPlay = false; audio.pause(); }
function stop() { pause(); audio.currentTime = 0; }
function toggle() {
  if (state.playing || state.countingIn) pause(); else { state.wantPlay = true; play(); }
}
function setPlayIcon(on) { $('play').textContent = on ? '❚❚' : '▶'; $('play').setAttribute('aria-label', on ? 'Pause' : 'Play'); }
audio.addEventListener('play', () => { state.playing = true; setPlayIcon(true); resetSched(); });
audio.addEventListener('pause', () => { state.playing = false; if (!state.countingIn) setPlayIcon(false); clearActive(); });
audio.addEventListener('ended', () => { state.playing = false; setPlayIcon(false); });

function setSpeed(s) {
  const pb = CONFIG.playback;
  state.speed = Math.round(Math.max(pb.min_speed_percent / 100, Math.min(pb.max_speed_percent / 100, s)) * 100) / 100;
  audio.playbackRate = state.speed;
  $('speed').textContent = Math.round(state.speed * 100) + '%';
  resetSched();
}

function setTranspose(semis) {
  semis = Math.max(-12, Math.min(12, Math.round(semis)));
  state.transpose = semis;
  mixer.transpose = semis;
  $('transpose').textContent = semis > 0 ? `+${semis}` : semis < 0 ? `−${-semis}` : '0';
  $('transpose').classList.toggle('on', semis !== 0);
  resetSched();
  if (state.seg) rearrange();
}

function seek(t) {
  audio.currentTime = Math.max(0, Math.min(t, audio.duration || t));
  resetSched(); updateCursor(true); updateTime();
}

/* ---------- scheduling & cursor ---------- */
let schedT = 0, lastT = 0, wrapDone = null, passStart = 0;
function resetSched() { schedT = audio.currentTime; lastT = audio.currentTime; wrapDone = null; passStart = schedT; }

// Schedule synth notes and metronome clicks with times in [from, to).
// `at(t)` converts a song time to an AudioContext time.
// Slides/legato: a chain of notes is played as ONE voice that glides in pitch,
// so only the first note of the chain is plucked.
function scheduleRange(from, to, at, lr, pass) {
  if (to <= from) return;
  const song = state.song;
  if (+$('vol-synth').value > 0) {
    for (const n of state.playList) {
      if (n.qStart < from) continue;
      if (n.qStart >= to) break;
      if (lr && n.qStart >= lr[1]) continue;
      const p = n.chainPrev;
      if (p && p.qStart >= pass && (!lr || p.qStart >= lr[0])) continue; // already sounding as part of a slide
      const glides = [];
      let last = n;
      while (last.chainNext && (!lr || last.chainNext.qStart < lr[1])) {
        last = last.chainNext;
        glides.push({ at: (last.qStart - n.qStart) / state.speed, midi: last.pm });
      }
      const end = lr ? Math.min(last.qEnd, lr[1]) : last.qEnd;
      pluck(ctx, synthGain, at(n.qStart), n.pm, ((end - n.qStart) / state.speed) * 0.95, n.vel,
        glides, CONFIG.playback.slide_time_ms / 1000 / state.speed, $('synth-preset').value);
    }
  }
  if (state.metro) {
    const P = 60 / song.bpm, bpb = song.beatsPerBar;
    for (let k = Math.ceil((from - song.offset) / P - 1e-9); song.offset + k * P < to; k++) {
      const bt = song.offset + k * P;
      if (bt < 0 || (lr && bt >= lr[1] - 1e-3)) continue;
      click(ctx, metroGain, at(bt), ((k % bpb) + bpb) % bpb === 0);
    }
  }
}

function tick() {
  requestAnimationFrame(tick);
  if (!state.song) return;
  let t = audio.currentTime;
  if (state.playing) {
    const lr = state.loopOn && loopRange();
    if (t < lastT - 0.02) { schedT = wrapDone ?? t; wrapDone = null; passStart = lr ? lr[0] : t; }   // loop wrapped
    else if (t - lastT > 0.5) resetSched();
    lastT = t;
    const now = ctx.currentTime;
    const at = (et) => now + Math.max(0, (et - t) / state.speed);
    const horizon = t + 0.15 * state.speed;
    if (lr && t < lr[1] && horizon >= lr[1]) {
      // schedule up to the loop end, then the start of the next pass
      scheduleRange(schedT, lr[1], at, lr, passStart);
      schedT = lr[1];
      const from = wrapDone ?? lr[0], to = lr[0] + (horizon - lr[1]);
      scheduleRange(from, to, (et) => now + Math.max(0, (lr[1] - t + et - lr[0]) / state.speed), lr, lr[0]);
      wrapDone = Math.max(from, to);
    } else if (horizon > schedT) {
      scheduleRange(schedT, horizon, at, lr, passStart);
      schedT = horizon;
    }
  }
  updateCursor(false);
  updateTime();
}

let lastBar = -1, lastRow = -1, activeIds = new Set();
function clearActive() {
  for (const id of activeIds) state.layout?.noteEls.get(id)?.g.classList.remove('active');
  activeIds.clear();
}
let lastLyric = null;
function updateCursor(force) {
  const L = state.layout, song = state.song;
  if (!L) return;
  const t = audio.currentTime;
  if (L.lyricEls) {
    for (const l of L.lyricEls) {
      const on = (state.playing || force) && t >= l.t0 - 0.05 && t < l.t1 - 0.05;
      if (on !== !!l.on || force) { l.on = on; for (const e of l.els) e.classList.toggle('active', on); }
    }
  }
  const p = cursorPos(L, song, t);
  if (!p) { L.cursor.style.display = 'none'; }
  else {
    L.cursor.style.display = '';
    L.cursor.setAttribute('x', p.x - 1);
    L.cursor.setAttribute('y', p.y - 12);
    if (p.bar !== lastBar || force) {
      L.bars.forEach((b) => b.bgEl.classList.toggle('cur', b.index === p.bar));
      lastBar = p.bar;
    }
    if (state.playing && p.B.row !== lastRow) {
      lastRow = p.B.row;
      const r = L.rows[p.B.row];
      const svgTop = L.svg.getBoundingClientRect().top + window.scrollY;
      const top = svgTop + r.y, bottom = top + r.h;
      const viewTop = window.scrollY + 70, viewBot = window.scrollY + window.innerHeight - 110;
      if (top < viewTop || bottom > viewBot) window.scrollTo({ top: top - 140, behavior: 'smooth' });
    }
  }
  if (state.playing) {
    const now = new Set();
    for (const n of song.notes) if (!n.hidden && t >= n.qStart && t < n.qEnd) now.add(n.id);
    for (const id of activeIds) if (!now.has(id)) L.noteEls.get(id)?.g.classList.remove('active');
    for (const id of now) L.noteEls.get(id)?.g.classList.add('active');
    activeIds = now;
  }
}
const mmss = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
function updateTime() {
  $('time').textContent = `${mmss(audio.currentTime || 0)} / ${mmss(audio.duration || 0)}`;
}

/* ---------- loop selection & clicks ---------- */
function applyLoopHighlight() {
  $('loop').classList.toggle('on', state.loopOn);
  const lr = state.loop ? loopRange() : null;
  const fmtT = (t) => `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, '0')}`;
  $('loop-range').textContent = lr ? `${fmtT(Math.max(0, lr[0]))} – ${fmtT(lr[1])}` : '';
  const L = state.layout;
  if (!L) return;
  L.loopLayer.innerHTML = '';
  if (!lr) return;
  for (const r of rangeRects(L, state.song, lr[0], lr[1])) {
    const e = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    for (const k in r) e.setAttribute(k, r[k]);
    e.setAttribute('class', 'loop-rect');
    L.loopLayer.appendChild(e);
  }
  const edge = (t, cls) => {
    const p = cursorPos(L, state.song, t - 1e-6) || cursorPos(L, state.song, t);
    if (!p) return;
    const e = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    Object.entries({ x: p.x - 1, y: p.y - 22, width: 2, height: L.staffH + 22 + 36, class: 'loop-edge ' + cls })
      .forEach(([k, v]) => e.setAttribute(k, v));
    L.loopLayer.appendChild(e);
  };
  edge(lr[0] + 1e-6, 'in'); edge(lr[1], 'out');
}
function setLoop(a, b) {
  if (!state.song) return;
  const min = state.song.slotDur;
  if (b - a < min) b = a + min;
  state.loop = { a, b };
  state.loopOn = true;
  mixer.setLoop(a, b);
  applyLoopHighlight();
  resetSched();
}
function setLoopOn(on) {
  if (on && !state.loop && state.song) {
    const bar = barAt(audio.currentTime);
    setLoop(bar.start, bar.end);
    return;
  }
  state.loopOn = on && !!state.loop;
  if (!on) state.loop = null;
  mixer.setLoop(state.loopOn ? state.loop.a : null, state.loopOn ? state.loop.b : null);
  applyLoopHighlight();
}
function setIn() {
  if (!state.song) return;
  const a = snap(audio.currentTime);
  const b = state.loop && state.loop.b > a ? state.loop.b : barAt(a).end;
  setLoop(a, b);
}
function setOut() {
  if (!state.song) return;
  const b = snap(audio.currentTime);
  const a = state.loop && state.loop.a < b ? state.loop.a : barAt(b - 1e-3).start;
  setLoop(a, b);
}

let drag = null;
const svgPoint = (e) => {
  const r = state.layout.svg.getBoundingClientRect();
  return [e.clientX - r.left, e.clientY - r.top];
};
// Drag-to-loop: on by default with a mouse, off on touch screens (so dragging scrolls).
const LS_DRAG = 'bassTabs.dragToLoop';
function initDragToLoop() {
  let v = CONFIG.playback.drag_to_loop;
  try { const ls = localStorage.getItem(LS_DRAG); if (ls !== null) v = ls === '1'; } catch {}
  if (v === 'auto' || v === '' || v === undefined) v = !matchMedia('(pointer: coarse)').matches;
  setDragToLoop(!!v, false);
}
function setDragToLoop(on, remember = true) {
  state.dragToLoop = on;
  $('drag-loop').checked = on;
  $('tab-host').classList.toggle('drag-loop', on);
  $('hint-drag').textContent = on ? 'drag to set a loop (or use In / Out)' : 'use In / Out to set a loop';
  if (remember) try { localStorage.setItem(LS_DRAG, on ? '1' : '0'); } catch {}
}
$('drag-loop').onchange = (e) => setDragToLoop(e.target.checked);
window.addEventListener('pointercancel', () => { drag = null; }); // browser took over (scrolling)

$('tab-host').addEventListener('pointerdown', (e) => {
  if (!state.layout || e.button !== 0) return;
  const barHit = e.target.closest('.bar-hit');
  if (barHit) { e.preventDefault(); openBarMenu(+barHit.dataset.bar, barHit); return; }
  const [x, y] = svgPoint(e);
  const hit = timeAt(state.layout, state.song, x, y);
  const noteEl = e.target.closest('.note');
  drag = { x0: e.clientX, y0: e.clientY, x, y, t0: hit?.t, hit, noteId: noteEl ? +noteEl.dataset.id : null, moved: false };
});
window.addEventListener('pointermove', (e) => {
  if (!drag || drag.t0 == null || !state.dragToLoop || state.editMode) return;
  if (!drag.moved && Math.hypot(e.clientX - drag.x0, e.clientY - drag.y0) < 6) return;
  drag.moved = true;
  const [x, y] = svgPoint(e);
  const hit = timeAt(state.layout, state.song, x, y);
  if (hit) setLoop(snap(Math.min(drag.t0, hit.t)), snap(Math.max(drag.t0, hit.t)));
});
window.addEventListener('pointerup', () => {
  if (!drag) return;
  const d = drag; drag = null;
  if (d.moved) {
    if (state.loop) seek(state.loop.a);
    return;
  }
  if (state.lyClick && d.hit && !$('lyrics-panel').hidden) { placeNextLyric(d.hit.t); return; }
  if (state.lyType) {
    const g = gridAt(state.layout, state.song, d.x, d.y);
    if (g) { if (!$('ly-input').hidden) closeWordInput(true); openWordInput(g.t); }
    return;
  }
  if (state.editMode) {
    if (d.noteId != null) { selectNote(d.noteId, true); return; }
    const g = gridAt(state.layout, state.song, d.x, d.y);
    if (g) addNoteAt(g);
    return;
  }
  if (d.noteId != null) {
    const n = state.song.notes.find((n) => n.id === d.noteId);
    selectNote(d.noteId, true);
    if (n) seek(n.qStart);
  } else {
    selectNote(null);
    if (d.hit) seek(d.hit.t);
  }
});

/* ---------- note editing ---------- */
function selectNote(id, show = true) {
  const L = state.layout;
  if (L) for (const [, v] of L.noteEls) v.g.classList.remove('selected');
  state.selected = id;
  const n = id != null && state.song?.notes.find((x) => x.id === id && !x.hidden);
  if (!n) { $('inspector').hidden = true; state.selected = null; return; }
  L?.noteEls.get(id)?.g.classList.add('selected');
  if (show) $('inspector').hidden = false;
  const tuning = state.song.tuning;
  const strName = (s) => noteName(tuning.strings[s], false);
  $('insp-title').textContent = `${noteName(n.pm)} — ${strName(n.string)} string, fret ${n.fret}` +
    (n.outOfRange ? ' (out of range)' : '');
  if (document.activeElement !== $('insp-fret')) $('insp-fret').value = n.fret;
  const units = Math.round(((n.qEnd - n.qStart) / state.song.slotDur) * (4 / state.song.grid));
  document.querySelectorAll('.len-btn').forEach((b) => b.classList.toggle('on', +b.dataset.len === units));
  $('insp-fret').max = arrOpts().maxFret;
  const chips = $('insp-pos'); chips.innerHTML = '';
  for (const c of positionsFor(n.pm, tuning, arrOpts().maxFret)) {
    const b = document.createElement('button');
    b.className = 'btn sm' + (c.s === n.string && c.f === n.fret ? ' on' : '');
    b.textContent = `${strName(c.s)} ${c.f}`;
    b.onclick = () => { pushUndo(); n.pinned = c; rearrange(); };
    chips.appendChild(b);
  }
}
/* ---------- undo / redo ---------- */
const undoStack = [], redoStack = [];
function snapshot() {
  return JSON.stringify({
    notes: state.seg.notes.map((n) => ({ id: n.id, start: n.start, end: n.end, midi: n.midi, vel: n.vel, legato: n.legato,
      deleted: n.deleted, pinned: n.pinned, manual: n.manual, fromOnset: n.fromOnset })),
    barMarks: state.barMarks, lyrics: state.lyrics, minBars: state.minBars, offset: $('offset').value, bpm: $('bpm').value,
  });
}
function pushUndo() {
  if (!state.seg) return;
  undoStack.push(snapshot()); if (undoStack.length > 200) undoStack.shift();
  redoStack.length = 0;
}
function restore(snap) {
  const d = JSON.parse(snap);
  state.seg.notes = d.notes; state.barMarks = d.barMarks; state.lyrics = { syl: [], ...d.lyrics }; state.minBars = d.minBars;
  $('offset').value = d.offset; $('bpm').value = d.bpm;
  rearrange();
  if (!$('lyrics-panel').hidden) renderLyricsPanel();
}
function undo() { if (!undoStack.length) return toast('Nothing to undo'); redoStack.push(snapshot()); restore(undoStack.pop()); }
function redo() { if (!redoStack.length) return toast('Nothing to redo'); undoStack.push(snapshot()); restore(redoStack.pop()); }

function editSelected(fn) {
  const n = state.song?.notes.find((x) => x.id === state.selected);
  if (!n) return;
  pushUndo(); fn(n); rearrange();
}
const shiftPitch = (d) => editSelected((n) => { n.midi += d; n.pinned = null; });
const moveString = (d) => editSelected((n) => {
  const pos = positionsFor(n.pm, state.song.tuning, arrOpts().maxFret);
  const i = pos.findIndex((c) => c.s === n.string);
  const next = pos[i + d];
  if (next) n.pinned = next;
});
function stepNote(d) {
  const vis = state.song.notes.filter((n) => !n.hidden).sort((a, b) => a.qStart - b.qStart);
  const i = vis.findIndex((n) => n.id === state.selected);
  const n = vis[Math.max(0, Math.min(vis.length - 1, i < 0 ? 0 : i + d))];
  if (n) { selectNote(n.id); seek(n.qStart); }
}
$('insp-up').onclick = () => shiftPitch(1);
$('insp-down').onclick = () => shiftPitch(-1);
$('insp-oct-up').onclick = () => shiftPitch(12);
$('insp-oct-down').onclick = () => shiftPitch(-12);
$('insp-del').onclick = () => {
  const id = state.selected;
  editSelected((n) => { n.deleted = true; });
  if (state.selected === id) selectNote(null);
};
$('insp-close').onclick = () => selectNote(null);
function mergePrev() {
  const vis = state.song.notes.filter((n) => !n.hidden).sort((a, b) => a.qStart - b.qStart);
  const i = vis.findIndex((n) => n.id === state.selected);
  if (i < 1) return;
  const prev = vis[i - 1], cur = vis[i];
  pushUndo();
  prev.end = Math.max(prev.end, cur.end);
  cur.deleted = true;
  state.selected = prev.id;
  rearrange();
}
$('insp-merge').onclick = mergePrev;
// Make the selected note beat 1 of a bar (keeps the tempo; earlier notes become a pickup).
function useAsDownbeat() {
  const n = state.song?.notes.find((x) => x.id === state.selected);
  if (!n) return;
  pushUndo();
  $('offset').value = n.start.toFixed(3);
  rearrange();
  toast('Bar lines moved: this note is now on beat 1.');
}
$('insp-downbeat').onclick = useAsDownbeat;

/* ---------- adding notes & editing their length / position ---------- */
const slotsFor = (units) => Math.max(1, Math.round(units / (4 / state.song.grid))); // 16ths -> grid slots
const nextNoteId = () => state.seg.notes.reduce((m, n) => Math.max(m, n.id), -1) + 1;
function setEditMode(on) {
  if (on && state.lyType) setLyType(false);
  state.editMode = on;
  $('edit-toggle').classList.toggle('on', on);
  $('tab-host').classList.toggle('editing', on);
  $('edit-hint').hidden = !on;
  render(); // wider beats while adding notes
}
function addNoteAt(g) {
  const song = state.song, tuning = song.tuning;
  pushUndo();
  // a new note replaces whatever was already in that slot
  for (const n of song.notes) if (!n.hidden && !n.deleted && n.qs === g.bar * song.spb + g.slot) n.deleted = true;
  const fret = Math.min(state.lastFret ?? 0, arrOpts().maxFret);
  const start = g.t, end = g.t + slotsFor(state.noteLen) * song.slotDur;
  const n = { id: nextNoteId(), start, end, midi: tuning.strings[g.s] + fret - (state.transpose || 0), vel: 0.8,
    legato: false, fromOnset: true, manual: true, pinned: { s: g.s, f: fret } };
  state.seg.notes.push(n);
  rearrange();
  selectNote(n.id);
  // let the user hear it
  if (+$('vol-synth').value > 0 || !mixer.tracks.length) {
    ctx.resume(); pluck(ctx, synthGain, ctx.currentTime + 0.02, n.midi + (state.transpose || 0), 0.4, 0.8, [], 0.06, $('synth-preset').value);
  }
}
function setFret(f) {
  editSelected((n) => {
    const s = n.string, tuning = state.song.tuning;
    f = Math.max(0, Math.min(arrOpts().maxFret, f));
    n.midi = tuning.strings[s] + f - (state.transpose || 0);
    n.pinned = { s, f };
    state.lastFret = f;
  });
}
function setLength(units) {
  state.noteLen = units;
  document.querySelectorAll('.len-btn').forEach((b) => b.classList.toggle('on', +b.dataset.len === units));
  editSelected((n) => { n.start = n.qStart; n.end = n.qStart + slotsFor(units) * state.song.slotDur; });
}
function moveNote(d) {
  editSelected((n) => {
    const len = n.qEnd - n.qStart;
    n.start = Math.max(state.song.offset, n.qStart + d * state.song.slotDur);
    n.end = n.start + len;
  });
}
let fretBuf = '', fretTimer = null;
function typeFret(digit) {
  // two digits typed quickly make one fret number (1 then 2 = 12)
  const two = fretBuf && +(fretBuf + digit) <= arrOpts().maxFret;
  fretBuf = two ? fretBuf + digit : String(digit);
  if (two) { undo(); redoStack.length = 0; } // replace the single-digit fret just set, as one step
  setFret(+fretBuf);
  clearTimeout(fretTimer); fretTimer = setTimeout(() => (fretBuf = ''), 800);
}
$('edit-toggle').onclick = () => setEditMode(!state.editMode);
$('undo-btn').onclick = undo;
$('redo-btn').onclick = redo;
document.querySelectorAll('.len-btn').forEach((b) => (b.onclick = () => setLength(+b.dataset.len)));
$('insp-fret').addEventListener('change', (e) => setFret(+e.target.value));
$('insp-left').onclick = () => moveNote(-1);
$('insp-right').onclick = () => moveNote(1);

/* ---------- bars: insert, duplicate, delete ---------- */
// Everything from time t0 on moves by dt seconds (notes, lyrics, loop); bar marks move by dBars.
function shiftFrom(t0, dt, fromBar, dBars) {
  const eps = 1e-4;
  // use the quantized start: a note played a hair early still belongs to its bar
  for (const n of state.seg.notes) if (!n.deleted && (n.qStart ?? n.start) >= t0 - eps) { n.start += dt; n.end += dt; }
  for (const [i, t] of Object.entries(state.lyrics.at)) if (t >= t0 - eps) state.lyrics.at[i] = Math.max(t0, t + dt);
  for (const w of state.lyrics.syl || []) if (w.t >= t0 - eps) w.t = Math.max(t0, w.t + dt);
  if (dt < 0) state.lyrics.syl = (state.lyrics.syl || []).filter((w, i, a) => a.findIndex((x) => Math.abs(x.t - w.t) < 1e-3) === i);
  const marks = {};
  for (const [k, v] of Object.entries(state.barMarks)) {
    const i = +k;
    marks[i < fromBar ? i : i + dBars] = v;
  }
  state.barMarks = marks;
  if (state.loop && state.loop.a >= t0 - eps) setLoop(state.loop.a + dt, state.loop.b + dt);
}
function insertBar(bi) {
  const song = state.song, barDur = song.spb * song.slotDur;
  pushUndo();
  const nBars = song.bars.length;
  const t0 = song.offset + bi * barDur;
  shiftFrom(t0, barDur, bi, 1);
  state.minBars = Math.max(state.minBars || 0, nBars + 1);
  rearrange();
  toast(`Inserted an empty bar ${bi + 1}.`);
}
function duplicateBar(bi) {
  const song = state.song, barDur = song.spb * song.slotDur;
  const src = song.notes.filter((n) => !n.hidden && !n.deleted && Math.floor(n.qs / song.spb) === bi);
  pushUndo();
  shiftFrom(song.offset + (bi + 1) * barDur, barDur, bi + 1, 1);
  state.minBars = Math.max(state.minBars || 0, song.bars.length + 1);
  let id = nextNoteId();
  for (const n of src) {
    state.seg.notes.push({ ...n, id: id++, start: n.qStart + barDur, end: n.qEnd + barDur, manual: true,
      pinned: n.pinned || { s: n.string, f: n.fret }, chainPrev: undefined, chainNext: undefined });
  }
  rearrange();
  toast(`Bar ${bi + 1} duplicated.`);
}
function deleteBar(bi) {
  const song = state.song, barDur = song.spb * song.slotDur;
  const inBar = song.notes.filter((n) => !n.deleted && Math.floor(n.qs / song.spb) === bi);
  if (inBar.length && !confirm(`Delete bar ${bi + 1} and its ${inBar.length} note${inBar.length > 1 ? 's' : ''}? Later bars move back. (Ctrl+Z undoes it.)`)) return;
  pushUndo();
  for (const n of inBar) n.deleted = true;
  delete state.barMarks[bi];
  const t1 = song.offset + (bi + 1) * barDur;
  shiftFrom(t1, -barDur, bi + 1, -1);
  state.minBars = Math.max(0, Math.min(state.minBars || 0, song.bars.length - 1));
  rearrange();
}

/* ---------- a new tab written by hand (no audio) ---------- */
function openNewTab() {
  $('new-title').value = 'Untitled';
  $('new-tab').showModal();
}
$('new-create').onclick = (e) => {
  e.preventDefault();
  const bpm = Math.max(30, Math.min(300, +$('new-bpm').value || 100));
  const bars = Math.max(1, Math.min(400, +$('new-bars').value || 16));
  pause();
  mixer.clear(); mixer.setLoop(null);
  state.feat = null; state.tabTrack = null; state.selected = null; state.loop = null; state.loopOn = false;
  state.barMarks = {}; state.lyrics = { text: '', at: {}, syl: [] }; $('lyrics-text').value = '';
  undoStack.length = 0; redoStack.length = 0;
  state.title = $('new-title').value.trim() || 'Untitled';
  $('bpm').value = bpm; $('offset').value = 0; $('beats').value = $('new-beats').value;
  $('tuning').value = $('new-tuning').value; $('tuning').dataset.auto = 'no';
  state.minBars = bars;
  state.seg = { notes: [], tuningShift: 0, onsets: [] };
  if (!(+$('vol-synth').value > 0)) { $('vol-synth').value = 0.8; applyVolumes(); } // nothing else to hear
  setTranspose(0);
  $('new-tab').close();
  showView('song');
  rearrange(); renderMixer(); updateTime();
  setEditMode(true);
  toast('Empty tab ready: click a string to add a note.');
};
$('new-cancel').onclick = (e) => { e.preventDefault(); $('new-tab').close(); };
for (const id of ['new-btn', 'new2']) $(id).onclick = openNewTab;
for (const [k, t] of Object.entries(TUNINGS)) {
  const o = document.createElement('option'); o.value = k; o.textContent = t.name; $('new-tuning').appendChild(o);
}

/* ---------- export ---------- */
function asciiTab() { return state.song ? toAsciiTab(state.song, `${state.title} — Bass Tab`) : ''; }
$('export-txt').onclick = () => {
  if (!state.song) return;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([asciiTab()], { type: 'text/plain' }));
  a.download = (state.title || 'bass-tab') + '.txt';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};
$('export-midi').onclick = () => {
  if (!state.song) return;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(toMidi(state.song, { title: state.title || 'Bass', program: SYNTH_PRESETS[$('synth-preset').value]?.gm ?? 33 }));
  a.download = (state.title || 'bass-tab') + '.mid';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};
$('copy-txt').onclick = async () => {
  try { await navigator.clipboard.writeText(asciiTab()); $('copy-txt').textContent = 'Copied!'; }
  catch { $('copy-txt').textContent = 'Copy failed'; }
  setTimeout(() => ($('copy-txt').textContent = 'Copy tab'), 1500);
};

/* ---------- wiring ---------- */
const pick = (id, opts) => $(id).addEventListener('change', (e) => { openFiles(e.target.files, opts); e.target.value = ''; });
// Chrome/Edge: use the newer picker. It opens where you were last time (or in the current
// project's folder) and tells us which file is the project, so its audio can be found later.
async function pickWithHandles(opts) {
  try {
    const handles = await window.showOpenFilePicker({
      multiple: true, id: 'bass-tabs-open',
      ...(state.projectHandle || state.audioHandle ? { startIn: state.projectHandle || state.audioHandle } : {}),
    });
    const files = await Promise.all(handles.map((h) => h.getFile()));
    openFiles(files, { ...opts, handles });
  } catch (e) { if (e.name !== 'AbortError') alert(e.message); }
}
if (window.showOpenFilePicker) {
  for (const [id, opts] of [['file', {}], ['file2', {}], ['add-file', { add: true }]]) {
    $(id).closest('label').addEventListener('click', (e) => { e.preventDefault(); pickWithHandles(opts); });
  }
}
pick('file'); pick('file2'); pick('add-file', { add: true });
$('save').onclick = saveProject;
function toggleKeys() { $('keys').hidden = !$('keys').hidden; }
$('keys-btn').onclick = toggleKeys;
$('keys-close').onclick = toggleKeys;
$('mixer-btn').onclick = () => { $('mixer').hidden = !$('mixer').hidden; $('mixer-btn').classList.toggle('on', !$('mixer').hidden); };
$('mixer-close').onclick = () => { $('mixer').hidden = true; $('mixer-btn').classList.remove('on'); };
const demo = async () => {
  showView('progress'); setProgress('Generating demo…', 0.01);
  await new Promise((r) => setTimeout(r, 20));
  const { samples, drums, sr } = makeDemo();
  await openFiles([
    new File([encodeWav(samples, sr)], 'Demo bass.wav', { type: 'audio/wav' }),
    new File([encodeWav(drums, sr)], 'Demo drums.wav', { type: 'audio/wav' }),
  ]);
};
$('demo').onclick = demo; $('demo2').onclick = demo;

let dragDepth = 0;
window.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; document.body.classList.add('dragging'); });
window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dragging'); } });
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault(); dragDepth = 0; document.body.classList.remove('dragging');
  if (e.dataTransfer.files.length) openFiles(e.dataTransfer.files, { add: !!state.song && ![...e.dataTransfer.files].some((f) => PROJECT_RE.test(f.name)) });
});

$('play').onclick = toggle;
$('rewind').onclick = () => seek(state.loopOn && loopRange() ? loopRange()[0] : 0);
$('key-down').onclick = () => setTranspose((state.transpose || 0) - 1);
$('key-up').onclick = () => setTranspose((state.transpose || 0) + 1);
$('transpose').onclick = () => setTranspose(0);
$('slower').onclick = () => setSpeed(state.speed - STEP);
$('faster').onclick = () => setSpeed(state.speed + STEP);
$('loop').onclick = () => setLoopOn(!state.loopOn);
$('loop-in').onclick = setIn;
$('loop-out').onclick = setOut;
document.querySelectorAll('.help-btn').forEach((b) => {
  b.onclick = () => {
    const h = $(b.dataset.help);
    h.hidden = !h.hidden;
    b.setAttribute('aria-expanded', String(!h.hidden));
  };
});
$('metro').onclick = () => { state.metro = !state.metro; $('metro').classList.toggle('on', state.metro); resetSched(); };
$('countin').onclick = () => { state.countIn = !state.countIn; $('countin').classList.toggle('on', state.countIn); };

$('settings-btn').onclick = () => ($('settings').hidden = !$('settings').hidden);
// Make room for the settings drawer (wide screens) so it doesn't cover the tab.
new MutationObserver(() => {
  const open = !$('settings').hidden;
  if (document.body.classList.contains('drawer-open') === open) return;
  document.body.classList.toggle('drawer-open', open);
  requestAnimationFrame(render);
}).observe($('settings'), { attributes: true, attributeFilter: ['hidden'] });
$('settings-close').onclick = () => ($('settings').hidden = true);

const STEP = (CONFIG.playback.speed_step_percent || 5) / 100;
const reSeg = debounce(() => retranscribe(false), 150);
for (const id of ['sens', 'min-note', 'min-conf', 'gate']) $(id).addEventListener('input', reSeg);
const reArr = debounce(rearrange, 150);
for (const id of ['bpm', 'offset']) $(id).addEventListener('input', reArr);
for (const id of ['tuning', 'max-fret', 'grid', 'beats']) $(id).addEventListener('change', rearrange);
$('tuning').addEventListener('change', () => ($('tuning').dataset.auto = 'no'));
$('tempo-auto').onclick = () => { if (state.seg) { autoTempo(); rearrange(); } };
$('bpm-half').onclick = () => { $('bpm').value = Math.round(+$('bpm').value * 5) / 10; rearrange(); };
$('bpm-double').onclick = () => { $('bpm').value = Math.round(+$('bpm').value * 20) / 10; rearrange(); };
const shiftBeat = (d) => { $('offset').value = (+$('offset').value + d * 60 / +$('bpm').value).toFixed(3); rearrange(); };
$('beat-prev').onclick = () => shiftBeat(-1);
$('beat-next').onclick = () => shiftBeat(1);

window.addEventListener('resize', debounce(render, 120));
$('spacing').addEventListener('change', render);
$('zoom').addEventListener('input', () => { $('zoom-out').textContent = $('zoom').value + '%'; });
$('zoom').addEventListener('input', debounce(render, 60));

window.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && !e.target.matches('input, textarea') && state.song) {
    const k = e.key.toLowerCase();
    if (k === 'z' && !e.shiftKey) { e.preventDefault(); undo(); return; }
    if ((k === 'z' && e.shiftKey) || k === 'y') { e.preventDefault(); redo(); return; }
  }
  if ((e.ctrlKey || e.metaKey) && (e.key === 'p' || e.key === 'P') && state.song) {
    e.preventDefault();
    if ($('print-dialog').hidden) openPrint(); else window.print();
    return;
  }
  if (!$('print-dialog').hidden) { if (e.key === 'Escape') closePrint(); return; }
  if (e.target.matches('input, select, textarea') || e.metaKey || e.ctrlKey || e.altKey) return;
  const k = e.key;
  if (k === ' ') { e.preventDefault(); toggle(); }
  else if (k === 'l' || k === 'L') setLoopOn(!state.loopOn);
  else if (k === 'i' || k === 'I') setIn();
  else if (k === 'o' || k === 'O') setOut();
  else if ((k === 'j' || k === 'J') && state.selected != null) mergePrev();
  else if ((k === 'b' || k === 'B') && state.selected != null) useAsDownbeat();
  else if (k === 'm' || k === 'M') $('metro').click();
  else if (k === '[') setSpeed(state.speed - STEP);
  else if (k === ']') setSpeed(state.speed + STEP);
  else if (k === 'Home') { e.preventDefault(); $('rewind').click(); }
  else if (k === '?') toggleKeys();
  else if ((k === 't' || k === 'T') && !$('lyrics-panel').hidden) $('ly-tap').click();
  else if (k === 'Escape') { selectNote(null); $('settings').hidden = true; $('keys').hidden = true; }
  else if ((k === 'n' || k === 'N') && state.song) setEditMode(!state.editMode);
  else if (state.selected != null) {
    const lens = { w: 16, h: 8, q: 4, e: 2, s: 1 };
    if (/^[0-9]$/.test(k)) { e.preventDefault(); typeFret(+k); }
    else if (lens[k.toLowerCase()]) setLength(lens[k.toLowerCase()]);
    else if (e.shiftKey && k === 'ArrowRight') { e.preventDefault(); moveNote(1); }
    else if (e.shiftKey && k === 'ArrowLeft') { e.preventDefault(); moveNote(-1); }
    else if (k === 'ArrowUp') { e.preventDefault(); moveString(1); }
    else if (k === 'ArrowDown') { e.preventDefault(); moveString(-1); }
    else if (k === 'ArrowRight') { e.preventDefault(); stepNote(1); }
    else if (k === 'ArrowLeft') { e.preventDefault(); stepNote(-1); }
    else if (k === '+' || k === '=') shiftPitch(1);
    else if (k === '-' || k === '_') shiftPitch(-1);
    else if (k === 'Delete' || k === 'Backspace') { e.preventDefault(); $('insp-del').click(); }
  }
});

applyConfigDefaults();
applyVolumes();
initDragToLoop();
connectHelper(CONFIG.helper.url).then(renderHelperStatus);
state.metro = !!CONFIG.playback.metronome; $('metro').classList.toggle('on', state.metro);
state.countIn = !!CONFIG.playback.count_in; $('countin').classList.toggle('on', state.countIn);
setSpeed(1);
requestAnimationFrame(tick);
window.__bassTabs = state; // for debugging
window.__mixer = mixer;
