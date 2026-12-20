// Free knowledge-base lookup: answers simple questions without an AI call.
//
// Deliberately strict. An entry matches only when EVERY meaningful word in the
// guest's message is covered by that entry's question or keywords. Anything
// extra ("the wifi has STOPPED", "is breakfast INCLUDED") means the guest may
// be asking something the stored answer doesn't cover, so it goes to the AI,
// which sees the whole knowledge base. A miss costs one AI call; a wrong match
// gives the guest a wrong answer.

// Negations (no, not, without, isn't) are NOT here on purpose: they change the
// meaning, so they must block a direct match.
const FILLER = new Set((
  'a an the is are was be do does did can could may would will shall i we you me my our your us it its this that ' +
  'there here what when where which who how whats wheres whens hows of for to in on at from by with and or ' +
  'please hi hello hey thanks thank tell know give need want get have has like time hotel'
).split(' '));

function words(text) {
  const clean = String(text || '').toLowerCase()
    .replace(/['’]/g, '')
    .replace(/\bwi[\s-]fi\b/g, 'wifi')
    .replace(/\bcheck[\s-](in|out)\b/g, 'check$1');
  return (clean.match(/[\p{L}\p{M}\p{N}]+/gu) || []).filter(w => !FILLER.has(w));
}

function matchKB(entries, guestMessage) {
  const asked = [...new Set(words(guestMessage))];
  if (!asked.length) return null;
  const hits = entries.filter(e => {
    const known = new Set([...words(e.question), ...(e.keywords || []).flatMap(words)]);
    return asked.every(w => known.has(w));
  });
  // Entries with different answers fit equally well: let the AI decide rather
  // than guess. The same answer saved twice is still one answer.
  return new Set(hits.map(e => e.answer)).size === 1 ? hits[0] : null;
}

module.exports = { matchKB };
