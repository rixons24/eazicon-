// Bookings made in the chat. The AI only fills in the form: the guest sends it
// and staff confirm it. Names and prices always come from the hotel's own
// activity list, never from the browser or the AI.
const { nanoid } = require('nanoid');
const { query, transaction } = require('../db/pool');

const TIMEZONE = process.env.HOTEL_TIMEZONE || 'Africa/Dar_es_Salaam';
const MAX_PEOPLE = 50;
const MAX_PENDING = 10; // per conversation

const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: TIMEZONE }).format(new Date());

// YYYY-MM-DD, a real day, from today up to a year ahead.
function validDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const d = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== value) return null;
  const start = new Date(`${today()}T00:00:00Z`);
  const days = (d - start) / 86400000;
  return days >= 0 && days <= 366 ? value : null;
}

function validPeople(value) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= MAX_PEOPLE ? n : null;
}

const clean = (value, max) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '');

const longDate = (value) => new Intl.DateTimeFormat('en-GB', {
  timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
}).format(new Date(`${value}T00:00:00Z`));

const summary = (p) => `${p.activity}, ${longDate(p.date)}, ${p.people} ${p.people === 1 ? 'person' : 'people'}`;

// What a guest may see about an activity (not the commission).
const publicOperator = (o) => ({
  id: o.id, name: o.name, category: o.category, price: o.price, currency: o.currency,
  unit: o.unit, duration_days: o.duration_days, partnered: o.partnered,
});

async function loadOperators(hotelId) {
  const { rows } = await query('SELECT * FROM operators WHERE hotel_id = $1 ORDER BY partnered DESC, name', [hotelId]);
  return rows;
}

// Turns what the AI understood into a form the guest can check.
function draftFromAi(ai, operators) {
  const match = operators.find(o => o.id === ai?.activityId);
  return {
    operatorId: match ? match.id : null,
    date: validDate(ai?.date),
    people: validPeople(ai?.people),
    options: operators.map(publicOperator),
  };
}

// Returns { error } or { booking, created }.
async function createBooking({ hotel, conversationId, input }) {
  const operatorId = clean(input.operatorId, 40);
  const { rows } = await query('SELECT * FROM operators WHERE id = $1 AND hotel_id = $2', [operatorId, hotel.id]);
  const operator = rows[0];
  const date = validDate(input.date);
  const people = validPeople(input.people);
  const name = clean(input.name, 80);
  const contact = clean(input.contact, 80);
  if (!operator) return { error: 'activity' };
  if (!date) return { error: 'date' };
  if (!people) return { error: 'people' };
  if (!name) return { error: 'name' };
  if (!contact) return { error: 'contact' };

  const price = operator.price === null ? null : Number(operator.price);
  const payload = {
    operatorId: operator.id, activity: operator.name, date, people, name, contact,
    note: clean(input.note, 300) || null,
    price, currency: operator.currency, unit: operator.unit,
    total: price === null ? null : operator.unit === 'per_person' ? price * people : price,
  };

  return transaction(async (q) => {
    // Locking the conversation makes a double tap wait, then find the first one.
    await q('SELECT id FROM conversations WHERE id = $1 FOR UPDATE', [conversationId]);
    const { rows: pending } = await q(
      "SELECT * FROM booking_requests WHERE conversation_id = $1 AND status = 'pending'", [conversationId]);
    const same = pending.find(b => b.payload.operatorId === operator.id && b.payload.date === date);
    if (same) return { booking: same, created: false };
    if (pending.length >= MAX_PENDING) return { error: 'too_many' };

    const { rows: made } = await q(
      `INSERT INTO booking_requests (id, hotel_id, conversation_id, type, payload)
       VALUES ($1, $2, $3, 'activity', $4) RETURNING *`,
      [nanoid(12), hotel.id, conversationId, JSON.stringify(payload)]);
    return { booking: made[0], created: true };
  });
}

// Moves a booking out of pending exactly once and tells the guest in the same step.
async function answerBooking({ bookingId, accountId, status, note, toGuestLanguage }) {
  const { rows } = await query(
    `SELECT b.*, c.guest_language FROM booking_requests b
     JOIN hotels h ON h.id = b.hotel_id
     LEFT JOIN conversations c ON c.id = b.conversation_id
     WHERE b.id = $1 AND h.account_id = $2`, [bookingId, accountId]);
  const booking = rows[0];
  if (!booking) return { error: 'not_found' };
  if (booking.status !== 'pending') return { error: 'already_handled', status: booking.status };

  const staffNote = clean(note, 300);
  const opening = status === 'confirmed'
    ? `Good news! Your booking is confirmed: ${summary(booking.payload)}.`
    : `We're sorry, we can't take this booking: ${summary(booking.payload)}.`;
  const english = staffNote ? `${opening} ${/[.!?]$/.test(staffNote) ? staffNote : `${staffNote}.`}` : opening;
  const translated = await toGuestLanguage(english, booking.guest_language);

  return transaction(async (q) => {
    const done = await q(
      `UPDATE booking_requests SET status = $2, staff_note = $3, handled_at = NOW()
       WHERE id = $1 AND status = 'pending' RETURNING id`, [bookingId, status, staffNote || null]);
    if (!done.rows[0]) return { error: 'already_handled' };
    if (booking.conversation_id) {
      await q(
        `INSERT INTO messages (id, conversation_id, role, content_original, content_english, tier, approval_status, created_at)
         VALUES ($1, $2, 'staff', $3, $4, 'booking', 'sent', NOW())`,
        [nanoid(12), booking.conversation_id, translated, english]);
    }
    return { ok: true, status, sentText: translated, inChat: !!booking.conversation_id };
  });
}

module.exports = { today, validDate, summary, publicOperator, loadOperators, draftFromAi, createBooking, answerBooking };
