// How people really talk. Spoken Swahili mixes in English, above all for hotel
// words: guests say "pool", not "bwawa la kuogelea".
function styleRule(targetLang) {
  if (targetLang === 'sw') {
    return ' Write the friendly everyday Swahili spoken in Tanzanian hotels, not formal textbook Swahili. Keep common English words that people really use, such as pool, wifi, booking, check-in, check-out, reception, snorkeling, tour and taxi.';
  }
  if (targetLang === 'en') return ' The text may mix two languages, such as Swahili and English: translate all of it.';
  return '';
}

module.exports = { styleRule };
