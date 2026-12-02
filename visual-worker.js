// Separate Gemini model worker that generates self-contained HTML/SVG/Canvas visuals in parallel.

const REST_BASE =
  "https://generativelanguage.googleapis.com/v1beta/models";

const VISUAL_SYSTEM_PROMPT = `You generate compact, self-contained interactive HTML visuals for a live voice conversation.

Rules:
- Output ONLY valid HTML (a complete <!DOCTYPE html> document with inline <style> and <script>). No markdown fences, no commentary.
- Design for crisp light/E-ink readability: white background (#ffffff), soft gray surfaces (#f4f4f4, #eaeaea), subtle borders (#d4d4d4), dark ink text (#111111), muted labels (#555555). Avoid heavy black boxes or drop shadows.
- Make it fit cleanly inside a responsive container (100% width, height 100vh with overflow:hidden or minimal scroll, works well from 340px mobile up to desktop).
- Use clean SVG or Canvas graphics with clear, legible labels.
- Prefer interactive sliders/buttons or one smooth continuous in-place animation (not multi-slide slideshows).
- Zero external network dependencies (no CDN scripts or remote images). Everything must work offline in a sandboxed iframe.`;

function extractHtml(raw) {
  let text = (raw || "").trim();
  const fenceMatch = text.match(/```(?:html)?\s*([\s\S]*?)```/i);
  if (fenceMatch) {
    text = fenceMatch[1].trim();
  }
  if (!text.toLowerCase().includes("<html") && !text.toLowerCase().includes("<!doctype")) {
    return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
  body { margin: 0; padding: 14px; font-family: system-ui, sans-serif; background: #fff; color: #111; }
</style>
</head>
<body>${text}</body>
</html>`;
  }
  return text;
}

export async function generateVisual({
  apiKey,
  model,
  title,
  description,
  style = "interactive",
  transcriptContext = "",
  previousHtml = "",
  signal,
}) {
  const startedAt = performance.now();
  const cleanModel = model.replace(/^models\//, "");
  const url = `${REST_BASE}/${encodeURIComponent(cleanModel)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const promptParts = [
    `Title: ${title}`,
    `Style: ${style}`,
    `Request: ${description}`,
  ];

  if (transcriptContext) {
    promptParts.push(`Recent conversation context:\n${transcriptContext}`);
  }

  if (previousHtml) {
    promptParts.push(
      `Modify the existing visual below according to the request while keeping what still works:\n${previousHtml}`
    );
  }

  const body = {
    systemInstruction: {
      parts: [{ text: VISUAL_SYSTEM_PROMPT }],
    },
    contents: [
      {
        role: "user",
        parts: [{ text: promptParts.join("\n\n") }],
      },
    ],
    generationConfig: {
      temperature: 0.4,
    },
  };

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Visual model HTTP ${res.status}: ${errText.slice(0, 200)}`);
  }

  const data = await res.json();
  const parts = data.candidates?.[0]?.content?.parts || [];
  const rawText = parts.map((p) => p.text || "").join("\n");
  if (!rawText.trim()) {
    throw new Error("Visual model returned empty content");
  }

  return {
    html: extractHtml(rawText),
    elapsedMs: Math.round(performance.now() - startedAt),
  };
}
