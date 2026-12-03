import { AudioCapture, AudioPlayer } from "./audio.js";
import { GeminiLiveClient } from "./live-client.js";
import { generateVisual } from "./visual-worker.js";

const STORAGE_KEY = "voice_visuals_settings_v1";

const DEFAULT_SETTINGS = {
  apiKey: "",
  liveModel: "gemini-4-live",
  visualModel: "gemini-3.8-flash",
  voiceName: "Puck",
};

const els = {
  statusPill: document.getElementById("statusPill"),
  statusText: document.getElementById("statusText"),
  muteBtn: document.getElementById("muteBtn"),
  clearBtn: document.getElementById("clearBtn"),
  settingsBtn: document.getElementById("settingsBtn"),
  stage: document.getElementById("stage"),
  visualFrame: document.getElementById("visualFrame"),
  drawingBadge: document.getElementById("drawingBadge"),
  visualMeta: document.getElementById("visualMeta"),
  prevVisualBtn: document.getElementById("prevVisualBtn"),
  nextVisualBtn: document.getElementById("nextVisualBtn"),
  navCount: document.getElementById("navCount"),
  transcriptBox: document.getElementById("transcriptBox"),
  micBtn: document.getElementById("micBtn"),
  micLabel: document.getElementById("micLabel"),
  promptForm: document.getElementById("promptForm"),
  promptInput: document.getElementById("promptInput"),
  settingsModal: document.getElementById("settingsModal"),
  closeSettingsBtn: document.getElementById("closeSettingsBtn"),
  cancelSettingsBtn: document.getElementById("cancelSettingsBtn"),
  saveSettingsBtn: document.getElementById("saveSettingsBtn"),
  apiKeyInput: document.getElementById("apiKeyInput"),
  liveModelInput: document.getElementById("liveModelInput"),
  visualModelInput: document.getElementById("visualModelInput"),
  voiceSelect: document.getElementById("voiceSelect"),
};

const state = {
  settings: loadSettings(),
  connected: false,
  muted: false,
  speaking: false,
  drawingCount: 0,
  visuals: [],
  visualIndex: -1,
  transcript: [],
  activeVisualJobs: new Map(), // callId -> AbortController
};

let liveClient = null;
let audioCapture = null;
let audioPlayer = null;

function loadSettings() {
  let settings = { ...DEFAULT_SETTINGS };
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      settings = { ...settings, ...JSON.parse(raw) };
      // Upgrade old 2.5 defaults automatically while keeping saved API key.
      let upgraded = false;
      if (settings.liveModel?.startsWith("gemini-2.5-")) {
        settings.liveModel = DEFAULT_SETTINGS.liveModel;
        upgraded = true;
      }
      if (settings.visualModel?.startsWith("gemini-2.5-")) {
        settings.visualModel = DEFAULT_SETTINGS.visualModel;
        upgraded = true;
      }
      if (upgraded) {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
      }
    }
  } catch {}

  // Support one-time setup via URL fragment (#key=...) which never leaves the browser.
  const hash = window.location.hash.replace(/^#/, "");
  if (hash) {
    const params = new URLSearchParams(hash);
    const hashKey = params.get("key")?.trim();
    if (hashKey) {
      settings.apiKey = hashKey;
      localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
      history.replaceState(null, "", window.location.pathname + window.location.search);
    }
  }
  return settings;
}

function saveSettings(next) {
  state.settings = { ...DEFAULT_SETTINGS, ...next };
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state.settings));
}

function updateStatus() {
  let mode = "idle";
  let label = "Idle";
  if (state.connected) {
    if (state.speaking) {
      mode = "speaking";
      label = state.drawingCount > 0 ? "Speaking + Drawing" : "Speaking";
    } else if (state.muted) {
      mode = "idle";
      label = state.drawingCount > 0 ? "Muted + Drawing" : "Muted";
    } else {
      mode = "listening";
      label = state.drawingCount > 0 ? "Listening + Drawing" : "Listening";
    }
  } else if (state.drawingCount > 0) {
    mode = "drawing";
    label = "Drawing";
  }
  els.statusPill.dataset.state = mode;
  els.statusText.textContent = label;
  els.drawingBadge.classList.toggle("visible", state.drawingCount > 0);
}

function appendTranscript(role, text, { merge = false, isEvent = false } = {}) {
  const clean = (text || "").trim();
  if (!clean) return;

  if (merge && state.transcript.length > 0) {
    const last = state.transcript[state.transcript.length - 1];
    if (last.role === role && !last.final && !isEvent) {
      last.text = `${last.text} ${clean}`.replace(/\s+/g, " ").trim();
      renderTranscript();
      return;
    }
  }

  state.transcript.push({ role, text: clean, final: false, isEvent });
  if (state.transcript.length > 40) {
    state.transcript.shift();
  }
  renderTranscript();
}

function finalizeTranscript() {
  for (const item of state.transcript) {
    item.final = true;
  }
}

function renderTranscript() {
  if (!state.transcript.length) {
    els.transcriptBox.classList.add("empty");
    els.transcriptBox.textContent =
      "Transcript will appear here. Tip: you can also type a prompt below to test visuals directly.";
    return;
  }
  els.transcriptBox.classList.remove("empty");
  els.transcriptBox.innerHTML = "";
  for (const entry of state.transcript) {
    const div = document.createElement("div");
    div.className = entry.isEvent ? "t-line visual-event" : "t-line";
    if (!entry.isEvent) {
      const roleSpan = document.createElement("span");
      roleSpan.className = "t-role";
      roleSpan.textContent = entry.role;
      div.appendChild(roleSpan);
    }
    div.appendChild(document.createTextNode(entry.text));
    els.transcriptBox.appendChild(div);
  }
  els.transcriptBox.scrollTop = els.transcriptBox.scrollHeight;
}

function getRecentTranscriptText() {
  return state.transcript
    .filter((t) => !t.isEvent)
    .slice(-6)
    .map((t) => `${t.role}: ${t.text}`)
    .join("\n");
}

function renderVisualAt(index) {
  if (index < 0 || index >= state.visuals.length) {
    els.stage.classList.remove("has-visual");
    els.visualFrame.removeAttribute("srcdoc");
    els.visualMeta.textContent = "No visuals yet";
    els.navCount.textContent = "0 / 0";
    els.prevVisualBtn.disabled = true;
    els.nextVisualBtn.disabled = true;
    return;
  }

  state.visualIndex = index;
  const v = state.visuals[index];
  els.stage.classList.add("has-visual");
  els.visualFrame.srcdoc = v.html;

  const secs = (v.elapsedMs / 1000).toFixed(1);
  els.visualMeta.innerHTML = "";
  const strong = document.createElement("strong");
  strong.textContent = v.title;
  els.visualMeta.appendChild(strong);
  els.visualMeta.appendChild(
    document.createTextNode(` · ${v.model} · ${secs}s`)
  );

  els.navCount.textContent = `${index + 1} / ${state.visuals.length}`;
  els.prevVisualBtn.disabled = index <= 0;
  els.nextVisualBtn.disabled = index >= state.visuals.length - 1;
}

async function runVisualJob({ callId, name, title, description, style, updateExisting }) {
  const controller = new AbortController();
  if (callId) {
    state.activeVisualJobs.set(callId, controller);
  }
  state.drawingCount++;
  updateStatus();
  appendTranscript("system", `Drawing visual: ${title}`, { isEvent: true });

  const previousHtml =
    updateExisting && state.visualIndex >= 0
      ? state.visuals[state.visualIndex]?.html || ""
      : "";

  try {
    const { html, elapsedMs } = await generateVisual({
      apiKey: state.settings.apiKey,
      model: state.settings.visualModel,
      title,
      description,
      style,
      transcriptContext: getRecentTranscriptText(),
      previousHtml,
      signal: controller.signal,
    });

    state.visuals.push({
      title,
      description,
      html,
      elapsedMs,
      model: state.settings.visualModel,
    });
    renderVisualAt(state.visuals.length - 1);

    if (callId && liveClient?.ready) {
      liveClient.sendToolResponse(
        callId,
        name,
        { status: "displayed", title, elapsed_ms: elapsedMs },
        "SILENT"
      );
    }
  } catch (err) {
    if (err.name === "AbortError") {
      appendTranscript("system", `Cancelled visual: ${title}`, { isEvent: true });
    } else {
      appendTranscript("system", `Visual error: ${err.message}`, { isEvent: true });
      if (callId && liveClient?.ready) {
        liveClient.sendToolResponse(
          callId,
          name,
          { status: "error", message: err.message },
          "SILENT"
        );
      }
    }
  } finally {
    if (callId) {
      state.activeVisualJobs.delete(callId);
    }
    state.drawingCount = Math.max(0, state.drawingCount - 1);
    updateStatus();
  }
}

async function startSession() {
  if (!state.settings.apiKey) {
    openSettings();
    return;
  }

  els.micBtn.disabled = true;
  els.micLabel.textContent = "Connecting...";

  audioPlayer = new AudioPlayer({
    onPlaybackState: (playing) => {
      state.speaking = playing;
      updateStatus();
    },
  });
  audioPlayer.ensureContext();

  liveClient = new GeminiLiveClient({
    onAudio: (base64) => audioPlayer?.enqueue(base64),
    onInterrupted: () => {
      audioPlayer?.interrupt();
      finalizeTranscript();
    },
    onInputTranscript: (text) => appendTranscript("you", text, { merge: true }),
    onOutputTranscript: (text) => appendTranscript("gemini", text, { merge: true }),
    onTurnComplete: () => finalizeTranscript(),
    onToolCall: (fc) => {
      if (fc.name !== "request_visual") return;
      const args = fc.args || {};
      runVisualJob({
        callId: fc.id,
        name: fc.name,
        title: args.title || "Visual",
        description: args.description || "",
        style: args.style || "interactive",
        updateExisting: Boolean(args.update_existing),
      });
    },
    onToolCancel: (ids) => {
      for (const id of ids) {
        const ctrl = state.activeVisualJobs.get(id);
        if (ctrl) ctrl.abort();
      }
    },
    onError: (err) => {
      appendTranscript("system", `Live error: ${err.message}`, { isEvent: true });
    },
    onClose: () => {
      if (state.connected) {
        stopSession();
      }
    },
  });

  try {
    await liveClient.connect({
      apiKey: state.settings.apiKey,
      model: state.settings.liveModel,
      voiceName: state.settings.voiceName,
    });

    audioCapture = new AudioCapture({
      onChunk: (base64) => liveClient?.sendAudio(base64),
    });
    await audioCapture.start();

    state.connected = true;
    state.muted = false;
    els.micBtn.classList.add("live");
    els.micLabel.textContent = "Stop";
    els.muteBtn.disabled = false;
    els.muteBtn.classList.remove("active");
    appendTranscript("system", "Voice session started.", { isEvent: true });
    updateStatus();
  } catch (err) {
    appendTranscript("system", `Could not start: ${err.message}`, { isEvent: true });
    stopSession();
  } finally {
    els.micBtn.disabled = false;
  }
}

function stopSession() {
  state.connected = false;
  state.speaking = false;
  state.muted = false;

  if (audioCapture) {
    audioCapture.stop();
    audioCapture = null;
  }
  if (audioPlayer) {
    audioPlayer.close();
    audioPlayer = null;
  }
  if (liveClient) {
    liveClient.disconnect();
    liveClient = null;
  }

  els.micBtn.classList.remove("live");
  els.micLabel.textContent = "Talk";
  els.muteBtn.disabled = true;
  els.muteBtn.classList.remove("active");
  updateStatus();
}

function openSettings() {
  els.apiKeyInput.value = state.settings.apiKey;
  els.liveModelInput.value = state.settings.liveModel;
  els.visualModelInput.value = state.settings.visualModel;
  els.voiceSelect.value = state.settings.voiceName;
  els.settingsModal.classList.add("open");
}

function closeSettings() {
  els.settingsModal.classList.remove("open");
}

// Event listeners
els.micBtn.addEventListener("click", () => {
  if (state.connected) {
    stopSession();
  } else {
    startSession();
  }
});

els.muteBtn.addEventListener("click", () => {
  if (!audioCapture) return;
  state.muted = !state.muted;
  audioCapture.setMuted(state.muted);
  els.muteBtn.classList.toggle("active", state.muted);
  updateStatus();
});

els.clearBtn.addEventListener("click", () => {
  for (const ctrl of state.activeVisualJobs.values()) ctrl.abort();
  state.activeVisualJobs.clear();
  state.visuals = [];
  state.visualIndex = -1;
  state.transcript = [];
  renderVisualAt(-1);
  renderTranscript();
});

els.prevVisualBtn.addEventListener("click", () => {
  if (state.visualIndex > 0) renderVisualAt(state.visualIndex - 1);
});

els.nextVisualBtn.addEventListener("click", () => {
  if (state.visualIndex < state.visuals.length - 1) {
    renderVisualAt(state.visualIndex + 1);
  }
});

els.promptForm.addEventListener("submit", (e) => {
  e.preventDefault();
  const text = els.promptInput.value.trim();
  if (!text) return;
  if (!state.settings.apiKey) {
    openSettings();
    return;
  }
  els.promptInput.value = "";

  if (state.connected && liveClient?.ready) {
    finalizeTranscript();
    appendTranscript("you", text);
    liveClient.sendText(text);
  } else {
    // Offline/direct test mode for the parallel visual model
    appendTranscript("you", text);
    runVisualJob({
      callId: null,
      name: "request_visual",
      title: text.slice(0, 36),
      description: text,
      style: "interactive",
      updateExisting: false,
    });
  }
});

els.settingsBtn.addEventListener("click", openSettings);
els.closeSettingsBtn.addEventListener("click", closeSettings);
els.cancelSettingsBtn.addEventListener("click", closeSettings);
els.settingsModal.addEventListener("click", (e) => {
  if (e.target === els.settingsModal) closeSettings();
});

els.saveSettingsBtn.addEventListener("click", () => {
  saveSettings({
    apiKey: els.apiKeyInput.value.trim(),
    liveModel: els.liveModelInput.value.trim() || DEFAULT_SETTINGS.liveModel,
    visualModel: els.visualModelInput.value.trim() || DEFAULT_SETTINGS.visualModel,
    voiceName: els.voiceSelect.value || DEFAULT_SETTINGS.voiceName,
  });
  closeSettings();
});

// Initial render
renderVisualAt(-1);
renderTranscript();
updateStatus();
