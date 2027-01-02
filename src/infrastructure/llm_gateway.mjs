// src/infrastructure/llm_gateway.mjs - OpenAI-compatible chat completion gateway (no UI imports).
// Never throws; never echoes the API key or stack traces in returned errors.

export const redact = (text, secret) => {
  let s = String(text ?? '');
  if (secret) s = s.split(String(secret)).join('[redacted]');
  return s.replace(/(?:Bearer\s+\S+|sk-[A-Za-z0-9_-]{6,})/gi, (m) => (
    m.toLowerCase().startsWith('bearer ') ? 'Bearer [redacted]' : 'sk-***'
  )).slice(0, 300);
};

export async function callStructuredLlm({
  baseUrl,
  apiKey,
  model,
  messages,
  maxTokens = 900,
  temperature = 0.8,
  timeoutMs = 25000,
  extraHeaders = {},
  fetchImpl = fetch,
} = {}) {
  const started = Date.now();
  const fail = (status, errorCode, errorMessage) => ({
    ok: false,
    status,
    content: '',
    latencyMs: Date.now() - started,
    errorCode,
    errorMessage: redact(errorMessage, apiKey),
  });
  if (!baseUrl || typeof baseUrl !== 'string') return fail(0, 'NO_BASE_URL', 'baseUrl required');
  if (!apiKey) return fail(0, 'NO_API_KEY', 'apiKey required');
  if (!Array.isArray(messages) || messages.length === 0) return fail(0, 'NO_MESSAGES', 'messages required');
  try {
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}`, ...extraHeaders };
    const base = baseUrl.trim().replace(/\/+$/, '');
    const endpoint = base.endsWith('/v1') ? base : `${base}/v1`;
    const res = await fetchImpl(`${endpoint}/chat/completions`, {
      method: 'POST', redirect: 'error',
      headers,
      body: JSON.stringify({ model, messages, max_tokens: maxTokens, temperature }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return fail(res.status, `HTTP_${res.status}`, `upstream status ${res.status}`);
    const json = await res.json();
    const content = String(json?.choices?.[0]?.message?.content ?? '').trim();
    if (!content) return fail(res.status, 'EMPTY_CONTENT', 'upstream returned empty content');
    return { ok: true, status: res.status, content, latencyMs: Date.now() - started, errorCode: '', errorMessage: '' };
  } catch (err) {
    const name = String(err?.name || '');
    if (name === 'TimeoutError' || name === 'AbortError') return fail(0, 'TIMEOUT', `timeout after ${timeoutMs}ms`);
    return fail(0, 'NETWORK_ERROR', err?.message || 'request failed');
  }
}
