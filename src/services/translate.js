// Translation abstraction. Groq's smaller/free-tier models can be inconsistent
// on lower-resource languages (Swahili, Amharic, etc.) since translation
// quality tracks how much of that language was in the model's training data.
//
// This module lets you pick the translation backend independently of the
// classification LLM:
//   - TRANSLATION_PROVIDER=groq (default)   — uses the provider set in ai.js,
//     which defaults to a larger model than the free-tier classification
//     model, since translation quality matters even for free-tier hotels.
//   - TRANSLATION_PROVIDER=gemini           — routes to Google's Gemini API,
//     which generally handles Swahili and other African/lower-resource
//     languages more reliably than Groq's currently hosted open models.
//
// Swap providers by changing one env var — no code changes needed elsewhere,
// since resolver.js and every route call translate(text, lang) from here.

const groq = require('./groq');
const gemini = require('./gemini');
const { fixedLine } = require('./languageStyle');
const { protectTimes, readSwahiliTimes } = require('./clock');

const LANGUAGE_NAMES = {
  en: 'English', es: 'Spanish', fr: 'French', de: 'German', it: 'Italian',
  pt: 'Portuguese', pl: 'Polish', zh: 'Chinese', ja: 'Japanese', ko: 'Korean',
  ar: 'Arabic', sw: 'Swahili', ru: 'Russian', nl: 'Dutch', hi: 'Hindi',
  tr: 'Turkish', am: 'Amharic',
};

// After a failure, skip Gemini for a while so guests don't each wait for it to
// fail again. One message needs up to three translations.
const RETRY_AFTER_MS = 2 * 60 * 1000;
let geminiPausedUntil = 0;

// A cut-off reply is worse than a slower one: if the source ends like a
// sentence, the translation must too.
const SENTENCE_END = /[.!?…。！？؟۔।።፧][\s"'”’»)\]]*$/;

// Models sometimes answer with several drafts and their own notes ("Wait, let's
// keep it natural..."). A guest must never see that, so anything that is far too
// long, repeats a number, or slips into another alphabet is rejected.
const ALPHABETS = [
  [/\p{Script=Arabic}/u, ['ar']],
  [/\p{Script=Cyrillic}/u, ['ru']],
  [/\p{Script=Han}/u, ['zh', 'ja', 'ko']],
  [/[\p{Script=Hiragana}\p{Script=Katakana}]/u, ['ja']],
  [/\p{Script=Hangul}/u, ['ko']],
  [/\p{Script=Devanagari}/u, ['hi']],
  [/\p{Script=Ethiopic}/u, ['am']],
];
const NOTES = /\b(wait|actually|hmm),|\blet'?s (keep|make|try)\b|\b(more natural|translation|alternatively)\s*:/i;

function countNumbers(text) {
  const counts = {};
  for (const n of text.match(/\d+/g) || []) counts[n] = (counts[n] || 0) + 1;
  return counts;
}

function looksLikeDrafts(translated, source, targetLang) {
  if (translated.length > source.length * 3 + 40) return true;
  if (ALPHABETS.some(([script, langs]) => script.test(translated) && !langs.includes(targetLang) && !script.test(source))) return true;
  if (NOTES.test(translated) && !NOTES.test(source)) return true;
  const before = countNumbers(source);
  const after = countNumbers(translated);
  return Object.keys(before).some(n => after[n] > before[n]);
}

function finish(translated, source, restore, targetLang) {
  if (looksLikeDrafts(translated, source, targetLang)) throw new Error('translation contains drafts or notes');
  if (SENTENCE_END.test(source) && !SENTENCE_END.test(translated)) throw new Error('translation was cut off');
  return restore(translated);
}

async function translate(original, targetLang) {
  if (!original || !targetLang) return original;
  const fixed = await fixedLine(original, targetLang, translate);
  if (fixed) return fixed;

  const source = targetLang === 'en' ? readSwahiliTimes(original) : original;
  const { text, restore } = protectTimes(source, targetLang);

  const provider = (process.env.TRANSLATION_PROVIDER || 'groq').toLowerCase();
  if (provider === 'gemini' && process.env.GEMINI_API_KEY && Date.now() >= geminiPausedUntil) {
    let reply;
    try {
      reply = await gemini.translate(text, targetLang, LANGUAGE_NAMES);
    } catch (e) {
      geminiPausedUntil = Date.now() + RETRY_AFTER_MS;
      console.warn('[translate] Gemini failed, falling back to Groq:', e.message);
    }
    if (reply) {
      try { return finish(reply, text, restore, targetLang); }
      catch (e) { console.warn('[translate] Gemini reply rejected, trying Groq:', e.message); }
    }
  }

  // If this is rejected too, callers send the original English text.
  return finish(await groq.translate(text, targetLang), text, restore, targetLang);
}

module.exports = translate;
