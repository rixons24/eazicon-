// Detects an explicit request to switch reply language ("speak in English",
// "switch to French", "English please") so the concierge honors it
// immediately and reliably, rather than hoping per-message auto-detection
// happens to catch the shift.
//
// Honest scope: this only recognizes the request when it's phrased in
// ENGLISH naming the target language (e.g. "please speak in Swahili"). A
// guest asking in French ("parlez anglais") won't be caught by this —
// catching an arbitrary source language naming an arbitrary target language
// is a much bigger detection problem than this single feature is scoped to
// solve. Per-message auto-detection still runs as the fallback for everyone
// else, this just makes the common, direct case reliable.

const LANGUAGE_NAME_TO_CODE = {
  english: 'en', french: 'fr', spanish: 'es', german: 'de', italian: 'it',
  portuguese: 'pt', polish: 'pl', chinese: 'zh', mandarin: 'zh', japanese: 'ja',
  korean: 'ko', arabic: 'ar', swahili: 'sw', russian: 'ru', dutch: 'nl',
  hindi: 'hi', turkish: 'tr', amharic: 'am',
};

const CODE_TO_DISPLAY_NAME = {
  en: 'English', fr: 'French', es: 'Spanish', de: 'German', it: 'Italian',
  pt: 'Portuguese', pl: 'Polish', zh: 'Chinese', ja: 'Japanese', ko: 'Korean',
  ar: 'Arabic', sw: 'Swahili', ru: 'Russian', nl: 'Dutch', hi: 'Hindi',
  tr: 'Turkish', am: 'Amharic',
};

const SWITCH_PATTERNS = [
  /\b(?:can you |could you |please )?(?:speak|talk|respond|reply)\s+(?:to me\s+)?in\s+([a-z]+)\b/i,
  /\bswitch(?:\s+to)?\s+([a-z]+)\b/i,
  /\blet'?s\s+(?:speak|talk|continue|chat)\s+in\s+([a-z]+)\b/i,
  /^([a-z]+),?\s*please\.?$/i,
];

function detectLanguageSwitch(text) {
  for (const pattern of SWITCH_PATTERNS) {
    const match = text.match(pattern);
    if (match) {
      const code = LANGUAGE_NAME_TO_CODE[match[1].toLowerCase()];
      if (code) return code;
    }
  }
  return null;
}

module.exports = { detectLanguageSwitch, CODE_TO_DISPLAY_NAME };
