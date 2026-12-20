// Room types and availability.
//
// Eazicon only knows the bookings staff confirmed here. Rooms sold on
// Booking.com, by phone or at the desk are invisible to it, so "left" is a
// warning for staff and is never promised to a guest. When a hotel system is
// connected, roomsLeft() is the one function that has to ask it instead.
const { query } = require('../db/pool');

const DAY = 86400000;
const addDays = (date, n) => new Date(Date.parse(`${date}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const nightsBetween = (from, to) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY);

async function loadRoomTypes(hotelId) {
  const { rows } = await query('SELECT * FROM room_types WHERE hotel_id = $1 AND active ORDER BY price NULLS LAST, name', [hotelId]);
  return rows;
}

const publicRoom = (r) => ({
  id: r.id, name: r.name, description: r.description, price: r.price, currency: r.currency,
  maxGuests: r.max_guests, quantity: r.quantity,
});

// The busiest night decides how many rooms are left for the whole stay.
function roomsLeft(roomType, checkIn, checkOut, confirmed) {
  let busiest = 0;
  for (let night = checkIn; night < checkOut; night = addDays(night, 1)) {
    const taken = confirmed
      .filter(p => p.roomTypeId === roomType.id && p.checkIn <= night && p.checkOut > night)
      .reduce((sum, p) => sum + (p.rooms || 1), 0);
    busiest = Math.max(busiest, taken);
  }
  return roomType.quantity - busiest;
}

async function confirmedStays(hotelId, q = query) {
  const { rows } = await q(
    "SELECT payload FROM booking_requests WHERE hotel_id = $1 AND status = 'confirmed' AND type IN ('room', 'upgrade')", [hotelId]);
  return rows.map(r => r.payload);
}

module.exports = { loadRoomTypes, publicRoom, roomsLeft, confirmedStays, nightsBetween };
