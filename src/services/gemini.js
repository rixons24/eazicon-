// Google Gemini API client — used as an optional translation backend when
// TRANSLATION_PROVIDER=gemini. Gemini's training data and multilingual
// tuning tends to handle Swahili and other African languages more reliably
// than Groq's currently hosted open-weight models.
//
// Get an API key: aistudio.google.com/apikey (free tier available)

const { markerRule } = require('./clock');
const { styleRule } = require('./languageStyle');

const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';

const TIMEOUT_MS = 6000; // a guest is waiting; translate.js falls back after this

function requireKey() {
  if (!process.env.GEMINI_API_KEY) throw new Error('GEMINI_API_KEY missing from env');
  return process.env.GEMINI_API_KEY;
}

async function translate(text, targetLang, languageNames) {
  const targetName = languageNames[targetLang] || targetLang;
  const model = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
  const prompt = `Translate the following text to ${targetName}. Give one final translation only: no drafts, alternatives, comments or explanation.${styleRule(targetLang)}${markerRule(text)}\n\nText: ${text}`;

  // Gemini 3 models reason before answering unless told otherwise, which makes
  // a chat reply far too slow. "low" is the least every 3.x model accepts.
  const generationConfig = /^gemini-[3-9]/.test(model)
    ? { thinkingConfig: { thinkingLevel: 'low' } }
    : { temperature: 0.1 };

  // Asking for a JSON field keeps the model's working notes out of the answer.
  Object.assign(generationConfig, {
    responseMimeType: 'application/json',
    responseSchema: { type: 'OBJECT', properties: { translation: { type: 'STRING' } }, required: ['translation'] },
  });

  const res = await fetch(`${GEMINI_BASE}/models/${model}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': requireKey() },
    body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Gemini translation failed: ${res.status} ${errText}`);
  }

  const data = await res.json();
  const candidate = data?.candidates?.[0];
  if (candidate?.finishReason && candidate.finishReason !== 'STOP') throw new Error(`Gemini stopped early: ${candidate.finishReason}`);
  // The answer can arrive in several parts; parts marked "thought" are not the answer.
  const answer = (candidate?.content?.parts || []).filter(p => !p.thought).map(p => p.text || '').join('');
  let translated;
  try { translated = JSON.parse(answer).translation; } catch { /* handled below */ }
  if (typeof translated !== 'string' || !translated.trim()) throw new Error('Gemini returned no translation content');
  return translated.trim();
}

module.exports = { translate };
