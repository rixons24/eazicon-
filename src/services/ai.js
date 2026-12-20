// The one place that decides which AI answers guests. Change provider with
// environment variables only:
//
//   AI_PROVIDER         groq (default) | gemini | openai | xai | openrouter | custom
//   AI_API_KEY          key for that provider (Groq also accepts GROQ_API_KEY)
//   AI_MODEL            model name at that provider (required unless groq)
//   AI_TRANSLATE_MODEL  optional, defaults to AI_MODEL
//   AI_BASE_URL         only for custom: any OpenAI-compatible API
//
// Voice transcription is separate and stays on Groq Whisper (see groq.js).

const BASE_URLS = {
  groq: 'https://api.groq.com/openai/v1',
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai',
  openai: 'https://api.openai.com/v1',
  xai: 'https://api.x.ai/v1',
  openrouter: 'https://openrouter.ai/api/v1',
};

function config(env = process.env) {
  const provider = (env.AI_PROVIDER || 'groq').trim().toLowerCase();
  const isGroq = provider === 'groq';
  const baseUrl = (provider === 'custom' ? env.AI_BASE_URL : BASE_URLS[provider]) || '';
  if (!baseUrl) {
    throw new Error(provider === 'custom' ? 'AI_BASE_URL missing from env' : `Unknown AI_PROVIDER "${provider}"`);
  }
  const apiKey = env.AI_API_KEY || (isGroq ? env.GROQ_API_KEY : '');
  if (!apiKey) throw new Error('AI_API_KEY missing from env');
  const model = env.AI_MODEL || (isGroq ? env.GROQ_LLM_MODEL || 'openai/gpt-oss-20b' : '');
  if (!model) throw new Error(`AI_MODEL missing from env (required for ${provider})`);
  const translateModel = env.AI_TRANSLATE_MODEL || env.AI_MODEL
    || (isGroq ? env.GROQ_TRANSLATE_MODEL || 'openai/gpt-oss-120b' : model);
  return { provider, baseUrl: baseUrl.replace(/\/+$/, ''), apiKey, model, translateModel };
}

async function chatCompletion({ system, user, temperature = 0.3, purpose }) {
  const c = config();
  const send = (extra) => fetch(`${c.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${c.apiKey}` },
    body: JSON.stringify({
      model: purpose === 'translate' ? c.translateModel : c.model,
      messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
      ...extra,
    }),
    signal: AbortSignal.timeout(20000),
  });

  let res = await send({ temperature });
  if (!res.ok) {
    let text = await res.text();
    // Some models only accept their default temperature.
    if (res.status === 400 && /temperature/i.test(text)) {
      res = await send({});
      if (!res.ok) text = await res.text();
    }
    if (!res.ok) throw new Error(`AI request failed (${c.provider}): ${res.status} ${text}`);
  }
  const content = (await res.json())?.choices?.[0]?.message?.content;
  if (!content) throw new Error(`AI returned an empty reply (${c.provider})`);
  return content.trim();
}

module.exports = { config, chatCompletion };
