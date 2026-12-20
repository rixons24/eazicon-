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

// The details after the colon (dates, guests, a note from staff) still go
// through `translate`. The English is in bookings.js.
const WITH_DETAILS = {
  sw: [
    [/^Thank you! Your request has been sent: (.+)\. It is not confirmed yet\. Our team will reply to you here\.$/s,
      'Asante! Ombi lako limetumwa: ', ' Bado halijathibitishwa. Timu yetu itakujibu hapa.'],
    [/^Good news! Your booking is confirmed: (.+)$/s, 'Habari njema! Booking yako imethibitishwa: ', ''],
    [/^We're sorry, we can't take this booking: (.+)$/s, 'Samahani, hatuwezi kupokea booking hii: ', ''],
    [/^Your booking has been cancelled: (.+)$/s, 'Booking yako imeghairiwa: ', ''],
  ],
};

// Returns the hand-written line, or null.
async function fixedLine(text, targetLang, translate) {
  const line = FIXED[targetLang]?.[text];
  if (line) return line;
  for (const [pattern, before, after] of WITH_DETAILS[targetLang] || []) {
    const match = text.match(pattern);
    if (!match) continue;
    const details = (await translate(match[1], targetLang)).trim();
    return `${before}${details}${/[.!?]$/.test(details) ? '' : '.'}${after}`;
  }
  return null;
}

module.exports = { styleRule, fixedLine };
