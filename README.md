# PSR (Pro Screen Recorder): free screen recorder for Windows

PSR, by RedRope, is a desktop screen recorder with the features paid recorders charge for. It has no watermark, no time limit and no account. Everything runs locally.

## Features

**Capture**
- Full screen (any monitor), a single window, or a custom region. The region selector has move/resize handles, aspect-ratio locks (16:9, 9:16 for Shorts/TikTok/Reels, 1:1, 4:3, 21:9) and pixel-exact presets (1920×1080, 1280×720, 1080×1920…).
- Up to 60 fps at native resolution (4K included), with optional downscaling to 2160p, 1440p, 1080p, 720p or 480p.
- Hardware-accelerated H.264 through WebCodecs, with a software fallback. The encoder is warmed up before the first frame, so recordings start smoothly.
- Output as MP4, WebM (VP9), MKV or GIF, at Low, Medium, High or Ultra quality.
- Recordings are streamed to disk while recording, so length is unlimited, memory use stays flat, and a crash doesn't lose the recording. Leftover files are recovered automatically on the next launch.

**Audio**
- System audio (whatever your PC plays) and microphone, mixed live, with separate volume controls (0–200%).
- Microphone noise suppression and echo cancellation, a live level meter, and mute/unmute while recording.

**Camera and studio effects** (built into the video)
- Webcam overlay: circle, rounded or square; four corners; three sizes; mirror; border.
- Smart zoom: zooms in where you click, follows your cursor smoothly, and zooms back out after a pause.
- Click ripples (left, right and middle clicks in different colours) and a cursor spotlight.
- Keystroke display, showing shortcuts like `Ctrl + S` and what you type.
- Studio background: your capture is framed on a gradient with rounded corners and a shadow, in six presets.
- Your own text watermark, which is optional and never added by default.

**While recording**
- A floating control bar with timer, pause/resume, stop, mic mute and discard. It is hidden from the recording itself.
- Draw on screen: pen, highlighter, arrow, rectangle, ellipse and text, in five colours and three sizes, with undo, clear, and an optional auto-fade.
- Countdown (3, 5 or 10 s), auto-stop after a set time, and scheduled recordings that start at a given clock time.
- Global hotkeys that work while the app is minimized, plus a system tray menu.
- Display sleep is blocked during a recording.

**Screenshots**
- Full screen or snip a region, saved as PNG and copied to the clipboard.

**Library and editor**
- Thumbnails, search, filters (videos, GIFs, screenshots), rename, show in folder, delete to the Recycle Bin.
- Editor with a filmstrip timeline: trim with drag handles or the I/O keys; frame-step with the arrow keys.
- Export to MP4, WebM, GIF (palette-optimized) or MP3, with speed from 0.5× to 4×, resize and remove audio. The original file is never overwritten.
- Save any frame as a PNG.

## Default hotkeys

| Action | Hotkey |
|---|---|
| Start / stop recording | `Alt+F9` |
| Pause / resume | `Alt+F10` |
| Draw on screen | `Alt+F11` |
| Screenshot (full screen) | `Alt+F12` |
| Screenshot (region) | `Alt+Shift+F12` |

All of them can be changed in **Settings → Global hotkeys**.

## Download

Get the Windows installer from the [releases page](https://github.com/VikramDevadiga/psr-downloads/releases/latest).

## Run from source

Requires Node.js 18 or newer.

```bash
npm install
npm start
```

> npm 11 may block install scripts. If the Electron or ffmpeg binary is missing after `npm install`, run `node node_modules/electron/install.js` or `node node_modules/ffmpeg-static/install.js` once. Without ffmpeg, recordings stay as raw `.flv` files.

## Build an installer

```bash
npm run dist
```

This writes an NSIS installer and a portable `.exe` to `dist/`.

## Self-test

```bash
npm run selftest -- --selftest-out=C:\path\to\folder
```

This records your screen briefly in each format (full screen MP4 with effects, region WebM with a studio background, GIF), tests trim, speed, GIF and MP3 exports, a screenshot, and the region and countdown windows. It saves a screenshot of every page and writes `report.json`.

## How it works

```
                 on-screen overlay window (ripples · spotlight · keystrokes · watermark)
                 and webcam bubble window ── part of the screen, so captured directly
                                    │
desktop capture ──► latest frame ──►├─ zero-copy: crop / smart zoom as a visibleRect ─┐
                                    └─ canvas (only for studio background, window mode) ┤
                                                                                        ▼
               precise 2× fps timer ─► constant-frame-rate grid ─► WebCodecs VideoEncoder (H.264 / VP9)
                                                                    └─► FLV / IVF stream ─┐
system audio + mic ─► WebAudio mixer ─► timestamp-aligned AudioEncoder (AAC) ─► FLV ───────┴─► ffmpeg stream copy
                                                                                               ─► MP4 / MKV / WebM / GIF
```

- **Zero-copy video:** captured frames go straight to the hardware encoder. Region crop and smart zoom are a crop rectangle the encoder scales; effects and the webcam are real on-screen windows the capture records. Nothing is redrawn per frame, so 1080p60 runs at a steady 60 fps with low GPU memory.
- **Constant frame rate:** frames are emitted on an exact grid (every 16.7 ms at 60 fps) from the latest captured frame, so playback is smooth even though desktop capture delivers frames unevenly.
- **Smooth from frame one:** the encoder is configured and kept busy before recording starts, so there's no startup stutter.
- **A/V sync under load:** each audio buffer is placed by its capture timestamp. Audio from before the start or during pauses is dropped, and gaps are filled with silence.
- **Crash-safe:** raw streams are written to disk every 500 ms and muxed into the final file when you stop.

- `src/main/`: Electron main process (windows, tray, hotkeys, capture sources, file streaming, ffmpeg, library).
- `src/renderer/recorder.js`: the capture and compositing engine.
- `src/renderer/app.js`, `editor.js`: the main UI and editor.
- `src/renderer/controlbar.*`, `overlay.*`, `webcam.*`, `region.*`, `countdown.*`: the floating windows.

Built with Electron, ffmpeg-static and uiohook-napi.

## Contributing

Bug reports, ideas and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

PSR's own code is under the [MIT License](LICENSE). The installer also includes third-party software under its own licenses, including ffmpeg (GPL-3.0-or-later), which PSR runs as a separate program.
