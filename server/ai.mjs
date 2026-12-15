// All AI calls run here, on the server. The browser never holds a model key.
// Default: Gemini on Vertex AI in agent-platform-v1, authorised by the Cloud
// Run service account (no API key). Claude or OpenAI are used only when their
// keys are present in Secret Manager (CLAUDE_API_KEY / OPENAI_API_KEY).
import express from 'express';

const PROJECT = () => process.env.VERTEX_PROJECT || process.env.FIREBASE_PROJECT_ID || process.env.GOOGLE_CLOUD_PROJECT || '';
const CHAT_MODEL = () => process.env.VERTEX_MODEL || 'gemini-3-flash-preview';
const CHAT_LOCATION = () => process.env.VERTEX_LOCATION || 'global';
const EMBED_MODEL = () => process.env.VERTEX_EMBED_MODEL || 'gemini-embedding-001';
const EMBED_LOCATION = () => process.env.VERTEX_EMBED_LOCATION || 'us-central1';
export const EMBED_DIMENSIONS = 1536;

// Access token for Vertex from the metadata server (Cloud Run), or
// GCP_ACCESS_TOKEN when running locally.
let cachedToken = null;
export async function accessToken(fetchImpl = fetch) {
  if (process.env.GCP_ACCESS_TOKEN) return process.env.GCP_ACCESS_TOKEN;
  if (cachedToken && cachedToken.expires > Date.now() + 60_000) return cachedToken.value;
  const r = await fetchImpl(
    'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
    { headers: { 'Metadata-Flavor': 'Google' } }
  );
  if (!r.ok) throw new Error(`Metadata token request failed (${r.status})`);
  const j = await r.json();
  cachedToken = { value: j.access_token, expires: Date.now() + (j.expires_in || 300) * 1000 };
  return cachedToken.value;
}

function vertexHost(location) {
  return location === 'global' ? 'aiplatform.googleapis.com' : `${location}-aiplatform.googleapis.com`;
}

function splitSystem(messages, system) {
  const sys = [system || '', ...messages.filter(m => m.role === 'system').map(m => m.content || '')]
    .filter(Boolean)
    .join('\n\n');
  const rest = messages.filter(m => m.role !== 'system');
  return { sys, rest };
}

async function errorText(r) {
  const t = await r.text().catch(() => '');
  return t.slice(0, 300);
}

// ---- Gemini on Vertex ------------------------------------------------------
export async function geminiGenerate({ system, messages, maxTokens = 2000, temperature = 0.7, json = false }, fetchImpl = fetch) {
  const { sys, rest } = splitSystem(messages, system);
  const contents = rest.map(m => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: String(m.content ?? '') }],
  }));
  if (contents.length === 0) contents.push({ role: 'user', parts: [{ text: 'Hello' }] });
  const generationConfig = {
    temperature,
    // Gemini 3 spends some output budget thinking, so leave room for the answer.
    maxOutputTokens: Math.min(65536, Math.max(256, Number(maxTokens) || 2000) + 2048),
    thinkingConfig: { thinkingLevel: 'LOW' },
  };
  if (json) generationConfig.responseMimeType = 'application/json';
  const body = { contents, generationConfig };
  if (sys) body.systemInstruction = { parts: [{ text: sys }] };

  const url = `https://${vertexHost(CHAT_LOCATION())}/v1/projects/${PROJECT()}/locations/${CHAT_LOCATION()}/publishers/google/models/${CHAT_MODEL()}:generateContent`;
  const call = async b =>
    fetchImpl(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${await accessToken(fetchImpl)}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(b),
    });
  let r = await call(body);
  if (r.status === 400) {
    // Older models reject thinkingConfig; try once without it.
    const { thinkingConfig, ...plain } = generationConfig;
    r = await call({ ...body, generationConfig: plain });
  }
  if (!r.ok) throw new Error(`Gemini request failed (${r.status}): ${await errorText(r)}`);
  const data = await r.json();
  const parts = data.candidates?.[0]?.content?.parts || [];
  const text = parts.filter(p => !p.thought).map(p => p.text || '').join('');
  const u = data.usageMetadata || {};
  return {
    text,
    usage: {
      prompt_tokens: u.promptTokenCount || 0,
      completion_tokens: (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0),
      total_tokens: u.totalTokenCount || 0,
    },
    provider: 'gemini',
  };
}

// ---- Optional providers (only with keys in Secret Manager) -----------------
async function claudeGenerate({ system, messages, maxTokens = 2000, temperature = 0.7, model }, fetchImpl = fetch) {
  const { sys, rest } = splitSystem(messages, system);
  const r = await fetchImpl('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': process.env.CLAUDE_API_KEY,
      'anthropic-version': '2023-06-01',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: model || process.env.CLAUDE_MODEL || 'claude-sonnet-5-5',
      max_tokens: Number(maxTokens) || 2000,
      temperature,
      ...(sys ? { system: sys } : {}),
      messages: rest.map(m => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: String(m.content ?? '') })),
    }),
  });
  if (!r.ok) throw new Error(`Claude request failed (${r.status}): ${await errorText(r)}`);
  const d = await r.json();
  const text = (d.content || []).filter(c => c.type === 'text').map(c => c.text).join('');
  const inT = d.usage?.input_tokens || 0;
  const outT = d.usage?.output_tokens || 0;
  return { text, usage: { prompt_tokens: inT, completion_tokens: outT, total_tokens: inT + outT }, provider: 'claude' };
}

async function openaiGenerate({ system, messages, maxTokens = 2000, temperature = 0.7, model }, fetchImpl = fetch) {
  const { sys, rest } = splitSystem(messages, system);
  const r = await fetchImpl('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: model || process.env.OPENAI_MODEL || 'gpt-4o-mini',
      max_completion_tokens: Number(maxTokens) || 2000,
      temperature,
      messages: [...(sys ? [{ role: 'system', content: sys }] : []), ...rest.map(m => ({ role: m.role, content: String(m.content ?? '') }))],
    }),
  });
  if (!r.ok) throw new Error(`OpenAI request failed (${r.status}): ${await errorText(r)}`);
  const d = await r.json();
  return {
    text: d.choices?.[0]?.message?.content || '',
    usage: d.usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    provider: 'openai',
  };
}

// Pick the provider for a request. The app names services and models from
// the old setup (bedrock/Nova, chatgpt, claude, gemini, deepseek); anything
// without a configured key goes to Gemini on Vertex.
export function chooseProvider(service) {
  if (service === 'claude' && process.env.CLAUDE_API_KEY) return 'claude';
  if (service === 'chatgpt' && process.env.OPENAI_API_KEY) return 'openai';
  return 'gemini';
}

export async function generate(args, { service, fetchImpl = fetch } = {}) {
  const provider = chooseProvider(service);
  if (provider === 'claude') return claudeGenerate(args, fetchImpl);
  if (provider === 'openai') return openaiGenerate(args, fetchImpl);
  return geminiGenerate(args, fetchImpl);
}

// ---- Embeddings ------------------------------------------------------------
export async function embed(texts, { taskType = 'RETRIEVAL_DOCUMENT', fetchImpl = fetch } = {}) {
  const url = `https://${vertexHost(EMBED_LOCATION())}/v1/projects/${PROJECT()}/locations/${EMBED_LOCATION()}/publishers/google/models/${EMBED_MODEL()}:predict`;
  const one = async text => {
    const r = await fetchImpl(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${await accessToken(fetchImpl)}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        instances: [{ content: String(text).slice(0, 8000), task_type: taskType }],
        parameters: { outputDimensionality: EMBED_DIMENSIONS },
      }),
    });
    if (!r.ok) throw new Error(`Embedding request failed (${r.status}): ${await errorText(r)}`);
    const d = await r.json();
    const values = d.predictions?.[0]?.embeddings?.values;
    if (!Array.isArray(values)) throw new Error('Embedding response had no values');
    return values;
  };
  const out = new Array(texts.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(4, texts.length) }, async () => {
    while (next < texts.length) {
      const i = next++;
      out[i] = await one(texts[i]);
    }
  });
  await Promise.all(workers);
  return out;
}

// ---- Routes ----------------------------------------------------------------
export function createAiRouter({ generateImpl = generate, embedImpl = embed } = {}) {
  const router = express.Router();

  // Same request and response shape the app used with the old /api/generate.
  router.post('/generate', async (req, res) => {
    const { service, model, messages, options = {} } = req.body || {};
    if (!Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ error: 'Missing required field: messages' });
    }
    if (JSON.stringify(messages).length > 400_000) {
      return res.status(413).json({ error: 'Conversation is too long' });
    }
    try {
      const out = await generateImpl(
        {
          messages: messages.map(m => ({ role: String(m.role || 'user'), content: String(m.content ?? '') })),
          maxTokens: Math.min(Number(options.maxTokens) || 2000, 8192),
          temperature: typeof options.temperature === 'number' ? options.temperature : 0.7,
          model: chooseProvider(service) === 'gemini' ? undefined : model,
        },
        { service }
      );
      res.json({ content: out.text, usage: out.usage, provider: out.provider });
    } catch (err) {
      console.error('AI call failed', err.message);
      res.status(502).json({ error: 'AI service temporarily unavailable', details: 'The model call failed' });
    }
  });

  // Embeddings: { texts: string[] } -> { embeddings: number[][] } (1536 dims)
  router.post('/embed', async (req, res) => {
    const { texts, taskType } = req.body || {};
    if (!Array.isArray(texts) || texts.length === 0 || texts.length > 100 || !texts.every(t => typeof t === 'string')) {
      return res.status(400).json({ error: 'Send texts: 1 to 100 strings' });
    }
    const type = taskType === 'RETRIEVAL_QUERY' ? 'RETRIEVAL_QUERY' : 'RETRIEVAL_DOCUMENT';
    try {
      res.json({ embeddings: await embedImpl(texts, { taskType: type }), dimensions: EMBED_DIMENSIONS });
    } catch (err) {
      console.error('Embedding failed', err.message);
      res.status(502).json({ error: 'Embedding service temporarily unavailable' });
    }
  });

  return router;
}
