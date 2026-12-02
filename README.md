# Voice Visuals

A browser-only prototype for generating live interactive visuals during a Gemini voice conversation without slowing down audio.

## How it works

Two Gemini models run in parallel:

1. **Voice model (Gemini Live API over WebSocket):** Streams 16 kHz PCM microphone audio in and 24 kHz PCM speech out. It has a single `NON_BLOCKING` tool, `request_visual(title, description, style, update_existing)`, so it only emits a short description and keeps talking.
2. **Visual model (Gemini REST `generateContent`):** Runs in parallel using that description plus recent transcript context to generate a self-contained HTML/SVG/Canvas visual, then renders it in a sandboxed iframe and silently notifies the Live session (`scheduling: "SILENT"`).

## Files

- `index.html` / `styles.css` — E-ink-friendly responsive UI
- `audio.js` — 16 kHz PCM mic capture (`AudioWorklet` + fallback) and 24 kHz PCM playback with barge-in interruption
- `live-client.js` — Gemini Live API (`BidiGenerateContent`) WebSocket client with `NON_BLOCKING` tool calls and transcripts
- `visual-worker.js` — Parallel visual generator calling a separate Gemini model
- `app.js` — Session orchestration, visual history, and `localStorage` settings

## Usage

Open the deployed GitHub Pages URL (HTTPS is required for microphone access), click the gear icon, and enter your Gemini API key. Your key is stored only in `localStorage`.

You can also type a prompt in the bottom bar without starting a voice session to test the visual model directly.
