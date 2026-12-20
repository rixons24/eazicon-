// Booking by conversation, for WhatsApp, where there is no form. The AI reads
// each answer; this file decides what to ask next, so nothing is skipped and
// nothing is sent until the guest says yes.
const { query } = require('../db/pool');
const groq = require('./groq');
const { cleanAi, buildPayload, createBooking, summary, requestLine, thanksLine, staffLine, validCheckOut } = require('./bookings');
const { notifyStaff } = require('./staffNotify');

const EXPIRES_MS = 6 * 60 * 60 * 1000;
const MAX_MISSES = 3;

const STEPS = {
  activity: ['operatorId', 'date', 'people', 'name'],
  room: ['roomTypeId', 'checkIn', 'checkOut', 'people', 'name'],
  upgrade: ['fromRoomTypeId', 'roomTypeId', 'checkIn', 'checkOut', 'name'],
};
const QUESTIONS = {
  operatorId: 'Which activity would you like to book? Reply with a number:',
  roomTypeId: 'Which room would you like? Reply with a number:',
  fromRoomTypeId: 'Which room do you have now? Reply with a number:',
  date: 'Which day would you like to go?',
  checkIn: 'What day do you arrive?',
  checkOut: 'What day do you leave?',
  people: 'How many people will you be?',
  name: 'What name should we put on the booking?',
};
// For an upgrade the guest is usually already staying.
const UPGRADE_QUESTIONS = { roomTypeId: 'Which room would you like instead? Reply with a number:', checkIn: 'From which day would you like the new room?' };

const price = (o, per) => (o.price === null ? '' : `, ${Number(o.price)} ${o.currency} ${per}`);
function choices(step, draft, bookable) {
  if (step === 'operatorId') return bookable.activities.map(o => ({ id: o.id, line: `${o.name}${price(o, o.unit === 'per_person' ? 'per person' : '')}`.trim() }));
  if (step === 'fromRoomTypeId') return bookable.rooms.map(r => ({ id: r.id, line: r.name }));
  if (step === 'roomTypeId') return bookable.rooms.filter(r => r.id !== draft.fromRoomTypeId).map(r => ({ id: r.id, line: `${r.name}${price(r, 'per night')}` }));
  return null;
}

async function loadDraft(conversationId) {
  const { rows } = await query('SELECT booking_draft FROM conversations WHERE id = $1', [conversationId]);
  const draft = rows[0]?.booking_draft;
  return draft && Date.now() - draft.at < EXPIRES_MS ? draft : null;
}
const saveDraft = (conversationId, draft) => query('UPDATE conversations SET booking_draft = $2 WHERE id = $1',
  [conversationId, draft ? JSON.stringify({ ...draft, at: Date.now() }) : null]);

// Returns { english, list? } for the guest, { pass: true } when the message is
// about something else, or { handOff: true } when staff should take over.
async function continueBooking({ hotel, conversationId, guestPhone, original, english, language, bookable, start }) {
  let draft = start ? { ...start, misses: 0, asking: null } : await loadDraft(conversationId);
  if (!draft) return { pass: true };
  let hint = '';

  if (!start) {
    const list = choices(draft.asking, draft, bookable);
    const number = list && /^\s*(\d{1,2})\s*[.)]?\s*$/.exec(original);
    if (number && list[number[1] - 1]) {
      draft[draft.asking] = list[number[1] - 1].id;
      draft.misses = 0;
    } else {
      const read = await groq.readBookingAnswer({ original, english, draft, bookable, question: draft.asking });
      if (read.intent === 'cancel' || (draft.asking === 'confirm' && read.intent === 'no')) {
        await saveDraft(conversationId, null);
        return { english: 'No problem, I have not sent anything. Is there anything else I can help you with?' };
      }
      if (read.intent === 'other') return { pass: true };
      if (draft.asking === 'confirm' && read.intent === 'yes') return send({ hotel, conversationId, guestPhone, draft, language });

      const before = JSON.stringify(draft);
      const got = cleanAi({ kind: draft.kind, ...read, checkIn: read.checkIn || draft.checkIn }, bookable);
      for (const key of ['operatorId', 'roomTypeId', 'fromRoomTypeId', 'date', 'checkIn', 'checkOut', 'people']) if (got[key]) draft[key] = got[key];
      if (typeof read.name === 'string' && read.name.trim() && read.name.trim().length <= 80) draft.name = read.name.trim();
      if (draft.checkOut && !validCheckOut(draft.checkIn, draft.checkOut)) draft.checkOut = null;
      if (JSON.stringify(draft) === before) {
        draft.misses += 1;
        if (draft.misses >= MAX_MISSES) { await saveDraft(conversationId, null); return { handOff: true }; }
        hint = ['date', 'checkIn', 'checkOut'].includes(draft.asking)
          ? "Sorry, I can't use that date. Please send a day from today onwards, for example 27 December. "
          : "Sorry, I didn't understand that. ";
      } else draft.misses = 0;
    }
  }

  const room = draft.kind === 'room' && bookable.rooms.find(r => r.id === draft.roomTypeId);
  if (room && draft.people > room.max_guests) {
    draft.people = null;
    hint = `This room is for up to ${room.max_guests} guests. For a bigger group, say that you want to speak to our team. `;
  }

  const step = STEPS[draft.kind].find(k => !draft[k]);
  if (step) {
    draft.asking = step;
    await saveDraft(conversationId, draft);
    const list = choices(step, draft, bookable);
    const question = (draft.kind === 'upgrade' && UPGRADE_QUESTIONS[step]) || QUESTIONS[step];
    // The list is sent as it is: translating it would change the names.
    return { english: `${hint}${question}`, list: list && list.map((c, i) => `${i + 1}. ${c.line}`).join('\n') };
  }

  const { error, payload } = await buildPayload(hotel, { ...draft, contact: `+${guestPhone}` });
  if (error) { await saveDraft(conversationId, null); return { handOff: true }; }
  draft.asking = 'confirm';
  await saveDraft(conversationId, draft);
  const total = payload.total === null ? 'Our team will tell you the price.' : `Total: ${payload.total} ${payload.currency}.`;
  return { english: `${hint}Please check your booking: ${summary(payload)}. Name: ${payload.name}. ${total} You pay nothing now. Should I send it to our team? Please reply yes or no.` };
}

async function send({ hotel, conversationId, guestPhone, draft, language }) {
  const result = await createBooking({ hotel, conversationId, input: { ...draft, contact: `+${guestPhone}` } });
  await saveDraft(conversationId, null);
  if (result.error === 'too_many') return { english: 'You already have several open requests. Please wait for our team to reply to those first.' };
  if (result.error) return { handOff: true };
  const p = result.booking.payload;
  if (result.created) {
    await notifyStaff({ hotel, conversationId, tier: 'booking', language, channel: 'WhatsApp', guestMessage: staffLine(p) });
  }
  return { english: thanksLine(p), sent: requestLine(p) };
}

module.exports = { continueBooking, loadDraft };
