// Clock times are handled in code, never by the AI.
//
// Swahili and Amharic count hours from 6 o'clock: "saa tano asubuhi" is 11 AM
// and "saa 11 asubuhi" is 5 AM. Every model we tried got this wrong at times,
// which sends guests to checkout at the wrong hour. So times are swapped for
// markers before translation and written back afterwards.

const HOURS = ['', 'moja', 'mbili', 'tatu', 'nne', 'tano', 'sita', 'saba', 'nane', 'tisa', 'kumi', 'kumi na moja', 'kumi na mbili'];

const T = '(\\d{1,2})(?::([0-5]\\d))?\\s*([ap])(?:\\.m\\.|\\.?m\\b)|(\\d{1,2}):([0-5]\\d)(?!\\d)';
const TIME = new RegExp(`(?<![\\d:.,$€£])(?:${T})`, 'gi');
// "7-10 AM", "7:00 to 10:30 AM": the first time takes its half of the day from the second.
const RANGE = /(?<![\d:.,$€£])(\d{1,2})(:[0-5]\d)?(\s*(?:-|–|to|until)\s*)(\d{1,2})(:[0-5]\d)?\s*([ap])\.?m\b/gi;

const digital = (h, m) => `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;

function swahili(h, m) {
  const part = h < 4 ? 'usiku' : h < 6 ? 'alfajiri' : h < 12 ? 'asubuhi' : h < 16 ? 'mchana' : h < 19 ? 'jioni' : 'usiku';
  const name = (hour) => HOURS[((hour + 6) % 12) || 12];
  const spoken = m === 0 ? name(h) : m === 15 ? `${name(h)} na robo` : m === 30 ? `${name(h)} na nusu`
    : m === 45 ? `${name(h + 1)} kasoro robo` : `${name(h)} na dakika ${m}`;
  return `saa ${spoken} ${part} (${digital(h, m)})`;
}

// Returns { text, restore }. restore() throws if the AI dropped or repeated a marker.
function protectTimes(source, lang) {
  if (lang !== 'sw' && lang !== 'am') return { text: source, restore: (s) => s };
  const values = [];
  const expanded = source.replace(RANGE, (all, h1, m1 = '', sep, h2, m2 = '', half) => {
    const a = h1 % 12 + (m1 ? m1.slice(1) / 60 : 0);
    const b = h2 % 12 + (m2 ? m2.slice(1) / 60 : 0);
    const first = a < b ? half : half.toLowerCase() === 'a' ? 'p' : 'a';
    return +h1 > 12 || +h2 > 12 ? all : `${h1}${m1} ${first}m${sep}${h2}${m2} ${half}m`;
  });
  const text = expanded.replace(TIME, (all, h, m, half, h24, m24, at) => {
    let value = all;
    if (half && +h >= 1 && +h <= 12) {
      const hour = (h % 12) + (half.toLowerCase() === 'p' ? 12 : 0);
      value = lang === 'sw' ? swahili(hour, +(m || 0)) : digital(hour, +(m || 0));
    } else if (h24 && +h24 >= 13 && +h24 <= 23) {
      value = lang === 'sw' ? swahili(+h24, +m24) : digital(+h24, +m24);
    }
    // "7:00" with no AM or PM stays as written: guessing would be worse.
    values.push(value);
    // "5 p.m." at the end of a sentence carries its full stop.
    const endsSentence = /\.m\.$/i.test(all) && /^(\s*$|\s+\p{Lu})/u.test(expanded.slice(at + all.length));
    return `{{T${values.length}}}${endsSentence ? '.' : ''}`;
  });
  return {
    text,
    restore(translated) {
      let out = translated;
      values.forEach((value, i) => {
        const marker = new RegExp(`(?:\\bsaa\\s+)?\\{\\{\\s*T${i + 1}\\s*\\}\\}`, 'gi');
        if ((out.match(marker) || []).length !== 1) throw new Error('translation lost a clock time');
        out = out.replace(marker, () => value);
      });
      if (/\{\{|\}\}/.test(out)) throw new Error('translation left a marker behind');
      return out;
    },
  };
}

// Guest messages: "saa tano asubuhi" -> "11:00 AM" before the AI reads them.
// Only hours written as words; with digits, people mean either system.
const SPOKEN = new RegExp(`\\bsaa\\s+(${HOURS.slice(1).reverse().join('|')})(\\s+na\\s+nusu|\\s+na\\s+robo|\\s+kasoro\\s+robo)?(?:\\s+(?:za|ya))?\\s+(alfajiri|asubuhi|mchana|alasiri|jioni|usiku)\\b`, 'gi');
function readSwahiliTimes(source) {
  return source.replace(SPOKEN, (all, word, extra = '', part) => {
    const n = HOURS.indexOf(word.toLowerCase().replace(/\s+/g, ' '));
    let h = (n + 6) % 12; // hour on a 12-hour dial, 0 = 12
    part = part.toLowerCase();
    if (part === 'usiku') h = h >= 6 ? h + 12 : h;
    else if (part !== 'asubuhi' && part !== 'alfajiri' && !(part === 'mchana' && h >= 10)) h += 12;
    let minutes = h * 60;
    if (/nusu/i.test(extra)) minutes += 30;
    else if (/kasoro/i.test(extra)) minutes -= 15;
    else if (/robo/i.test(extra)) minutes += 15;
    minutes = (minutes + 1440) % 1440;
    return digital(Math.floor(minutes / 60), minutes % 60);
  });
}

const MARKER_RULE = ' Markers such as {{T1}} stand for complete clock times: copy each one exactly once, unchanged, and do not write any other time.';
const markerRule = (text) => (text.includes('{{T1}}') ? MARKER_RULE : '');

module.exports = { protectTimes, readSwahiliTimes, markerRule };
