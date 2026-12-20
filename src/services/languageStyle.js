// How people really talk. Spoken Swahili mixes in English, above all for hotel
// words: guests say "pool", not "bwawa la kuogelea".
function styleRule(targetLang) {
  if (targetLang === 'sw') {
    return ' Write the friendly everyday Swahili spoken in Tanzanian hotels, not formal textbook Swahili. Most speakers mix in English (Swanglish): Swahili grammar with English words where those are what people say, such as "Breakfast iko included", "Booking yako iko confirmed" or "Tuta-check kama iko available". Use English for words such as pool, wifi, room, breakfast, booking, confirm, check-in, check-out, reception, request, available, included, tour and taxi. Stay polite and clear: no slang, and no whole sentences in English.';
  }
  if (targetLang === 'en') return ' The text may mix two languages, such as Swahili and English: translate all of it.';
  return '';
}

// Lines every guest sees are written by hand in Swahili, so that "sent" never
// comes out as "arranged", and they need no AI call. Keys are the exact English
// lines in resolver.js; a line that changes there is simply translated again.
const FIXED = {
  sw: {
    "Got it, I've let our front desk know and they'll be with you shortly.": 'Sawa, nimewaambia reception, watakusaidia sasa hivi.',
    'Let me check on that and get back to you shortly.': 'Ngoja ni-check, nitakujibu hivi punde.',
    'Great choice! Check the details below and send your request. Our team will confirm it with you here.': 'Chaguo zuri! Check details hapa chini kisha utume request yako. Team yetu ita-confirm hapa.',
    "I'd love to help you plan your day! Pick what interests you and I'll put together some options.": 'Nitafurahi kukusaidia ku-plan siku yako! Chagua unachopenda, nitakuandalia options.',
    "Of course! I've let our team know, someone will be with you shortly.": 'Sawa! Nimeiambia team yetu, mtu atakujibu hivi punde.',
  },
};

// The details after the colon (dates, guests, a note from staff) still go
// through `translate`. The English is in bookings.js.
const WITH_DETAILS = {
  sw: [
    [/^Thank you! Your request has been sent: (.+)\. It is not confirmed yet\. Our team will reply to you here\.$/s,
      'Asante! Request yako imetumwa: ', ' Bado haijawa confirmed. Team yetu itakujibu hapa.'],
    [/^Good news! Your booking is confirmed: (.+)$/s, 'Habari njema! Booking yako iko confirmed: ', ''],
    [/^We're sorry, we can't take this booking: (.+)$/s, 'Samahani, hatuwezi kuchukua booking hii: ', ''],
    [/^Your booking has been cancelled: (.+)$/s, 'Booking yako imekuwa cancelled: ', ''],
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
