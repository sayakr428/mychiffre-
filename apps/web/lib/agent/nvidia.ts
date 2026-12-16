import "server-only";

/**
 * NVIDIA-hosted chat models used by Vita (the agent route) and by smaller jobs such as
 * suggesting categories for bank transactions. One place for the model list, retries and fallback.
 */

const NVIDIA_CHAT_URL = "https://integrate.api.nvidia.com/v1/chat/completions";
// Measured 2026-11-29: super-vl-120b answers tool calls in <1s; lightning-30b hangs (>40s, no reply)
// whenever tools are in the request. Speeds on NVIDIA's hosted endpoints shift over time, so re-measure
// before swapping these.
const MODEL = process.env.NVIDIA_AGENT_MODEL || "nvidia/nemotron-3.5-super-vl-120b-a12b";
// Tried in order when the main model is down or overloaded (NVIDIA's hosted endpoints return
// intermittent 503s, e.g. "content safety screening is temporarily unavailable").
const FALLBACK_MODELS = (process.env.NVIDIA_AGENT_FALLBACK_MODELS || "nvidia/nemotron-3.5-lightning-30b-a3b")
  .split(",")
  .map((m) => m.trim())
  .filter((m) => m && m !== MODEL);
const MODELS = [MODEL, ...FALLBACK_MODELS];

/** Statuses worth retrying or falling back on — the provider's fault, not the request's. */
const TRANSIENT = new Set([408, 429, 500, 502, 503, 504]);

export type ModelResult =
  | { ok: true; payload: { choices?: { message?: { content?: unknown; tool_calls?: unknown } }[] }; modelIndex: number }
  | { ok: false; status: number; error: string };

/**
 * Calls the chat model starting at MODELS[startIndex]: each model gets one quick retry on a
 * transient failure, then the next model in the list is tried.
 */
export async function callModel(apiKey: string, startIndex: number, body: Record<string, unknown>): Promise<ModelResult> {
  let lastError = "The AI service is unavailable right now. Try again in a moment.";
  let lastStatus = 502;
  for (let i = startIndex; i < MODELS.length; i++) {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, 800));
      try {
        const res = await fetch(NVIDIA_CHAT_URL, {
          method: "POST",
          headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
          // Nemotron reasons before answering by default; for UI steps and tool calls that only adds
          // latency (seconds per step), so it's switched off.
          body: JSON.stringify({ ...body, model: MODELS[i], chat_template_kwargs: { enable_thinking: false } }),
          // A healthy model answers a step in a few seconds; a hung one never does, so fail over fast.
          signal: AbortSignal.timeout(15_000),
        });
        if (res.ok) return { ok: true, payload: await res.json(), modelIndex: i };
        const text = await res.text().catch(() => "");
        console.warn(`[agent] ${MODELS[i]} returned ${res.status}: ${text.slice(0, 160)}`);
        lastError = `The model request failed (${res.status}). ${text.slice(0, 200)}`;
        lastStatus = 502;
        if (!TRANSIENT.has(res.status)) break; // e.g. 404 for a retired model: no point retrying it
      } catch {
        console.warn(`[agent] ${MODELS[i]} timed out`);
        lastError = "The model took too long to respond. Try again.";
        lastStatus = 504;
        break; // a timeout already cost enough; move straight to the next model
      }
    }
  }
  return { ok: false, status: lastStatus, error: lastError };
}
