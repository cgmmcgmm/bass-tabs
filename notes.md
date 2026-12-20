# Notes

## Ideas

### Done
- ~~Isolate the bass with Demucs~~: done as a local PC helper (`helper/`). Details are in the reference section below.
- ~~Multiple tracks / stems with a mixer~~: volume, mute, solo, labels and instrument icons.
- ~~Save and reopen projects~~
- ~~Transpose~~, with 🔒 to keep a track's original pitch.
- ~~Synth sound presets~~: finger, pick, slap, synth, muted and sub, chosen in the Mixer.
- ~~MIDI export~~: Settings → Export.
- ~~Compact spacing and zoom~~
- ~~Manual line breaks, spacing and section names~~: tap a bar number.
- ~~Lyrics~~: paste, then tap or click to place each line.
- ~~Print preview~~: portrait/landscape, A4/Letter, size; PDF through the print dialog.
- ~~Use an uploaded recording as a track~~: add it in the Mixer and lock it with 🔒. (Comparing a recording against the tab is still open, below.)

### Open (roughly quickest first)
- **Cloud files and share links (Google Drive):** sign in with Google, open/save projects and audio in your own Drive, and share a link (`?drive=<folder id>`) that opens a project straight away. Firebase considered: good for accounts, but audio storage and download costs (and hosting copyrighted stems) make Drive the better first step.
- **Add bars and notes by hand**, not just edit or delete detected ones:
  - Notes: put a new note on an empty beat (click a string at a position, type the fret), and set or change its length.
  - Bars: insert empty bars (before/after a bar, or at the end), delete bars, maybe duplicate a bar. Writing a tab from scratch with no audio should work too.
- **Better lyrics editing:** typing and fixing lyrics in place on the tab (Songsterr-style), per word or syllable, instead of only placing whole lines from a text box.
- **Live input:** play along through an audio interface or mic. The input is monitored and mixed with the tracks, and there's a latency setting.
- **Repeat signs** (section names are done).
- **Record the live input** while the song plays, in sync with the tab and loop. The take is added as a locked track.
- **Compare a recording against the tab** (or transcribe it).
- **Guitar Pro / MusicXML export.**
- **Tempo changes** within a song (a beat-tracking curve instead of one fixed BPM).
- **Hammer-ons and pull-offs** detected separately from slides, plus ghost and dead notes (X).

## Reference: isolating the bass with Demucs

(Implemented as option 1, a local helper. These notes are kept for reference.)

Transcription works best on a solo or DI bass track. On a full mix, the drums, guitars and vocals cause wrong pitches and false note starts. [Demucs](https://github.com/facebookresearch/demucs) (Meta, MIT licence) is a source-separation model that can pull the bass out of a full song. This would let users upload a normal song file.

Quick test (Python):

```bash
pip install demucs
demucs --two-stems=bass song.mp3   # -> separated/htdemucs/song/bass.wav
```

Then upload `bass.wav` into the app.

### Ways to integrate it

1. **Small local or hosted backend (simplest).** A Python service (e.g. FastAPI) runs `htdemucs` with `--two-stems=bass` and returns `bass.wav`. The app then transcribes it as usual. A GPU makes it fast; on a CPU it takes about 1× to 3× the song's length.
2. **In the browser.** Export the model to ONNX and run it with onnxruntime-web (WebGPU/WASM). There's no server and everything stays private. The catch is a large download (~80 MB+), it can be slow on weaker machines, and the export is fiddly.
3. **Hosted inference.** Use a Hugging Face Space or a Replicate model running Demucs. This is the fastest to wire up, but the audio leaves the user's machine, and it may cost money or have rate limits.

### UI sketch

- On upload, ask whether it's a full mix ("Isolate bass first").
- Let the user switch the playback audio between the full mix and the isolated bass. Transcription always uses the isolated bass.
