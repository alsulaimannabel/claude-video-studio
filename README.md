# Video Studio

A small, local editing room where **Claude Code cuts talking-head videos together with a human**. The machine makes the rough cut, the human corrects it in a browser timeline or simply asks in a chat, and Claude applies the change to one shared cut list. Cutting only, no effects: the export takes the cut from the original file, so HDR stays HDR and audio levels stay untouched.

Inspired by Julian Ivanov's video "So schneidet Claude Code meine Videos". UI and code comments are in German.

## How it works

- **`edl.json` is the single source of truth.** The browser, the server and Claude all read and write the same cut list, with a version counter so nobody overwrites a newer state. The studio reloads every 2 seconds.
- **`prepare.py`** probes the file, builds a 1080p proxy (HDR to SDR, short GOP for fast scrubbing), extracts the voice, gets word timings from Whisper (mlx-whisper, large-v3-turbo), computes the waveform and makes an automatic rough cut: pauses over 0.35 s out, throat clearing and filler words ("äh", "ähm") out, and when a sentence is started twice the last take wins.
- **`server.py`** serves the UI and a small API (`/api/state`, `/api/edl`, `/api/marker`, `/api/chat`, `/api/aktion`) with HTTP range support for Safari. Standard library only.
- **`web/`** player, timeline (drag edges, split with S, Q/W trimming, delete, undo and redo), per cut padding, transcript, markers, a list of removed parts you can listen to and restore, and a chat to Claude.
- **`render.py`** exports only the cut from the original (hevc_videotoolbox, 10 bit, 20 ms fades per cut, music mixed without normalisation).

## The human and Claude in one loop

The human writes in the chat ("cut the second take of the intro"). Messages land in `chat.json` with `erledigt: false`. Claude Code reads them, edits `edl.json` with `version + 1`, appends `{"von": "claude", "text": ...}` and marks the message done. The browser shows the new cut two seconds later. Every correction can be written to `lehren.md` so the next video starts better.

## Run (macOS, Apple Silicon)

```bash
pip install numpy mlx-whisper        # plus ffmpeg on the PATH
export VIDEO_STUDIO_MUSIK=~/music    # optional: folder with reel.wav (and hook.wav, vorstellung.wav, infoteil.wav, outro.wav for --long)
./start.sh ~/Movies/raw.mov my_short           # short video
./start.sh ~/Movies/raw.mov my_episode --long  # YouTube, music per chapter
```

The project lands in `~/Renders/<name>/studio/` and the studio opens at http://localhost:4747. Export with `render.py <project folder>`.

## License

MIT
