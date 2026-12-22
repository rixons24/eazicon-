const asyncRouter = require('../asyncRouter');
const { nanoid } = require('nanoid');
const { query } = require('../db/pool');
const { requireAuth } = require('../middleware/auth');
const guestProfile = require('../services/guestProfile');
const translate = require('../services/translate');
const { answerBooking } = require('../services/bookings');
const { roomsLeft, confirmedStays } = require('../services/rooms');
const { deliverToGuest } = require('../services/deliver');
const { readPlanChoice } = require('../services/plans');

const router = asyncRouter();
router.use(requireAuth);

// Helper: ensure the hotel belongs to the logged-in account
async function ownedHotel(accountId, hotelId) {
  const { rows } = await query('SELECT * FROM hotels WHERE id = $1 AND account_id = $2', [hotelId, accountId]);
  return rows[0] || null;
}

// GET /dashboard/hotels — list this account's properties
router.get('/hotels', async (req, res) => {
  const { rows } = await query('SELECT * FROM hotels WHERE account_id = $1 ORDER BY created_at', [req.account.accountId]);
  // Never send the WhatsApp access token back to the browser — it's a secret
  // credential, not something the UI needs to display (the settings form
  // shows a blank field and only updates it when the manager types a new one).
  const hotels = rows.map(h => { const { whatsapp_access_token, whatsapp_app_secret, ...rest } = h; return { ...rest, has_whatsapp_app_secret: !!whatsapp_app_secret }; });
  res.json({ hotels, isOwner: isOwner(req) });
});

// The person who runs Eazicon, not a hotel. An account id rather than an email
// address, because sign-up does not check that an email belongs to someone.
function isOwner(req) {
  return !!process.env.OWNER_ACCOUNT_ID && req.account.accountId === process.env.OWNER_ACCOUNT_ID;
}

// GET /dashboard/contact-messages — what visitors wrote on the contact page
router.get('/contact-messages', async (req, res) => {
  if (!isOwner(req)) return res.status(404).json({ error: 'not found' });
  const { rows } = await query('SELECT * FROM contact_messages ORDER BY (handled_at IS NOT NULL), created_at DESC LIMIT 200');
  const { rows: open } = await query('SELECT COUNT(*)::int AS n FROM contact_messages WHERE handled_at IS NULL');
  res.json({ messages: rows, open: open[0].n });
});

router.post('/contact-messages/:id/done', async (req, res) => {
  if (!isOwner(req)) return res.status(404).json({ error: 'not found' });
  const { rowCount } = await query('UPDATE contact_messages SET handled_at = COALESCE(handled_at, NOW()) WHERE id = $1', [req.params.id]);
  if (!rowCount) return res.status(404).json({ error: 'not found' });
  res.json({ ok: true });
});

// GET /dashboard/fetch-brand-color?url=... — best-effort brand color pull.
// Fetches the given page's HTML and looks for a declared <meta name="theme-color">.
// This is deliberately simple: extracting a "dominant color" from a logo image
// or full CSS analysis would need an image-processing library and much more
// surface area for something that's a nice-to-have, not a core feature. Many
// sites don't declare a theme-color at all, in which case we say so plainly
// rather than guessing — manual color selection always remains available.
router.get('/fetch-brand-color', async (req, res) => {
  const targetUrl = req.query.url;
  if (!targetUrl) return res.status(400).json({ error: 'url required' });

  let normalizedUrl = targetUrl;
  if (!/^https?:\/\//i.test(normalizedUrl)) normalizedUrl = `https://${normalizedUrl}`;

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 6000);
    const pageRes = await fetch(normalizedUrl, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; EaziconBrandFetch/1.0)' },
    });
    clearTimeout(timeout);
    if (!pageRes.ok) return res.json({ color: null, reason: 'site returned an error' });

    const html = await pageRes.text();
    const themeMatch = html.match(/<meta[^>]+name=["']theme-color["'][^>]+content=["'](#[0-9a-fA-F]{3,6})["']/i)
      || html.match(/<meta[^>]+content=["'](#[0-9a-fA-F]{3,6})["'][^>]+name=["']theme-color["']/i);
    if (themeMatch) return res.json({ color: themeMatch[1] });

    res.json({ color: null, reason: 'no theme-color meta tag found' });
  } catch (e) {
    res.json({ color: null, reason: 'could not fetch that site' });
  }
});

// PATCH /dashboard/hotels/:hotelId — update branding, plan, voice toggle, etc.
router.patch('/hotels/:hotelId', async (req, res) => {
  const hotel = await ownedHotel(req.account.accountId, req.params.hotelId);
  if (!hotel) return res.status(404).json({ error: 'not found' });
  const { name, propertyType, plan, planChoice, voiceReplyEnabled, branding, languages } = req.body;

  // A hotel can stop paying by itself, but the free month doesn't turn into the
  // old free plan. Anything else is recorded as a request and activated after
  // payment (npm run set-plan).
  const wantsChange = !!plan && plan !== hotel.plan;
  const newPlan = wantsChange && plan === 'free' && hotel.plan !== 'trial' ? 'free' : null;
  const requestedPlan = wantsChange && ['standard', 'premium'].includes(plan) ? plan : null;
  await query(
    `UPDATE hotels SET
       name = COALESCE($1, name),
       property_type = COALESCE($2, property_type),
       plan = COALESCE($3, plan),
       voice_reply_enabled = COALESCE($4, voice_reply_enabled),
       branding = COALESCE($5, branding),
       languages = COALESCE($6, languages),
       requested_plan = CASE WHEN $3::text = 'free' THEN NULL ELSE COALESCE($8, requested_plan) END,
       plan_choice = COALESCE($9, plan_choice)
     WHERE id = $7`,
    [name, propertyType, newPlan, voiceReplyEnabled, branding ? JSON.stringify(branding) : null, languages, hotel.id, requestedPlan, readPlanChoice(planChoice)]
  );
  res.json({ ok: true, plan: newPlan || hotel.plan, requestedPlan });
});

// PATCH /dashboard/hotels/:hotelId/whatsapp — separate endpoint so the
// enabled boolean can be set explicitly (COALESCE against null would make
// "turn it off" impossible to distinguish from "don't change it").
router.patch('/hotels/:hotelId/whatsapp', async (req, res) => {
  const hotel = await ownedHotel(req.account.accountId, req.params.hotelId);
  if (!hotel) return res.status(404).json({ error: 'not found' });
  const { phoneNumberId, accessToken, verifyToken, enabled, staffWhatsappNumber } = req.body;
  const appSecret = typeof req.body.appSecret === 'string' ? req.body.appSecret.trim() : '';
  if (enabled && !appSecret && !hotel.whatsapp_app_secret) {
    return res.status(400).json({ error: 'Add the App secret from your Meta app before you enable WhatsApp. Without it, anyone could send fake messages.' });
  }
  await query(
    `UPDATE hotels SET
       whatsapp_phone_number_id = COALESCE($1, whatsapp_phone_number_id),
       whatsapp_access_token = COALESCE($2, whatsapp_access_token),
       whatsapp_verify_token = COALESCE($3, whatsapp_verify_token),
       whatsapp_enabled = $4,
       staff_whatsapp_number = COALESCE($5, staff_whatsapp_number),
       whatsapp_app_secret = COALESCE($7, whatsapp_app_secret)
     WHERE id = $6`,
    [phoneNumberId || null, accessToken || null, verifyToken || null, !!enabled, staffWhatsappNumber || null, hotel.id, appSecret || null]
  );
  res.json({ ok: true });
});

// POST /dashboard/hotels/:hotelId/clear-data — wipes all conversations
// (messages cascade via FK), guest profiles, and resets the usage counter
// for this hotel. Meant for restarting testing with a clean slate, not for
// production use once real guests are chatting — there's no undo.
router.post('/hotels/:hotelId/clear-data', async (req, res) => {
  const hotel = await ownedHotel(req.account.accountId, req.params.hotelId);
  if (!hotel) return res.status(404).json({ error: 'not found' });
  await query('DELETE FROM conversations WHERE hotel_id = $1', [hotel.id]);
  await query('DELETE FROM guest_profiles WHERE hotel_id = $1', [hotel.id]);
  await query('DELETE FROM booking_requests WHERE hotel_id = $1', [hotel.id]);
  await query('UPDATE hotels SET usage_messages_month = 0, usage_reset_at = NOW() WHERE id = $1', [hotel.id]);
  res.json({ ok: true });
});

// GET /dashboard/hotels/:hotelId/knowledge
router.get('/hotels/:hotelId/knowledge', async (req, res) => {
  const hotel = await ownedHotel(req.account.accountId, req.params.hotelId);
  if (!hotel) return res.status(404).json({ error: 'not found' });
  const { rows } = await query(
    'SELECT * FROM knowledge_entries WHERE hotel_id = $1 ORDER BY created_at DESC',
    [hotel.id]
  );
  res.json({ entries: rows });
});

// POST /dashboard/hotels/:hotelId/knowledge
router.post('/hotels/:hotelId/knowledge', async (req, res) => {
  const hotel = await ownedHotel(req.account.accountId, req.params.hotelId);
  if (!hotel) return res.status(404).json({ error: 'not found' });
  const entry = readEntry(req.body);
  if (!entry) return res.status(400).json({ error: 'Question and answer are both required.' });
  const id = nanoid(12);
  await query(
    'INSERT INTO knowledge_entries (id, hotel_id, question, answer, keywords) VALUES ($1, $2, $3, $4, $5)',
    [id, hotel.id, entry.question, entry.answer, entry.keywords]
  );
  res.json({ id });
});

function readEntry(body) {
  const question = String(body.question || '').trim();
  const answer = String(body.answer || '').trim();
  const keywords = Array.isArray(body.keywords) ? body.keywords.map(k => String(k).trim()).filter(Boolean) : [];
  return question && answer ? { question, answer, keywords } : null;
}

router.patch('/knowledge/:entryId', async (req, res) => {
  const entry = readEntry(req.body);
  if (!entry) return res.status(400).json({ error: 'Question and answer are both required.' });
  const { rows } = await query(
    `UPDATE knowledge_entries SET question = $3, answer = $4, keywords = $5 WHERE id = $1
     AND hotel_id IN (SELECT id FROM hotels WHERE account_id = $2) RETURNING id`,
    [req.params.entryId, req.account.accountId, entry.question, entry.answer, entry.keywords]
  );
  if (!rows[0]) return res.status(404).json({ error: 'not found' });
  res.json({ ok: true });
});

router.delete('/knowledge/:entryId', async (req, res) => {
  const { rows } = await query(
    `DELETE FROM knowledge_entries WHERE id = $1
     AND hotel_id IN (SELECT id FROM hotels WHERE account_id = $2)
     RETURNING id`,
    [req.params.entryId, req.account.accountId]
  );
  if (!rows[0]) return res.status(404).json({ error: 'not found' });
  res.json({ ok: true });
});

// GET /dashboard/hotels/:hotelId/bookings — open requests first, by date
router.get('/hotels/:hotelId/bookings', async (req, res) => {
  const hotel = await ownedHotel(req.account.accountId, req.params.hotelId);
  if (!hotel) return res.status(404).json({ error: 'not found' });
  const { rows } = await query(
    `SELECT b.id, b.conversation_id, b.payload, b.status, b.staff_note, b.created_at, b.handled_at, c.guest_language
     FROM booking_requests b LEFT JOIN conversations c ON c.id = b.conversation_id
     WHERE b.hotel_id = $1
     ORDER BY (b.status = 'pending') DESC, CASE WHEN b.status = 'pending' THEN b.payload->>'date' END ASC, b.created_at DESC
     LIMIT 200`, [hotel.id]);
  // For open room requests: how many rooms Eazicon thinks are left.
  if (rows.some(b => b.status === 'pending' && b.payload.roomTypeId)) {
    const { rows: types } = await query('SELECT * FROM room_types WHERE hotel_id = $1', [hotel.id]);
    const stays = await confirmedStays(hotel.id);
    for (const b of rows) {
      const type = b.status === 'pending' && types.find(t => t.id === b.payload.roomTypeId);
      if (type) b.rooms_left = Math.max(0, roomsLeft(type, b.payload.checkIn, b.payload.checkOut, stays));
    }
  }
  res.json({ bookings: rows, pending: rows.filter(b => b.status === 'pending').length });
});

// POST /dashboard/bookings/:bookingId/confirm | decline | cancel — answers the guest in the chat
router.post('/bookings/:bookingId/:action(confirm|decline|cancel)', async (req, res) => {
  const result = await answerBooking({
    bookingId: req.params.bookingId,
    accountId: req.account.accountId,
    status: { confirm: 'confirmed', decline: 'declined', cancel: 'cancelled' }[req.params.action],
    note: req.body?.note,
    force: req.body?.force === true,
    deliver: deliverToGuest,
    toGuestLanguage: async (text, lang) => (!lang || lang === 'en' ? text : translate(text, lang).catch(() => text)),
  });
  if (result.error === 'not_found') return res.status(404).json({ error: 'not found' });
  if (result.error === 'full') return res.status(409).json({ error: 'full', left: result.left });
  if (result.error) return res.status(409).json({ error: 'already answered' });
  res.json(result);
});

// Room types
router.get('/hotels/:hotelId/rooms', async (req, res) => {
  const hotel = await ownedHotel(req.account.accountId, req.params.hotelId);
  if (!hotel) return res.status(404).json({ error: 'not found' });
  const { rows } = await query('SELECT * FROM room_types WHERE hotel_id = $1 AND active ORDER BY price NULLS LAST, name', [hotel.id]);
  res.json({ rooms: rows });
});

// Returns { error } when something is missing or impossible.
function readRoom(body) {
  const name = String(body.name || '').trim().slice(0, 80);
  const description = String(body.description || '').trim().slice(0, 300) || null;
  const whole = (v, max) => (Number.isInteger(Number(v)) && Number(v) >= 1 && Number(v) <= max ? Number(v) : null);
  const maxGuests = whole(body.maxGuests, 20);
  const quantity = whole(body.quantity, 500);
  const noPrice = body.price === null || body.price === undefined || body.price === '';
  const price = noPrice ? null : Number(body.price);
  const currency = ['USD', 'EUR', 'TZS'].includes(body.currency) ? body.currency : 'USD';
  if (!name) return { error: 'Give the room a name.' };
  if (!maxGuests || !quantity) return { error: 'Enter how many guests fit and how many rooms you have.' };
  if (price !== null && !(price >= 0 && price < 1e9)) return { error: 'Enter a valid price.' };
  return { values: [name, description, price, currency, maxGuests, quantity] };
}

router.post('/hotels/:hotelId/rooms', async (req, res) => {
  const hotel = await ownedHotel(req.account.accountId, req.params.hotelId);
  if (!hotel) return res.status(404).json({ error: 'not found' });
  const { error, values } = readRoom(req.body);
  if (error) return res.status(400).json({ error });
  const id = nanoid(12);
  await query(
    `INSERT INTO room_types (id, hotel_id, name, description, price, currency, max_guests, quantity)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [id, hotel.id, ...values]);
  res.json({ id });
});

// Bookings keep the room name and price they were made with.
router.patch('/rooms/:roomId', async (req, res) => {
  const { error, values } = readRoom(req.body);
  if (error) return res.status(400).json({ error });
  const { rows } = await query(
    `UPDATE room_types SET name = $3, description = $4, price = $5, currency = $6, max_guests = $7, quantity = $8
     WHERE id = $1 AND active AND hotel_id IN (SELECT id FROM hotels WHERE account_id = $2) RETURNING id`,
    [req.params.roomId, req.account.accountId, ...values]);
  if (!rows[0]) return res.status(404).json({ error: 'not found' });
  res.json({ ok: true });
});

// Hidden rather than deleted: past bookings still point to it.
router.delete('/rooms/:roomId', async (req, res) => {
  const { rows } = await query(
    `UPDATE room_types SET active = FALSE WHERE id = $1 AND active
     AND hotel_id IN (SELECT id FROM hotels WHERE account_id = $2) RETURNING id`, [req.params.roomId, req.account.accountId]);
  if (!rows[0]) return res.status(404).json({ error: 'not found' });
  res.json({ ok: true });
});

// GET /dashboard/hotels/:hotelId/operators
router.get('/hotels/:hotelId/operators', async (req, res) => {
  const hotel = await ownedHotel(req.account.accountId, req.params.hotelId);
  if (!hotel) return res.status(404).json({ error: 'not found' });
  const { rows } = await query('SELECT * FROM operators WHERE hotel_id = $1 ORDER BY partnered DESC, name', [hotel.id]);
  res.json({ operators: rows });
});

router.post('/hotels/:hotelId/operators', async (req, res) => {
  const hotel = await ownedHotel(req.account.accountId, req.params.hotelId);
  if (!hotel) return res.status(404).json({ error: 'not found' });
  const { name, category, tags, price, partnered, tier, durationDays } = req.body;
  if (!name || !category) return res.status(400).json({ error: 'name and category required' });
  const id = nanoid(12);
  await query(
    `INSERT INTO operators (id, hotel_id, name, category, tags, price, partnered, tier, duration_days)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [id, hotel.id, name, category, tags || [category], price || null, !!partnered, tier || null, durationDays || 1]
  );
  res.json({ id });
});

router.patch('/operators/:operatorId', async (req, res) => {
  const { name, category, price, partnered, tier, durationDays } = req.body;
  if (!name || !category) return res.status(400).json({ error: 'name and category required' });
  const { rows } = await query(
    `UPDATE operators SET name = $3, tags = CASE WHEN category = $4 THEN tags ELSE ARRAY[$4::text] END, category = $4,
       price = $5, partnered = $6, tier = $7, duration_days = $8
     WHERE id = $1 AND hotel_id IN (SELECT id FROM hotels WHERE account_id = $2) RETURNING id`,
    [req.params.operatorId, req.account.accountId, name, category, price || null, !!partnered, tier || null, durationDays || 1]
  );
  if (!rows[0]) return res.status(404).json({ error: 'not found' });
  res.json({ ok: true });
});

router.delete('/operators/:operatorId', async (req, res) => {
  const { rows } = await query(
    `DELETE FROM operators WHERE id = $1
     AND hotel_id IN (SELECT id FROM hotels WHERE account_id = $2)
     RETURNING id`,
    [req.params.operatorId, req.account.accountId]
  );
  if (!rows[0]) return res.status(404).json({ error: 'not found' });
  res.json({ ok: true });
});

// GET /dashboard/hotels/:hotelId/discovery-questions
router.get('/hotels/:hotelId/discovery-questions', async (req, res) => {
  const hotel = await ownedHotel(req.account.accountId, req.params.hotelId);
  if (!hotel) return res.status(404).json({ error: 'not found' });
  const { rows } = await query(
    'SELECT * FROM discovery_questions WHERE hotel_id = $1 ORDER BY sort_order ASC, created_at ASC',
    [hotel.id]
  );
  res.json({ questions: rows });
});

// POST /dashboard/hotels/:hotelId/discovery-questions
router.post('/hotels/:hotelId/discovery-questions', async (req, res) => {
  const hotel = await ownedHotel(req.account.accountId, req.params.hotelId);
  if (!hotel) return res.status(404).json({ error: 'not found' });
  const { question } = req.body;
  if (!question || !question.trim()) return res.status(400).json({ error: 'question required' });
  const { rows: countRows } = await query('SELECT COUNT(*) FROM discovery_questions WHERE hotel_id = $1', [hotel.id]);
  const id = nanoid(12);
  await query(
    'INSERT INTO discovery_questions (id, hotel_id, question, sort_order) VALUES ($1, $2, $3, $4)',
    [id, hotel.id, question.trim(), parseInt(countRows[0].count, 10)]
  );
  res.json({ id });
});

router.patch('/discovery-questions/:questionId', async (req, res) => {
  const question = String(req.body.question || '').trim();
  if (!question) return res.status(400).json({ error: 'question required' });
  const { rows } = await query(
    `UPDATE discovery_questions SET question = $3 WHERE id = $1
     AND hotel_id IN (SELECT id FROM hotels WHERE account_id = $2) RETURNING id`,
    [req.params.questionId, req.account.accountId, question]
  );
  if (!rows[0]) return res.status(404).json({ error: 'not found' });
  res.json({ ok: true });
});

router.delete('/discovery-questions/:questionId', async (req, res) => {
  const { rows } = await query(
    `DELETE FROM discovery_questions WHERE id = $1
     AND hotel_id IN (SELECT id FROM hotels WHERE account_id = $2)
     RETURNING id`,
    [req.params.questionId, req.account.accountId]
  );
  if (!rows[0]) return res.status(404).json({ error: 'not found' });
  res.json({ ok: true });
});


router.get('/hotels/:hotelId/queue', async (req, res) => {
  const hotel = await ownedHotel(req.account.accountId, req.params.hotelId);
  if (!hotel) return res.status(404).json({ error: 'not found' });
  const { rows } = await query(
    `SELECT m.*, c.guest_session, c.guest_language, c.channel, c.ai_paused
     FROM messages m
     JOIN conversations c ON c.id = m.conversation_id
     WHERE c.hotel_id = $1 AND m.role IN ('guest', 'note')
     ORDER BY m.created_at DESC LIMIT 100`,
    [hotel.id]
  );
  // Two different counts, deliberately kept separate:
  //   recentCounts   — how many of each tier arrived in the last 24h (a
  //                    historical/throughput number, never goes down)
  //   pendingCounts  — how many are CURRENTLY outstanding (approval_status
  //                    = 'pending'), which is what "Needs attention" and
  //                    "Urgent" on the dashboard should actually reflect —
  //                    this is the number that should shrink as staff
  //                    dismiss or approve items.
  const { rows: recentRows } = await query(
    `SELECT tier, COUNT(*) FROM messages m
     JOIN conversations c ON c.id = m.conversation_id
     WHERE c.hotel_id = $1 AND m.created_at > NOW() - INTERVAL '24 hours'
     GROUP BY tier`,
    [hotel.id]
  );
  const { rows: pendingRows } = await query(
    `SELECT tier, COUNT(*) FROM messages m
     JOIN conversations c ON c.id = m.conversation_id
     WHERE c.hotel_id = $1 AND m.approval_status = 'pending'
     GROUP BY tier`,
    [hotel.id]
  );
  // What guests wrote in the last 24 hours, by how it was handled.
  const { rows: day } = await query(
    `SELECT CASE WHEN m.tier IN ('auto', 'itinerary', 'booking') THEN 'auto'
                 WHEN m.tier IN ('urgent', 'human_requested') THEN m.tier ELSE 'needs_approval' END AS kind,
            COUNT(*)::int AS count
     FROM messages m
     JOIN conversations c ON c.id = m.conversation_id
     WHERE c.hotel_id = $1 AND m.role = 'guest' AND m.created_at > NOW() - INTERVAL '24 hours'
     GROUP BY kind`,
    [hotel.id]
  );
  res.json({
    day: Object.fromEntries(day.map(r => [r.kind, r.count])),
    messages: rows,
    counts: Object.fromEntries(recentRows.map(r => [r.tier, parseInt(r.count, 10)])),
    pendingCounts: Object.fromEntries(pendingRows.map(r => [r.tier, parseInt(r.count, 10)])),
  });
});

// Maps the dashboard's range selector ('week'|'month'|'year'|'all') to an
// actual cutoff timestamp for filtering guest_profiles by last_seen.
function rangeToCutoff(range) {
  const now = Date.now();
  if (range === 'week') return new Date(now - 7 * 24 * 60 * 60 * 1000);
  if (range === 'month') return new Date(now - 30 * 24 * 60 * 60 * 1000);
  if (range === 'year') return new Date(now - 365 * 24 * 60 * 60 * 1000);
  return null; // 'all' or unrecognized — no filter
}

// GET /dashboard/hotels/:hotelId/insights — aggregate language/interest
// patterns across guests this property has talked to. Powers the
// "Guest insights" dashboard tab. ?range= scopes to guests active within
// that window (week/month/year/all, default all).
router.get('/hotels/:hotelId/insights', async (req, res) => {
  const hotel = await ownedHotel(req.account.accountId, req.params.hotelId);
  if (!hotel) return res.status(404).json({ error: 'not found' });
  const cutoff = rangeToCutoff(req.query.range);
  const insights = await guestProfile.getInsights(hotel.id, cutoff);
  res.json(insights);
});

// GET /dashboard/hotels/:hotelId/guests — individual guest profiles, most
// recently active first. Each row is one anonymous guest session with their
// primary language, top interest, and activity counts — not a name or any
// PII, just the behavior pattern. ?range= same scoping as insights above.
router.get('/hotels/:hotelId/guests', async (req, res) => {
  const hotel = await ownedHotel(req.account.accountId, req.params.hotelId);
  if (!hotel) return res.status(404).json({ error: 'not found' });
  const cutoff = rangeToCutoff(req.query.range);
  const guests = await guestProfile.listGuests(hotel.id, 100, cutoff);
  res.json({ guests });
});

// GET /dashboard/conversations/:conversationId/messages — full thread, ordered
// chronologically, with both original-language text and English translations
// on every row. Used by the "View full conversation" expand in the queue so a
// manager can double-check what a guest actually said if a tier looks off.
router.get('/conversations/:conversationId/messages', async (req, res) => {
  const { rows } = await query(
    `SELECT m.* FROM messages m
     JOIN conversations c ON c.id = m.conversation_id
     JOIN hotels h ON h.id = c.hotel_id
     WHERE m.conversation_id = $1 AND h.account_id = $2
     ORDER BY m.created_at ASC`,
    [req.params.conversationId, req.account.accountId]
  );
  const { rows: convRows } = await query(
    `SELECT c.ai_paused, c.guest_session, c.guest_language, c.channel FROM conversations c
     JOIN hotels h ON h.id = c.hotel_id
     WHERE c.id = $1 AND h.account_id = $2`,
    [req.params.conversationId, req.account.accountId]
  );
  res.json({ messages: rows, aiPaused: convRows[0]?.ai_paused || false, guestSession: convRows[0]?.guest_session || null, language: convRows[0]?.guest_language || null, channel: convRows[0]?.channel || null });
});

// POST /dashboard/conversations/:conversationId/reply — lets staff type
// directly into a conversation instead of only approving pre-drafted
// replies. Covers urgent/human_requested items (which never had a draft to
// begin with) and any case where staff just want to jump in themselves.
// Staff write in English; this auto-translates into whatever language the
// conversation is tagged with (guest_language, now reliably populated —
// see resolver.js) so the guest reads it in their own language, same as
// every other reply in the app.
router.post('/conversations/:conversationId/reply', async (req, res) => {
  const { text } = req.body;
  if (!text || !text.trim()) return res.status(400).json({ error: 'text required' });

  const { rows: convRows } = await query(
    `SELECT c.* FROM conversations c
     JOIN hotels h ON h.id = c.hotel_id
     WHERE c.id = $1 AND h.account_id = $2`,
    [req.params.conversationId, req.account.accountId]
  );
  const conversation = convRows[0];
  if (!conversation) return res.status(404).json({ error: 'not found' });

  const guestLang = conversation.guest_language;
  let translated = text.trim();
  if (guestLang && guestLang !== 'en') {
    try { translated = await translate(text.trim(), guestLang); }
    catch { /* fall back to English if translation fails — better than dropping the reply */ }
  }

  const delivery = await deliverToGuest(conversation.id, translated);
  if (!delivery.ok) return res.status(502).json({ error: delivery.reason });

  await query(
    `INSERT INTO messages (id, conversation_id, role, content_original, content_english, tier, approval_status, created_at)
     VALUES ($1, $2, 'staff', $3, $4, 'auto', 'sent', NOW())`,
    [nanoid(12), req.params.conversationId, translated, text.trim()]
  );
  await query('UPDATE conversations SET updated_at = NOW() WHERE id = $1', [req.params.conversationId]);

  res.json({ ok: true, sentText: translated });
});

// POST /dashboard/conversations/:conversationId/resume-ai — explicit action
// to hand a conversation back to the AI after a human took over. Kept
// separate from "mark resolved" (dismiss) deliberately: those are different
// decisions — a manager might resolve an item in the queue while still
// wanting to finish the conversation manually, or resume the AI without
// formally closing anything out.
router.post('/conversations/:conversationId/resume-ai', async (req, res) => {
  const { rows } = await query(
    `UPDATE conversations c SET ai_paused = FALSE
     FROM hotels h
     WHERE c.id = $1 AND c.hotel_id = h.id AND h.account_id = $2
     RETURNING c.id`,
    [req.params.conversationId, req.account.accountId]
  );
  if (!rows.length) return res.status(404).json({ error: 'not found' });
  res.json({ ok: true });
});

// POST /dashboard/messages/:messageId/approve — staff approves (or edits) a draft
router.post('/messages/:messageId/approve', async (req, res) => {
  const { editedText } = req.body;
  const { rows } = await query(
    `SELECT m.*, c.hotel_id, c.guest_language FROM messages m
     JOIN conversations c ON c.id = m.conversation_id
     WHERE m.id = $1 AND c.hotel_id IN (SELECT id FROM hotels WHERE account_id = $2)`,
    [req.params.messageId, req.account.accountId]
  );
  const msg = rows[0];
  if (!msg) return res.status(404).json({ error: 'not found' });

  const finalText = editedText || msg.approval_draft;
  if (!finalText) return res.status(400).json({ error: 'Write a reply first.' });

  // Drafts are always written in English (staff read/approve in English —
  // see the classification prompt) — translate into the guest's language
  // before it's actually sent, same as every other reply path in the app.
  // Without this, approving a draft sent the raw English text straight to
  // guests regardless of what language they were chatting in.
  const guestLang = msg.guest_language;
  let translated = finalText;
  if (guestLang && guestLang !== 'en') {
    try { translated = await translate(finalText, guestLang); }
    catch { /* fall back to English if translation fails — better than dropping the reply */ }
  }

  const delivery = await deliverToGuest(msg.conversation_id, translated);
  if (!delivery.ok) return res.status(502).json({ error: delivery.reason });

  // Only now is it answered: an undelivered reply stays in the queue.
  await query(
    `UPDATE messages SET approval_status = $1, approval_draft = $2 WHERE id = $3`,
    [editedText ? 'edited' : 'approved', finalText, msg.id]
  );

  // Insert staff-sent reply message: content_original is what the guest
  // sees (translated), content_english is the original approved text
  // (for staff reviewing the thread later).
  await query(
    `INSERT INTO messages (id, conversation_id, role, content_original, content_english, tier, approval_status, created_at)
     VALUES ($1, $2, 'staff', $3, $4, 'auto', 'sent', NOW())`,
    [nanoid(12), msg.conversation_id, translated, finalText]
  );
  res.json({ ok: true, sentText: translated });
});

router.post('/messages/:messageId/dismiss', async (req, res) => {
  const result = await query(
    `UPDATE messages SET approval_status = 'dismissed'
     WHERE id = $1 AND conversation_id IN (
       SELECT c.id FROM conversations c
       JOIN hotels h ON h.id = c.hotel_id
       WHERE h.account_id = $2
     )
     RETURNING id`,
    [req.params.messageId, req.account.accountId]
  );
  if (!result.rows.length) return res.status(404).json({ error: 'not found' });
  res.json({ ok: true });
});

// POST /dashboard/messages/bulk-dismiss — dismiss several queue items in one
// request, backing the dashboard's "select all" + multi-dismiss control.
router.post('/messages/bulk-dismiss', async (req, res) => {
  const { ids } = req.body;
  if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ error: 'ids array required' });
  const result = await query(
    `UPDATE messages SET approval_status = 'dismissed'
     WHERE id = ANY($1::text[]) AND conversation_id IN (
       SELECT c.id FROM conversations c
       JOIN hotels h ON h.id = c.hotel_id
       WHERE h.account_id = $2
     )
     RETURNING id`,
    [ids, req.account.accountId]
  );
  res.json({ ok: true, dismissed: result.rows.length });
});

module.exports = router;
