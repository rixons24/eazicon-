// Bookings made in the chat: activities, rooms and room upgrades. The AI only
// fills in details: the guest sends the request and staff confirm it. Names
// and prices always come from the hotel's own lists, never from the browser or
// the AI.
const { nanoid } = require('nanoid');
const { query, transaction } = require('../db/pool');
const { loadRoomTypes, publicRoom, roomsLeft, confirmedStays, nightsBetween } = require('./rooms');

const TIMEZONE = process.env.HOTEL_TIMEZONE || 'Africa/Dar_es_Salaam';
const MAX_PEOPLE = 50;
const MAX_NIGHTS = 60;
const MAX_PENDING = 10; // per conversation

const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: TIMEZONE }).format(new Date());

// Models are bad at working out weekdays, so they get a calendar to read from.
function calendar(from = today(), days = 15) {
  const day = (n) => new Date(Date.parse(`${from}T00:00:00Z`) + n * 86400000);
  const line = (d) => `${d.toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' })} ${d.toISOString().slice(0, 10)}`;
  const list = Array.from({ length: days - 1 }, (_, i) => line(day(i + 1)));
  return `Today is ${line(day(0))}. Coming days: ${list.join(', ')}. Read weekdays from this list, never work them out. A weekday with or without "next" or "this" means the first one after today.`;
}

// YYYY-MM-DD, a real day, from today up to about a year ahead.
function validDate(value, extraDays = 0) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const d = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== value) return null;
  const days = nightsBetween(today(), value);
  return days >= 0 && days <= 366 + extraDays ? value : null;
}

function validCheckOut(checkIn, value) {
  const out = validDate(value, MAX_NIGHTS);
  if (!checkIn || !out) return null;
  const nights = nightsBetween(checkIn, out);
  return nights >= 1 && nights <= MAX_NIGHTS ? out : null;
}

function validCount(value, max) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= max ? n : null;
}
const validPeople = (value) => validCount(value, MAX_PEOPLE);

const clean = (value, max) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '');

const longDate = (value) => new Intl.DateTimeFormat('en-GB', {
  timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
}).format(new Date(`${value}T00:00:00Z`));

const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;

function summary(p) {
  if (p.kind === 'room' || p.kind === 'upgrade') {
    const what = p.kind === 'upgrade'
      ? `Upgrade from ${p.fromRoom} to ${p.activity}`
      : `${p.rooms > 1 ? `${p.rooms} x ` : ''}${p.activity}`;
    return `${what}, ${longDate(p.checkIn)} to ${longDate(p.checkOut)}, ${count(p.nights, 'night', 'nights')}`
      + (p.kind === 'room' ? `, ${count(p.people, 'guest', 'guests')}` : '');
  }
  return `${p.activity}, ${longDate(p.date)}, ${count(p.people, 'person', 'people')}`;
}

// What a guest may see about an activity (not the commission).
const publicOperator = (o) => ({
  id: o.id, name: o.name, category: o.category, price: o.price, currency: o.currency,
  unit: o.unit, duration_days: o.duration_days, partnered: o.partnered,
});

async function loadBookable(hotelId) {
  const [{ rows: activities }, rooms] = await Promise.all([
    query('SELECT * FROM operators WHERE hotel_id = $1 ORDER BY partnered DESC, name', [hotelId]),
    loadRoomTypes(hotelId),
  ]);
  return { activities, rooms, any: activities.length + rooms.length > 0 };
}

// Keeps only what is real: ids on the hotel's lists, possible dates and counts.
function cleanAi(ai, bookable) {
  const activity = bookable.activities.find(o => o.id === ai?.activityId);
  const room = bookable.rooms.find(r => r.id === ai?.roomTypeId);
  const from = bookable.rooms.find(r => r.id === ai?.fromRoomTypeId && r.id !== room?.id);
  let kind = ['activity', 'room', 'upgrade'].includes(ai?.kind) ? ai.kind : null;
  if (!kind) kind = activity ? 'activity' : room ? 'room' : null;
  if (kind === 'activity' && !bookable.activities.length) kind = null;
  if (kind === 'room' && !bookable.rooms.length) kind = null;
  if (kind === 'upgrade' && bookable.rooms.length < 2) kind = null;
  if (!kind) kind = bookable.activities.length ? 'activity' : 'room';
  const checkIn = validDate(ai?.checkIn);
  return {
    kind,
    operatorId: activity?.id || null,
    roomTypeId: room?.id || null,
    fromRoomTypeId: from?.id || null,
    date: validDate(ai?.date),
    checkIn,
    checkOut: validCheckOut(checkIn, ai?.checkOut),
    people: validPeople(ai?.people),
  };
}

// Turns what the AI understood into a form the guest can check.
const draftFromAi = (ai, bookable) => ({
  ...cleanAi(ai, bookable),
  options: bookable.activities.map(publicOperator),
  rooms: bookable.rooms.map(publicRoom),
});

// Checks the input against the hotel's lists. Returns { error } or { payload }.
async function buildPayload(hotel, input) {
  const kind = ['room', 'upgrade'].includes(input.kind) ? input.kind : 'activity';
  const people = validPeople(input.people);
  const base = { kind, name: clean(input.name, 80), contact: clean(input.contact, 80), note: clean(input.note, 300) || null };
  const person = () => (!base.name ? 'name' : !base.contact ? 'contact' : null);

  if (kind === 'activity') {
    const { rows } = await query('SELECT * FROM operators WHERE id = $1 AND hotel_id = $2', [clean(input.operatorId, 40), hotel.id]);
    const operator = rows[0];
    const date = validDate(input.date);
    const error = !operator ? 'activity' : !date ? 'date' : !people ? 'people' : person();
    if (error) return { error };
    const price = operator.price === null ? null : Number(operator.price);
    return {
      payload: {
        ...base, operatorId: operator.id, activity: operator.name, date, people,
        price, currency: operator.currency, unit: operator.unit,
        total: price === null ? null : operator.unit === 'per_person' ? price * people : price,
      },
    };
  }

  const rooms = await loadRoomTypes(hotel.id);
  const room = rooms.find(r => r.id === input.roomTypeId);
  const from = rooms.find(r => r.id === input.fromRoomTypeId);
  const checkIn = validDate(input.checkIn);
  const checkOut = validCheckOut(checkIn, input.checkOut);
  const price = !room || room.price === null ? null : Number(room.price);
  let error = !room ? 'room' : null;
  if (!error && kind === 'upgrade' && (!from || from.id === room.id)) error = 'fromRoom';
  if (!error) error = !checkIn ? 'checkIn' : !checkOut ? 'checkOut' : null;
  if (error) return { error };
  const nights = nightsBetween(checkIn, checkOut);
  const stay = { ...base, roomTypeId: room.id, activity: room.name, date: checkIn, checkIn, checkOut, nights, currency: room.currency };

  if (kind === 'upgrade') {
    error = person();
    if (error) return { error };
    const comparable = price !== null && from.price !== null && from.currency === room.currency;
    const extra = comparable ? Math.max(0, price - Number(from.price)) : null;
    return { payload: { ...stay, fromRoomTypeId: from.id, fromRoom: from.name, rooms: 1, people: null, price: extra, total: extra === null ? null : extra * nights } };
  }

  const roomCount = input.rooms === undefined || input.rooms === null || input.rooms === '' ? 1 : validCount(input.rooms, room.quantity);
  error = !roomCount ? 'rooms' : !people ? 'people' : people > room.max_guests * roomCount ? 'too_many_guests' : person();
  if (error) return { error };
  return { payload: { ...stay, rooms: roomCount, people, price, total: price === null ? null : price * nights * roomCount } };
}

// Returns { error } or { booking, created }.
async function createBooking({ hotel, conversationId, input }) {
  const { error, payload } = await buildPayload(hotel, input);
  if (error) return { error };
  const target = (p) => [p.kind || 'activity', p.operatorId || p.roomTypeId, p.date].join('|');

  return transaction(async (q) => {
    // Locking the conversation makes a double tap wait, then find the first one.
    await q('SELECT id FROM conversations WHERE id = $1 FOR UPDATE', [conversationId]);
    const { rows: pending } = await q(
      "SELECT * FROM booking_requests WHERE conversation_id = $1 AND status = 'pending'", [conversationId]);
    const same = pending.find(b => target(b.payload) === target(payload));
    if (same) return { booking: same, created: false };
    if (pending.length >= MAX_PENDING) return { error: 'too_many' };

    const { rows: made } = await q(
      `INSERT INTO booking_requests (id, hotel_id, conversation_id, type, payload)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [nanoid(12), hotel.id, conversationId, payload.kind, JSON.stringify(payload)]);
    return { booking: made[0], created: true };
  });
}

// The two lines that record a sent request in the chat.
const requestLine = (p) => `Booking request: ${summary(p)}.`;
const thanksLine = (p) => `Thank you! Your request has been sent: ${summary(p)}. It is not confirmed yet. Our team will reply to you here.`;
const staffLine = (p) => `${summary(p)}\nName: ${p.name}\nContact: ${p.contact}${p.note ? `\nNote: ${p.note}` : ''}\n\nConfirm or decline it in the Eazicon dashboard.`;

const ANSWERS = {
  confirmed: { from: 'pending', text: 'Good news! Your booking is confirmed:' },
  declined: { from: 'pending', text: "We're sorry, we can't take this booking:" },
  cancelled: { from: 'confirmed', text: 'Your booking has been cancelled:' },
};

// Moves a booking on exactly once, then tells the guest.
async function answerBooking({ bookingId, accountId, status, note, force, toGuestLanguage, deliver }) {
  const { rows } = await query(
    `SELECT b.*, c.guest_language FROM booking_requests b
     JOIN hotels h ON h.id = b.hotel_id
     LEFT JOIN conversations c ON c.id = b.conversation_id
     WHERE b.id = $1 AND h.account_id = $2`, [bookingId, accountId]);
  const booking = rows[0];
  if (!booking) return { error: 'not_found' };
  const answer = ANSWERS[status];
  if (booking.status !== answer.from) return { error: 'already_handled' };

  const p = booking.payload;
  const staffNote = clean(note, 300);
  const english = `${answer.text} ${summary(p)}.${staffNote ? ` ${/[.!?]$/.test(staffNote) ? staffNote : `${staffNote}.`}` : ''}`;
  const translated = await toGuestLanguage(english, booking.guest_language);

  const saved = await transaction(async (q) => {
    if (status === 'confirmed' && p.roomTypeId) {
      // Locked, so two staff can't both confirm the last room.
      const { rows: types } = await q('SELECT * FROM room_types WHERE id = $1 FOR UPDATE', [p.roomTypeId]);
      if (types[0] && !force) {
        const left = roomsLeft(types[0], p.checkIn, p.checkOut, await confirmedStays(booking.hotel_id, q));
        if (left < (p.rooms || 1)) return { error: 'full', left: Math.max(0, left) };
      }
    }
    const done = await q(
      `UPDATE booking_requests SET status = $2, staff_note = COALESCE($3, staff_note), handled_at = NOW()
       WHERE id = $1 AND status = $4 RETURNING id`, [bookingId, status, staffNote || null, answer.from]);
    return done.rows[0] ? { ok: true } : { error: 'already_handled' };
  });
  if (saved.error) return saved;

  let delivery = { ok: false, reason: 'The chat was deleted. Please contact the guest yourself.' };
  if (booking.conversation_id) {
    delivery = await deliver(booking.conversation_id, translated);
    if (delivery.ok) {
      await query(
        `INSERT INTO messages (id, conversation_id, role, content_original, content_english, tier, approval_status, created_at)
         VALUES ($1, $2, 'staff', $3, $4, 'booking', 'sent', NOW())`,
        [nanoid(12), booking.conversation_id, translated, english]);
    }
  }
  await query('UPDATE booking_requests SET guest_notified = $2 WHERE id = $1', [bookingId, delivery.ok]);
  return { ok: true, status, sentText: translated, delivered: delivery.ok, reason: delivery.reason };
}

module.exports = {
  today, calendar, validDate, validCheckOut, validPeople, summary, publicOperator, loadBookable, cleanAi, draftFromAi,
  buildPayload, createBooking, answerBooking, requestLine, thanksLine, staffLine,
};
