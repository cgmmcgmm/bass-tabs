# Bass Tabs

A browser app that turns a bass recording (WAV, or any format the browser can decode) into tab, with Songsterr-style playback controls.

## Run it

It's a static site with no build step. Serve the folder over HTTP (ES modules don't load from `file://`):

```bash
python3 -m http.server 8000
```

Then open http://localhost:8000. Click **Demo** to try it without a file. It also works on GitHub Pages.

## Features

- **Transcription**: runs entirely in the browser using a Web Worker.
  - Pitch: McLeod pitch method (MPM) with a sub-octave/harmonic check, tuned for bass (28–520 Hz).
  - Onsets: spectral flux. Repeated notes on the same pitch are split; pitch changes with no new attack become slides or legato.
  - Tuning offset: detected automatically (for recordings not tuned to A440).
  - Tempo and first downbeat: estimated automatically. Notes are quantized to 16th or 8th notes.
  - Fingering: string and fret chosen by a Viterbi search that minimizes hand movement.
  - Tuning: picked automatically (standard, drop D, Eb, 5-string) from the lowest note.
- **Tab view**: bars, string names, fret numbers, rhythm stems, beams and rests.
- **Playback**:
  - Play/pause, speed 25–150% with pitch preserved, loop with free in/out points (drag across the tab, or tap In/Out while playing; snapped to the 16th grid), click to seek.
  - Auto-scrolling cursor and highlighting of the note that is playing.
  - Metronome, count-in, and a mix between the original audio and a synthesized tab track.
- **Multiple tracks (stems)**:
  - Open several files at once, or add and remove them later in the 🎚 Mixer. Each track has volume, mute and solo.
  - The tab is made from the track marked **TAB** (by default the one with "bass" in its name). You can switch it at any time.
  - All tracks play through one AudioWorklet engine that mixes and time-stretches them together (WSOLA). They stay sample-locked at any speed, and pitch doesn't change.
- **Projects**: **Save** writes a small `.basstab` file with:
  - The track list, mix and settings (tuning, tempo, downbeat, detection sliders).
  - The speed, loop, metronome and count-in state.
  - All note edits.

  Audio isn't embedded. Keep the project file in the same folder as the audio files. To reopen, choose the `.basstab` together with its audio files (multi-select), Tracks are matched by file name.

  On Chrome or Edge on a computer you can open just the `.basstab` file:
  - The first time, the app asks for the project's folder. The folder picker already opens there, so you only click "Select folder".
  - It loads only the files the project lists, and remembers the folder.
  - After that, opening the project loads its audio automatically; at most the browser asks "Allow?" once.
  - Save also opens in the audio's folder.

  Other browsers (Safari, Firefox, iPhone) can't look in folders. There, choose the project together with its audio files, or pick them when asked.
- **Transpose**: the **Key** control (−12…+12 semitones) shifts the audio, the tab and the synth, independently of speed. Tracks with 🔒 in the Mixer keep their original pitch (for example your own recordings).
- **Layout**:
  - Compact or by-time note spacing, and horizontal spacing (Settings → Layout).
  - Tap a bar number to start a new line there, add space before the bar, or give it a section name (e.g. Chorus). These are saved in the project.
- **Lyrics**: 🎤 Lyrics in the bottom bar.
  - Paste the lyrics, one line per phrase.
  - Place each line by tapping **T** while the song plays (snaps to the beat), or turn on *Click to place* and click the tab.
  - Lines show under the tab, wrap across rows, and the current line is highlighted during playback.
  - **Type on the tab:** click under a beat and type a word.
    - Space moves to the next step and Tab to the next bass note (Shift goes back).
    - Backspace on an empty box deletes; Alt+←/→ nudges.
  - **Split a line into words:** ✂ spreads a placed line one word per beat, splitting "beau-ti-ful" into syllables.
  - **Edit in the list:** lines can be edited or deleted right there.
  - Positions are stored in seconds, so they survive tempo or downbeat changes. Saved in projects and printed; lyric edits can be undone.
- **Print / PDF**: 🖨 (or Ctrl/⌘+P) opens a page preview with portrait or landscape, A4 or Letter, and:
  - **Lines per page:** Auto, or a fixed number spread evenly down each page.
  - **Vertical space:** the gap between lines. Lower squeezes lines together; nothing gets smaller.
  - **Horizontal spacing:** room between notes.
  - **Size:** makes everything bigger or smaller (numbers, staff lines, rhythm).

   Rows are never split across pages. Choose “Save as PDF” in the print dialog for a PDF.
- **Editing**: click a note to move it to another string or fret, change its pitch or octave, or delete it.
  - **Add notes:** turn on ✎ Add notes (N) and click a string at a beat, then type the fret (two digits quickly for 10+).
  - **Length and position:** W/H/Q/E/S set the length (whole … 16th), and Shift+←/→ moves a note by one step.
  - **Bars:** tap a bar number to insert an empty bar before/after, duplicate it, or delete it.
  - **New tab from scratch:** **New** starts an empty tab with no audio (tempo, time signature, bars, tuning). It plays through the tab synth.
  - **Undo / redo:** Ctrl+Z / Ctrl+Shift+Z.
  - **Re-detection:** notes you added survive re-running detection.
  - With audio, inserting or deleting bars shifts the tab against the recording from that point on.
- **Export**: plain-text tab (.txt), downloaded or copied, or a **MIDI** file (tempo, time signature, transposed pitches, bass sound matching the synth preset).
- **Synth sounds**: six tab-synth presets (finger, pick, slap, synth, muted, sub), chosen in the Mixer. Choosing one plays a preview.

### Keyboard

| Key | Action |
| --- | --- |
| Space | Play / pause |
| L | Toggle loop |
| I / O | Set loop in / out point at the cursor |
| M | Metronome |
| `[` / `]` | Slower / faster |
| Home | Back to start (or loop start) |
| ↑ / ↓ | Move the selected note to another string |
| + / − | Change the selected note's pitch |
| ← / → | Previous / next note |
| B | Use the selected note as the downbeat (beat 1) |
| J | Merge the selected note into the previous one |
| Del | Delete the selected note |
| T | Lyrics: place the next line at the current position (Lyrics panel open) |
| ? | Show all shortcuts |
| Ctrl/⌘ + P | Print preview (press again to print) |

## Stem separation (optional PC helper)

`helper/` contains a small Windows helper that runs Demucs on your PC and serves the app. Run `install.bat` once, then `start.bat`. Each track in the Mixer gets a ✂ button that splits it into drums/bass/other/vocals. See [helper/README.md](helper/README.md), including how to use it from your phone with Tailscale.

## Settings file

`config.yaml` sets the defaults: tuning, frets, grid (8ths or 16ths), time signature, detection sliders, speed step and limits, drag-to-loop, metronome, count-in, synth volume, slide glide time, which track becomes the TAB track, and the auto-label keywords (`auto_labels`). Edit it and reload the page. Keys you remove fall back to the built-in defaults in `js/config.js`.

## Tips

- Isolated bass works best: DI tracks, or stems from a source-separation tool such as Demucs. Full mixes will be noisy.
- If notes are missing or doubled, open ⚙ Settings and adjust **Onset sensitivity**, **Pitch confidence** and the **Noise gate** (tap **?** next to each for an explanation). For a one-off false split, select the second half and use **Merge with previous** (J).
- If the bar lines are off, adjust the BPM (½× / 2×) or shift the downbeat by a beat.

## Files

- `js/analysis-worker.js`: pitch, RMS and onset features (FFT-based MPM).
- `js/transcribe.js`: note segmentation, tempo estimation, quantization, fret assignment, ASCII export.
- `js/tab-render.js`: SVG tab layout and cursor mapping.
- `js/synth.js`: tab synth, metronome, demo riff, WAV encoder.
- `js/main.js`: UI, transport, loop, editing.
