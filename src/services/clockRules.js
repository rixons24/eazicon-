// Swahili and Amharic count hours from 6 o'clock: "saa tano asubuhi" is 11 AM,
// and "saa 11 asubuhi" is 5 AM. Models often keep the English number, which
// tells guests the wrong checkout time. Replies therefore keep the digital
// time with AM/PM, and guest messages are converted when read.
const SIX_HOUR_CLOCK = new Set(['sw', 'am']);

const READING_RULE = 'Swahili and Amharic count clock hours from 6 o\'clock, so a spoken hour is 6 hours behind the standard time: "saa tano asubuhi" is 11 AM, "saa mbili usiku" is 8 PM, "saa 11 jioni" is 5 PM.';

function clockRules(targetLang) {
  if (SIX_HOUR_CLOCK.has(targetLang)) {
    return ' Keep every clock time as digits exactly as in the source, with AM or PM after each one (for example 11:00 AM, 7:00 AM - 10:30 AM). Never write a time with "saa" or with asubuhi, mchana, jioni or usiku, because local clock hours differ by 6 and the guest would get the wrong time.';
  }
  if (targetLang === 'en') return ` ${READING_RULE} Convert such times to standard time with AM or PM.`;
  return '';
}

module.exports = { clockRules, READING_RULE };
