// How people really talk. Spoken Swahili mixes in English, above all for hotel
// words: guests say "pool", not "bwawa la kuogelea".
function styleRule(targetLang) {
  if (targetLang === 'sw') {
    return ' Write the friendly everyday Swahili spoken in Tanzanian hotels, not formal textbook Swahili. Keep common English words that people really use, such as pool, wifi, booking, check-in, check-out, reception, snorkeling, tour and taxi.';
  }
  if (targetLang === 'en') return ' The text may mix two languages, such as Swahili and English: translate all of it.';
  return '';
}

// Lines every guest sees are written by hand in Swahili, so that "sent" never
// comes out as "arranged", and they need no AI call. Keys are the exact English
// lines in resolver.js; a line that changes there is simply translated again.
const FIXED = {
  sw: {
    "Got it, I've let our front desk know and they'll be with you shortly.": 'Sawa, nimewajulisha reception na watakuhudumia hivi punde.',
    'Let me check on that and get back to you shortly.': 'Ngoja niangalie hilo, nitakujibu hivi punde.',
    'Great choice! Check the details below and send your request. Our team will confirm it with you here.': 'Chaguo zuri! Angalia maelezo hapa chini kisha utume ombi lako. Timu yetu itathibitisha hapa.',
    "I'd love to help you plan your day! Pick what interests you and I'll put together some options.": 'Nitafurahi kukusaidia kupanga siku yako! Chagua unachopenda, nami nitakuandalia mapendekezo.',
    "Of course! I've let our team know, someone will be with you shortly.": 'Sawa! Nimeijulisha timu yetu, mtu atakuhudumia hivi punde.',
  },
};

const REQUEST_SENT = /^Thank you! Your request has been sent: (.+)\. It is not confirmed yet\. Our team will reply to you here\.$/s;

// Returns the hand-written line, or null. For a sent request only the details
// in the middle (dates, guests) still go through `translate`.
async function fixedLine(text, targetLang, translate) {
  const line = FIXED[targetLang]?.[text];
  if (line) return line;
  const sent = targetLang === 'sw' && text.match(REQUEST_SENT);
  if (!sent) return null;
  const details = await translate(sent[1], targetLang);
  return `Asante! Ombi lako limetumwa: ${details.replace(/\.\s*$/, '')}. Bado halijathibitishwa. Timu yetu itakujibu hapa.`;
}

module.exports = { styleRule, fixedLine };
