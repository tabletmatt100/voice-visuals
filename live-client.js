// Gemini Live API WebSocket client (BidiGenerateContent) with NON_BLOCKING visual tool calling.

const WS_BASE =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

const DEFAULT_SYSTEM_INSTRUCTION = [
  "You are a concise, helpful voice tutor and explainer.",
  "Speak naturally in short, clear sentences.",
  "You have a non-blocking tool called request_visual that hands off to a separate visual generator model.",
  "Whenever a diagram, chart, math plot, geometry sketch, or interactive visual would make your explanation clearer—or when the user asks to see, draw, plot, or visualize something—call request_visual immediately with a clear, specific description.",
  "Keep talking naturally while the visual renders in parallel; do not stall or read out code.",
  "When the user asks to modify the current visual, call request_visual with update_existing=true and describe the exact change.",
].join(" ");

const VISUAL_TOOL = {
  functionDeclarations: [
    {
      name: "request_visual",
      description:
        "Ask a separate visual model to generate or update an interactive HTML/SVG/Canvas visual on the user's screen in parallel while you keep speaking.",
      behavior: "NON_BLOCKING",
      parameters: {
        type: "OBJECT",
        properties: {
          title: {
            type: "STRING",
            description: "Short 2-5 word title for the visual.",
          },
          description: {
            type: "STRING",
            description:
              "Detailed description of what to draw, plot, or animate, including labels, values, or interactive controls.",
          },
          style: {
            type: "STRING",
            enum: ["interactive", "diagram", "chart", "animation"],
            description: "Best visual format for the concept.",
          },
          update_existing: {
            type: "BOOLEAN",
            description:
              "Set true if modifying the currently displayed visual instead of creating a brand new one.",
          },
        },
        required: ["title", "description"],
      },
    },
  ],
};

export class GeminiLiveClient {
  constructor(handlers = {}) {
    this.handlers = handlers;
    this.ws = null;
    this.ready = false;
  }

  connect({ apiKey, model, voiceName = "Puck", extraInstruction = "" }) {
    return new Promise((resolve, reject) => {
      const url = `${WS_BASE}?key=${encodeURIComponent(apiKey)}`;
      this.ws = new WebSocket(url);
      this.ready = false;

      let settled = false;

      this.ws.onopen = () => {
        const modelPath = model.startsWith("models/") ? model : `models/${model}`;
        const instruction = extraInstruction
          ? `${DEFAULT_SYSTEM_INSTRUCTION} ${extraInstruction}`
          : DEFAULT_SYSTEM_INSTRUCTION;

        const setupMsg = {
          setup: {
            model: modelPath,
            generationConfig: {
              responseModalities: ["AUDIO"],
              speechConfig: {
                voiceConfig: {
                  prebuiltVoiceConfig: { voiceName },
                },
              },
            },
            systemInstruction: {
              parts: [{ text: instruction }],
            },
            tools: [VISUAL_TOOL],
            inputAudioTranscription: {},
            outputAudioTranscription: {},
          },
        };
        this.ws.send(JSON.stringify(setupMsg));
      };

      this.ws.onmessage = async (event) => {
        try {
          const text =
            event.data instanceof Blob ? await event.data.text() : event.data;
          const msg = JSON.parse(text);

          if (msg.setupComplete) {
            this.ready = true;
            if (!settled) {
              settled = true;
              resolve();
            }
            this.handlers.onReady?.();
            return;
          }

          this._handleMessage(msg);
        } catch (err) {
          this.handlers.onError?.(err);
        }
      };

      this.ws.onerror = () => {
        const err = new Error("WebSocket connection error");
        if (!settled) {
          settled = true;
          reject(err);
        }
        this.handlers.onError?.(err);
      };

      this.ws.onclose = (ev) => {
        this.ready = false;
        const reason = ev.reason || `code ${ev.code}`;
        if (!settled) {
          settled = true;
          reject(new Error(`Live API closed before setup (${reason})`));
        }
        this.handlers.onClose?.(ev);
      };
    });
  }

  _handleMessage(msg) {
    if (msg.serverContent) {
      const sc = msg.serverContent;
      if (sc.interrupted) {
        this.handlers.onInterrupted?.();
      }
      if (sc.inputTranscription?.text) {
        this.handlers.onInputTranscript?.(sc.inputTranscription.text);
      }
      if (sc.outputTranscription?.text) {
        this.handlers.onOutputTranscript?.(sc.outputTranscription.text);
      }
      if (sc.modelTurn?.parts) {
        for (const part of sc.modelTurn.parts) {
          if (part.inlineData?.data && part.inlineData.mimeType?.startsWith("audio/")) {
            this.handlers.onAudio?.(part.inlineData.data);
          }
        }
      }
      if (sc.turnComplete) {
        this.handlers.onTurnComplete?.();
      }
    }

    if (msg.toolCall?.functionCalls) {
      for (const fc of msg.toolCall.functionCalls) {
        this.handlers.onToolCall?.(fc);
      }
    }

    if (msg.toolCallCancellation?.ids) {
      this.handlers.onToolCancel?.(msg.toolCallCancellation.ids);
    }
  }

  sendAudio(base64Pcm) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.ready) return;
    this.ws.send(
      JSON.stringify({
        realtimeInput: {
          audio: {
            mimeType: "audio/pcm;rate=16000",
            data: base64Pcm,
          },
        },
      })
    );
  }

  sendText(text) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.ready) return;
    this.ws.send(
      JSON.stringify({
        clientContent: {
          turns: [{ role: "user", parts: [{ text }] }],
          turnComplete: true,
        },
      })
    );
  }

  sendToolResponse(id, name, output, scheduling = "SILENT") {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.ready) return;
    this.ws.send(
      JSON.stringify({
        toolResponse: {
          functionResponses: [
            {
              id,
              name,
              response: {
                output,
                scheduling,
              },
            },
          ],
        },
      })
    );
  }

  disconnect() {
    this.ready = false;
    if (this.ws) {
      try {
        this.ws.close(1000, "client disconnect");
      } catch {}
      this.ws = null;
    }
  }
}
