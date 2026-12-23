// The admin page of the person who runs Eazicon: every hotel, its plan and how
// much it is used. It shows numbers only, never what guests wrote.

const asyncRouter = require('../asyncRouter');
const { query } = require('../db/pool');
const { requireAuth, requireOwner } = require('../middleware/auth');
const { readPlanChoice } = require('../services/plans');
const { TRIAL_DAYS, priceFor } = require('../../public/pricing');

const router = asyncRouter();
router.use(requireAuth, requireOwner);

const DAY_MS = 86400000;
const CHART_DAYS = 14;
const TIME_ZONE = 'Africa/Dar_es_Salaam';

function describe(h) {
  const choice = h.plan_choice;
  const paying = h.plan === 'standard' || h.plan === 'premium';
  const voice = (paying ? h.plan : h.requested_plan) === 'premium';
  const price = choice && priceFor({ ...choice, voice });
  const { trial_started_at: started, ...rest } = h;
  return {
    ...rest,
    trial_ends_at: h.plan === 'trial' && started ? new Date(new Date(started).getTime() + TRIAL_DAYS * DAY_MS) : null,
    price: price ?? null, // for a month, or a year when plan_choice.yearly
    monthly: paying && price ? price / (choice.yearly ? 12 : 1) : 0,
  };
}

const HOTELS = `
  SELECT h.id, h.name, h.plan, h.requested_plan, h.plan_choice, h.trial_started_at, h.created_at,
         h.whatsapp_enabled, a.email,
         (SELECT COUNT(*)::int FROM knowledge_entries k WHERE k.hotel_id = h.id) AS answers,
         (SELECT COUNT(*)::int FROM room_types r WHERE r.hotel_id = h.id AND r.active) AS rooms,
         (SELECT COUNT(*)::int FROM operators o WHERE o.hotel_id = h.id) AS operators,
         (SELECT COUNT(*)::int FROM booking_requests b WHERE b.hotel_id = h.id AND b.created_at > NOW() - INTERVAL '30 days') AS bookings,
         m.last_guest_at, COALESCE(m.messages, 0) AS messages, COALESCE(m.by_agent, 0) AS by_agent
  FROM hotels h
  JOIN accounts a ON a.id = h.account_id
  LEFT JOIN (
    SELECT c.hotel_id, MAX(m.created_at) AS last_guest_at,
           COUNT(*) FILTER (WHERE m.created_at > NOW() - INTERVAL '30 days')::int AS messages,
           COUNT(*) FILTER (WHERE m.created_at > NOW() - INTERVAL '30 days' AND m.tier IN ('auto', 'itinerary', 'booking'))::int AS by_agent
    FROM messages m JOIN conversations c ON c.id = m.conversation_id
    WHERE m.role = 'guest' GROUP BY c.hotel_id
  ) m ON m.hotel_id = h.id`;

// GET /admin/hotels: every hotel, and guest messages a day for the chart
router.get('/hotels', async (req, res) => {
  const [hotels, days] = await Promise.all([
    query(`${HOTELS} ORDER BY h.created_at DESC`),
    query(
      `SELECT to_char(d.day, 'YYYY-MM-DD') AS day, m.hotel_id, COUNT(m.hotel_id)::int AS count
       FROM generate_series((NOW() AT TIME ZONE $1)::date - ($2::int - 1), (NOW() AT TIME ZONE $1)::date, INTERVAL '1 day') AS d(day)
       LEFT JOIN (
         SELECT c.hotel_id, (m.created_at AT TIME ZONE $1)::date AS day
         FROM messages m JOIN conversations c ON c.id = m.conversation_id
         WHERE m.role = 'guest' AND m.created_at > NOW() - ($2::int + 1) * INTERVAL '1 day'
       ) m ON m.day = d.day
       GROUP BY d.day, m.hotel_id ORDER BY d.day`, [TIME_ZONE, CHART_DAYS]),
  ]);
  const names = [...new Set(days.rows.map(r => r.day))];
  const perHotel = {};
  for (const r of days.rows) {
    if (r.hotel_id) (perHotel[r.hotel_id] ||= names.map(() => 0))[names.indexOf(r.day)] = r.count;
  }
  res.json({ days: names, hotels: hotels.rows.map(h => ({ ...describe(h), daily: perHotel[h.id] || names.map(() => 0) })) });
});

// PATCH /admin/hotels/:hotelId/plan
//   { plan: 'trial', days }                          more free days, counted from the end of the current ones
//   { plan: 'standard' | 'premium', rooms, yearly }  the paid plan, once payment is confirmed
//   { plan: 'free' }                                 stopped paying: the small limited plan
router.patch('/hotels/:hotelId/plan', async (req, res) => {
  const { plan, days, rooms, yearly } = req.body || {};
  let result;
  if (plan === 'trial') {
    if (!Number.isInteger(days) || days < 1 || days > 365) return res.status(400).json({ error: 'Choose between 1 and 365 days.' });
    // A request for the paid plan stays: more free days don't answer it.
    result = await query(
      `UPDATE hotels SET plan = 'trial',
         trial_started_at = GREATEST(NOW(), CASE WHEN plan = 'trial' THEN trial_started_at + $2::int * INTERVAL '1 day' END)
                            + ($3::int - $2::int) * INTERVAL '1 day'
       WHERE id = $1`, [req.params.hotelId, TRIAL_DAYS, days]);
  } else if (plan === 'standard' || plan === 'premium') {
    const choice = readPlanChoice({ rooms, yearly, voice: plan === 'premium' });
    if (!choice) return res.status(400).json({ error: 'Enter the number of rooms.' });
    result = await query('UPDATE hotels SET plan = $2, plan_choice = $3, requested_plan = NULL WHERE id = $1', [req.params.hotelId, plan, choice]);
  } else if (plan === 'free') {
    result = await query(`UPDATE hotels SET plan = 'free', requested_plan = NULL WHERE id = $1`, [req.params.hotelId]);
  } else {
    return res.status(400).json({ error: 'Choose a plan.' });
  }
  if (!result.rowCount) return res.status(404).json({ error: 'not found' });
  console.log(`[admin] plan of ${req.params.hotelId} set to ${plan}${plan === 'trial' ? `, ${days} more days` : ''}`);
  const { rows } = await query(`${HOTELS} WHERE h.id = $1`, [req.params.hotelId]);
  res.json({ hotel: describe(rows[0]) });
});

module.exports = router;
