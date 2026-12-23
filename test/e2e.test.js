// Runs the real server against a real database, with a stand-in AI.
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const { Client } = require('pg');

const DATABASE_URL = process.env.TEST_DATABASE_URL;

test('guest and plan flows', { skip: !DATABASE_URL && 'TEST_DATABASE_URL not set' }, async (t) => {
  let aiCalls = [];
  let aiDown = false;
  let aiBooking = null;
  const readings = []; // what the AI reads from each WhatsApp answer
  const sent = []; // messages our server sends through WhatsApp
  let waClosed = false;
  const wa = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      if (waClosed) { res.statusCode = 400; return res.end('{"error":{"code":131047}}'); }
      const m = JSON.parse(body);
      sent.push({ to: m.to, text: m.text.body });
      res.end(JSON.stringify({ messages: [{ id: `wamid${sent.length}` }] }));
    });
  });
  await new Promise(r => wa.listen(0, '127.0.0.1', r));
  const classified = [];
  const ai = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      if (aiDown) { res.statusCode = 429; return res.end('rate limited'); }
      const b = JSON.parse(body);
      const reply = (text) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ choices: [{ message: { content: text } }] })); };
      aiCalls.push({ model: b.model, auth: req.headers.authorization });
      const classify = b.messages[0].content.includes('Classify');
      const ask = b.messages[1].content;
      if (classify) classified.push(ask);
      if (b.messages[0].content.includes('one question at a time')) return reply(JSON.stringify(readings.shift() || { intent: 'answer' }));
      if (b.messages[0].content.includes('two-letter code')) return reply(/[ąęłśćż]|Kifungua|Tutafika|Moto/i.test(ask) ? 'sw' : 'en');
      if (b.messages[0].content.includes('to English')) {
        return reply(ask.includes('Kifungua') ? 'What time is breakfast?' : ask.includes('Moto') ? 'There is a fire in my room!' : 'We arrive tomorrow at 11:00 PM.');
      }
      const content = classify ? JSON.stringify(aiBooking ? { tier: 'booking', reply: '', booking: aiBooking } : { tier: 'auto', detectedLanguage: 'en', reply: 'Checkout is at 11.' }) : 'translated';
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { content } }] }));
    });
  });
  await new Promise(r => ai.listen(0, '127.0.0.1', r));

  const port = 39217;
  const env = {
    ...process.env, DATABASE_URL, DATABASE_SSL: 'false', JWT_SECRET: 'test', OWNER_ACCOUNT_ID: 'owner-id', PORT: String(port), NODE_ENV: 'test',
    AI_PROVIDER: 'custom', AI_BASE_URL: `http://127.0.0.1:${ai.address().port}/v1`, AI_API_KEY: 'key', AI_MODEL: 'stub-model', AI_TRANSLATE_MODEL: '',
    TRANSLATION_PROVIDER: 'groq', WHATSAPP_API_BASE: `http://127.0.0.1:${wa.address().port}`,
  };
  const root = require('node:path').join(__dirname, '..');
  execFileSync('node', ['src/db/migrate.js'], { env, cwd: root });
  execFileSync('node', ['src/db/migrate.js'], { env, cwd: root }); // safe to re-run
  const server = spawn('node', ['src/server.js'], { env, cwd: root, stdio: 'ignore' });
  const db = new Client({ connectionString: DATABASE_URL });
  await db.connect();
  t.after(async () => { server.kill(); ai.close(); wa.close(); await db.end(); });

  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i++) {
    if (await fetch(`${base}/health`).then(r => r.ok, () => false)) break;
    await new Promise(r => setTimeout(r, 100));
  }
  const call = async (method, path, body, token) => {
    const r = await fetch(base + path, {
      method, body: body && JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) },
    });
    return { status: r.status, body: await r.json() };
  };
  const hotelRow = async id => (await db.query('SELECT * FROM hotels WHERE id=$1', [id])).rows[0];

  const email = `t${Date.now()}@example.com`;
  const signup = await call('POST', '/auth/signup', { email, password: 'password1', propertyName: 'Test Hotel', plan: 'premium', planChoice: { rooms: 22, voice: true, yearly: true } });
  assert.equal(signup.status, 200);
  const { hotelId, token } = signup.body;
  const say = (guestMessage, sessionId) => call('POST', '/message', { hotelId, guestMessage, sessionId });

  await t.test('signup starts the free month and cannot grant a paid plan', async () => {
    const h = await hotelRow(hotelId);
    assert.equal(h.plan, 'trial');
    assert.ok(h.trial_started_at);
    assert.equal(h.requested_plan, 'premium');
    assert.deepEqual(h.plan_choice, { rooms: 22, voice: true, yearly: true });
  });

  await t.test('duplicate signup leaves nothing behind', async () => {
    const again = await call('POST', '/auth/signup', { email, password: 'password1', propertyName: 'Dup' });
    assert.equal(again.status, 409);
    assert.equal((await db.query("SELECT 1 FROM hotels WHERE name='Dup'")).rowCount, 0);
  });

  await t.test('settings cannot grant a paid plan, but still save', async () => {
    const r = await call('PATCH', `/dashboard/hotels/${hotelId}`, { plan: 'standard', planChoice: { rooms: 8 }, name: 'Renamed' }, token);
    assert.equal(r.body.plan, 'trial');
    const h = await hotelRow(hotelId);
    assert.equal(h.plan, 'trial');
    assert.deepEqual(h.plan_choice, { rooms: 8, voice: false, yearly: false });
    assert.equal(h.requested_plan, 'standard');
    assert.equal(h.name, 'Renamed');
    await call('PATCH', `/dashboard/hotels/${hotelId}`, { planChoice: { rooms: 'many' } }, token);
    assert.equal((await hotelRow(hotelId)).plan_choice.rooms, 8);
    await call('PATCH', `/dashboard/hotels/${hotelId}`, { plan: 'free' }, token);
    assert.equal((await hotelRow(hotelId)).plan, 'trial');
  });

  await t.test('owner can activate, hotel can go back to free', async () => {
    execFileSync('node', ['src/db/setPlan.js', hotelId, 'premium'], { env, cwd: root });
    let h = await hotelRow(hotelId);
    assert.equal(h.plan, 'premium');
    assert.equal(h.requested_plan, null);
    await call('PATCH', `/dashboard/hotels/${hotelId}`, { plan: 'premium' }, token);
    assert.equal((await hotelRow(hotelId)).plan, 'premium');
    await call('PATCH', `/dashboard/hotels/${hotelId}`, { plan: 'free' }, token);
    assert.equal((await hotelRow(hotelId)).plan, 'free');
    await call('PATCH', `/dashboard/hotels/${hotelId}`, { plan: 'trial' }, token);
    assert.equal((await hotelRow(hotelId)).plan, 'free');
  });

  await call('POST', `/dashboard/hotels/${hotelId}/knowledge`, { question: 'What time is breakfast?', answer: 'Breakfast is 7 to 10.' }, token);

  await t.test('free plan: covered question is free, others use the configured AI', async () => {
    aiCalls = [];
    const b = await call('POST', '/message', { hotelId, guestMessage: 'What time is breakfast?', sessionId: 's1', guestLanguage: 'en' });
    assert.equal(b.body.guestReply, 'Breakfast is 7 to 10.');
    assert.equal(aiCalls.length, 0);
    const c = await say('What time is checkout?', 's1');
    assert.equal(c.status, 200);
    assert.equal(c.body.guestReply, 'Checkout is at 11.');
    assert.deepEqual(aiCalls[0], { model: 'stub-model', auth: 'Bearer key' });
  });

  await t.test('other languages are understood through English', async () => {
    const before = classified.length;
    const k = await say('Kifungua kinywa ni saa ngapi?', 's9');
    assert.equal(k.body.guestReplyEnglish, 'Breakfast is 7 to 10.');
    assert.equal(classified.length, before);
    const m = await say('Moto chumbani kwangu!', 's10');
    assert.equal(m.body.tier, 'urgent');
    assert.equal(classified.length, before);
    await say('Tutafika kesho saa tano usiku.', 's11');
    assert.equal(classified.at(-1), 'We arrive tomorrow at 11:00 PM.');
  });

  await t.test('booking: form from the AI, request, confirm once, answer in the chat', async () => {
    const op = await call('POST', `/dashboard/hotels/${hotelId}/operators`, { name: 'Reef Snorkeling', category: 'snorkel', price: 35, partnered: true }, token);
    const day = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);
    aiBooking = { activityId: op.body.id, date: day, people: 2 };
    const ask = { hotelId, guestMessage: 'Please book the snorkeling for 2', sessionId: 'b1', supportsBooking: true };
    const m = await call('POST', '/message', ask);
    assert.equal(m.body.tier, 'booking');
    assert.equal(m.body.booking.operatorId, op.body.id);
    assert.equal(m.body.booking.date, day);
    assert.equal(m.body.booking.options[0].commission, undefined);

    // What the AI invents is dropped, and a chat without the form never gets it.
    aiBooking = { activityId: 'made-up', date: '2020-01-01', people: 900 };
    const odd = await call('POST', '/message', { ...ask, sessionId: 'b2' });
    assert.deepEqual([odd.body.booking.operatorId, odd.body.booking.date, odd.body.booking.people], [null, null, null]);
    aiBooking = null;
    assert.notEqual((await call('POST', '/message', { ...ask, supportsBooking: undefined, sessionId: 'b3' })).body.tier, 'booking');

    const form = { hotelId, sessionId: 'b1', operatorId: op.body.id, date: day, people: 2, name: 'Asha', contact: 'Room 4', price: 1 };
    for (const [bad, error] of [[{ date: '2020-01-01' }, 'date'], [{ date: '2027-02-31' }, 'date'], [{ people: 0 }, 'people'], [{ name: ' ' }, 'name'], [{ contact: '' }, 'contact'], [{ operatorId: 'x' }, 'activity']]) {
      const r = await call('POST', '/booking', { ...form, ...bad });
      assert.equal(r.status, 400);
      assert.equal(r.body.error, error);
    }
    const both = await Promise.all([call('POST', '/booking', form), call('POST', '/booking', form)]);
    assert.equal(both[0].body.bookingId, both[1].body.bookingId); // a double tap is one booking
    const list = await call('GET', `/dashboard/hotels/${hotelId}/bookings`, null, token);
    assert.equal(list.body.pending, 1);
    assert.equal(list.body.bookings[0].payload.total, 70); // our price, not the browser's

    const id = list.body.bookings[0].id;
    const other = await call('POST', '/auth/signup', { email: `o${Date.now()}@example.com`, password: 'password1', propertyName: 'Other' });
    assert.equal((await call('POST', `/dashboard/bookings/${id}/confirm`, {}, other.body.token)).status, 404);
    assert.equal((await call('POST', `/dashboard/bookings/${id}/confirm`, { note: 'Pickup at 8 AM' }, token)).status, 200);
    assert.equal((await call('POST', `/dashboard/bookings/${id}/decline`, {}, token)).status, 409);
    const h = await (await fetch(`${base}/conversation-history?hotelId=${hotelId}&sessionId=b1`)).json();
    const last = h.messages.at(-1);
    assert.equal(last.role, 'staff');
    assert.match(last.content_original, /confirmed: Reef Snorkeling.*2 people\. Pickup at 8 AM\./);
  });

  const dayFrom = n => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

  await t.test('rooms: price, guest limit, last room and cancelling', async () => {
    const add = body => call('POST', `/dashboard/hotels/${hotelId}/rooms`, body, token);
    assert.equal((await add({ name: '', maxGuests: 2, quantity: 1 })).status, 400);
    const small = (await add({ name: 'Garden double', price: 80, maxGuests: 2, quantity: 1 })).body.id;
    const big = (await add({ name: 'Sea view suite', price: 120, maxGuests: 3, quantity: 2 })).body.id;

    aiBooking = { kind: 'room', roomTypeId: small, checkIn: dayFrom(10), checkOut: dayFrom(13), people: 2 };
    const m = await call('POST', '/message', { hotelId, guestMessage: 'Do you have a double room free?', sessionId: 'r1', supportsBooking: true });
    aiBooking = null;
    assert.equal(m.body.booking.kind, 'room');
    assert.equal(m.body.booking.checkOut, dayFrom(13));
    assert.equal(m.body.booking.rooms.length, 2);

    const stay = { hotelId, kind: 'room', roomTypeId: small, checkIn: dayFrom(10), checkOut: dayFrom(13), people: 2, rooms: 1, name: 'Asha', contact: '+255 700 000 001' };
    for (const [bad, error] of [[{ checkOut: dayFrom(10) }, 'checkOut'], [{ checkOut: dayFrom(90) }, 'checkOut'], [{ people: 3 }, 'too_many_guests'], [{ rooms: 2 }, 'rooms'], [{ roomTypeId: 'x' }, 'room'], [{ kind: 'upgrade' }, 'fromRoom']]) {
      assert.equal((await call('POST', '/booking', { ...stay, ...bad, sessionId: 'r1' })).body.error, error);
    }
    const a = (await call('POST', '/booking', { ...stay, sessionId: 'r1' })).body.bookingId;
    const b = (await call('POST', '/booking', { ...stay, checkIn: dayFrom(12), checkOut: dayFrom(14), sessionId: 'r2' })).body.bookingId;
    const next = (await call('POST', '/booking', { ...stay, checkIn: dayFrom(13), checkOut: dayFrom(15), sessionId: 'r3' })).body.bookingId;
    const bookings = async () => (await call('GET', `/dashboard/hotels/${hotelId}/bookings`, null, token)).body.bookings;
    assert.equal((await bookings()).find(x => x.id === a).payload.total, 240);

    // Two staff confirm the last room at the same moment: one wins.
    const both = await Promise.all([a, b].map(id => call('POST', `/dashboard/bookings/${id}/confirm`, {}, token)));
    assert.deepEqual(both.map(r => r.status).sort(), [200, 409]);
    const loser = both[0].status === 409 ? a : b;
    const winner = loser === a ? b : a;
    assert.equal(both.find(r => r.status === 409).body.error, 'full');
    assert.equal((await bookings()).find(x => x.id === loser).rooms_left, 0);
    if (winner === a) assert.equal((await bookings()).find(x => x.id === next).rooms_left, 1); // leaving and arriving on one day is fine
    assert.equal((await call('POST', `/dashboard/bookings/${winner}/cancel`, {}, token)).status, 200);
    assert.equal((await call('POST', `/dashboard/bookings/${loser}/confirm`, {}, token)).status, 200);
    assert.equal((await call('POST', `/dashboard/bookings/${next}/confirm`, { force: true }, token)).status, 200);

    const up = await call('POST', '/booking', { hotelId, sessionId: 'r4', kind: 'upgrade', fromRoomTypeId: small, roomTypeId: big, checkIn: dayFrom(1), checkOut: dayFrom(3), name: 'Juma', contact: 'Room 2' });
    const upgrade = (await bookings()).find(x => x.id === up.body.bookingId);
    assert.equal(upgrade.payload.total, 80);
    assert.match(up.body.requestText, /Upgrade from Garden double to Sea view suite/);
  });

  await t.test('WhatsApp: a booking by conversation, and the answer reaches the guest', async () => {
    const settings = { phoneNumberId: 'p', accessToken: 't', verifyToken: 'v', enabled: true, staffWhatsappNumber: '+255 700 000 999' };
    const noSecret = await call('PATCH', `/dashboard/hotels/${hotelId}/whatsapp`, settings, token);
    assert.equal(noSecret.status, 400);
    assert.match(noSecret.body.error, /App secret/);
    const post = (body, signature) => fetch(`${base}/webhooks/whatsapp/${hotelId}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(signature && { 'X-Hub-Signature-256': signature }) }, body });
    const sign = (body, secret = 'meta-secret') => `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`;
    const payload = (from, text) => JSON.stringify({ entry: [{ changes: [{ value: { messages: [{ type: 'text', from, text: { body: text } }] } }] }] });
    assert.equal((await post(payload('1', 'hi'), sign(payload('1', 'hi'), ''))).status, 401); // no secret saved yet
    assert.equal((await call('PATCH', `/dashboard/hotels/${hotelId}/whatsapp`, { ...settings, appSecret: ' meta-secret ' }, token)).status, 200);
    const shown = (await call('GET', '/dashboard/hotels', null, token)).body.hotels[0];
    assert.equal(shown.has_whatsapp_app_secret, true);
    assert.ok(!JSON.stringify(shown).includes('meta-secret'));

    // Unsigned, wrongly signed or altered messages are refused and leave no trace.
    const forged = payload('255799999999', 'Forged message');
    for (const signature of [undefined, 'sha256=00', sign(forged, 'wrong'), sign(payload('255799999999', 'Real message'))]) {
      assert.equal((await post(forged, signature)).status, 401);
    }
    assert.equal((await db.query("SELECT 1 FROM messages WHERE content_original = 'Forged message'")).rowCount, 0);
    const guest = '255711222333';
    const write = async (text) => {
      const before = sent.length;
      const body = payload(guest, text);
      assert.equal((await post(body, sign(body))).status, 200);
      for (let i = 0; i < 60 && !sent.slice(before).some(m => m.to === guest); i++) await new Promise(r => setTimeout(r, 50));
      return sent.slice(before).filter(m => m.to === guest).at(-1)?.text;
    };
    const rooms = (await call('GET', `/dashboard/hotels/${hotelId}/rooms`, null, token)).body.rooms;

    aiBooking = { kind: 'room', checkIn: dayFrom(20) };
    const first = await write('I want to book a room');
    aiBooking = null;
    assert.match(first, /Which room.*\n\n1\. Garden double, 80 USD per night\n2\. Sea view suite/s);
    assert.match(await write('2'), /What day do you leave/);
    readings.push({ intent: 'answer', checkOut: dayFrom(19) }); // before arrival: asked again
    assert.match(await write('the day before'), /can't use that date.*What day do you leave/s);
    readings.push({ intent: 'answer', checkOut: dayFrom(22) });
    assert.match(await write('two nights'), /How many people/);
    readings.push({ intent: 'answer', people: 5 });
    readings.push({ intent: 'answer', people: 3 });
    assert.match(await write('we are five'), /up to 3 guests.*How many people/s);
    assert.match(await write('three then'), /name/);
    readings.push({ intent: 'answer', name: 'Neema' });
    assert.match(await write('Neema'), /Sea view suite.*2 nights, 3 guests\. Name: Neema\. Total: 240 USD.*yes or no/s);

    // A different question is answered, and the booking is still there.
    readings.push({ intent: 'other' });
    assert.match(await write('What time is breakfast?'), /7 to 10/);
    readings.push({ intent: 'yes' });
    assert.match(await write('yes'), /not confirmed yet/);
    assert.ok(sent.some(m => m.to !== guest && /New booking request.*Neema.*\+255711222333/s.test(m.text)));

    const made = (await call('GET', `/dashboard/hotels/${hotelId}/bookings`, null, token)).body.bookings.find(b => b.payload.name === 'Neema');
    assert.equal(made.payload.roomTypeId, rooms.find(r => r.name === 'Sea view suite').id);
    const ok = await call('POST', `/dashboard/bookings/${made.id}/confirm`, {}, token);
    assert.equal(ok.body.delivered, true);
    assert.match(sent.at(-1).text, /Your booking is confirmed: Sea view suite/);

    // Staff replies reach WhatsApp guests, and a closed window is reported.
    const reply = () => call('POST', `/dashboard/conversations/${made.conversation_id}/reply`, { text: 'See you soon' }, token);
    assert.equal((await reply()).status, 200);
    assert.deepEqual(sent.at(-1), { to: guest, text: 'See you soon' });
    waClosed = true;
    const late = await reply();
    assert.equal(late.status, 502);
    assert.match(late.body.error, /24 hours/);
    const cancel = await call('POST', `/dashboard/bookings/${made.id}/cancel`, {}, token);
    assert.equal(cancel.body.delivered, false);
    waClosed = false;

    // Changing one's mind sends nothing; three unclear answers bring in staff.
    aiBooking = { kind: 'room' };
    await write('Book me a room');
    readings.push({ intent: 'cancel' });
    assert.match(await write('never mind'), /not sent anything/);
    await write('Book me a room');
    aiBooking = null;
    assert.match(await write('hmm'), /didn't understand/);
    await write('hmm');
    assert.match(await write('hmm'), /Let me check on that/);
    await call('PATCH', `/dashboard/hotels/${hotelId}/whatsapp`, { enabled: false }, token);
  });

  await t.test('contact page: saved for the owner only, spam kept out', async () => {
    const good = { firstName: 'Asha', lastName: 'Juma', email: 'asha@example.com', property: 'Sea House', topic: 'Demo request', message: 'Hello\n<b>there</b>' };
    const send = (extra) => call('POST', '/contact', { ...good, ...extra });
    for (const bad of [{ firstName: '', lastName: '' }, { email: 'nope' }, { message: '  ' }, { message: 'x'.repeat(5001) }, { message: { a: 1 } }]) {
      assert.equal((await send(bad)).status, 400);
    }
    assert.equal((await send({ website: 'http://spam.example' })).status, 200); // a bot is told nothing
    assert.equal((await db.query('SELECT 1 FROM contact_messages')).rowCount, 0);
    for (let i = 0; i < 5; i++) assert.equal((await send()).status, 200);
    assert.equal((await send()).status, 429);

    assert.equal((await call('GET', '/dashboard/contact-messages', null, token)).status, 404); // a hotel
    assert.equal((await call('GET', '/dashboard/hotels', null, token)).body.isOwner, false);
    const owner = require('jsonwebtoken').sign({ accountId: 'owner-id' }, 'test');
    assert.equal((await call('GET', '/dashboard/hotels', null, owner)).body.isOwner, true);
    const inbox = (await call('GET', '/dashboard/contact-messages', null, owner)).body;
    assert.equal(inbox.open, 5);
    assert.equal(inbox.messages[0].name, 'Asha Juma');
    assert.equal(inbox.messages[0].message, good.message);
    assert.equal((await call('POST', `/dashboard/contact-messages/${inbox.messages[0].id}/done`, {}, token)).status, 404);
    assert.equal((await call('POST', `/dashboard/contact-messages/${inbox.messages[0].id}/done`, {}, owner)).status, 200);
    assert.equal((await call('GET', '/dashboard/contact-messages', null, owner)).body.open, 4);
  });

  await t.test('admin: only the owner sees every hotel and changes plans', async () => {
    const owner = require('jsonwebtoken').sign({ accountId: 'owner-id' }, 'test');
    const url = `/admin/hotels/${hotelId}/plan`;
    const saved = (await db.query('SELECT plan, plan_choice, requested_plan, trial_started_at FROM hotels WHERE id = $1', [hotelId])).rows[0];
    assert.equal((await call('GET', '/admin/hotels')).status, 401);
    assert.equal((await call('GET', '/admin/hotels', null, token)).status, 404); // a hotel
    assert.equal((await call('PATCH', url, { plan: 'standard', rooms: 10 }, token)).status, 404);

    const list = (await call('GET', '/admin/hotels', null, owner)).body;
    const mine = list.hotels.find(h => h.id === hotelId);
    assert.equal(list.days.length, 14);
    assert.equal(mine.daily.length, 14);
    assert.ok(mine.messages > 0 && mine.daily.at(-1) + mine.daily.at(-2) === mine.messages);
    for (const secret of ['password_hash', 'api_key', 'whatsapp_access_token']) assert.ok(!(secret in mine));

    const change = async (body) => (await call('PATCH', url, body, owner)).body.hotel;
    const daysFree = (h) => Math.round((new Date(h.trial_ends_at) - Date.now()) / 86400000);
    let h = await change({ plan: 'standard', rooms: 20, yearly: true });
    assert.deepEqual([h.plan, h.price, h.requested_plan], ['standard', 490, null]);
    assert.equal(Math.round(h.monthly), 41);
    assert.equal(daysFree(await change({ plan: 'trial', days: 7 })), 7);   // from today
    assert.equal(daysFree(await change({ plan: 'trial', days: 14 })), 21); // added to what is left
    assert.equal((await change({ plan: 'free' })).plan, 'free');
    for (const bad of [{ plan: 'gold' }, { plan: 'standard' }, { plan: 'trial', days: 0 }, { plan: 'trial', days: '7' }, {}]) {
      assert.equal((await call('PATCH', url, bad, owner)).status, 400);
    }
    assert.equal((await call('PATCH', '/admin/hotels/nobody/plan', { plan: 'free' }, owner)).status, 404);
    await db.query('UPDATE hotels SET plan = $2, plan_choice = $3, requested_plan = $4, trial_started_at = $5 WHERE id = $1',
      [hotelId, saved.plan, saved.plan_choice, saved.requested_plan, saved.trial_started_at]);
  });

  await t.test('trip planner: a note for staff never shows in the guest chat', async () => {
    const r = await call('POST', '/itinerary', { hotelId, sessionId: 'n1', interests: ['nightlife'], guestLanguage: 'ru' });
    assert.equal(r.status, 200);
    assert.ok(r.body.emptyMessage);
    const h = await (await fetch(`${base}/conversation-history?hotelId=${hotelId}&sessionId=n1`)).json();
    assert.ok(!h.messages.some(m => /no matching operator/.test(m.content_original)));
    const q = await call('GET', `/dashboard/hotels/${hotelId}/queue`, null, token);
    const note = q.body.messages.find(m => m.guest_session === 'n1');
    assert.equal(note.role, 'note');
    assert.match(note.content_english, /no matching operator on file: nightlife/);
  });

  await t.test('AI outage: guest gets a holding reply and staff get the message', async () => {
    aiDown = true;
    const r = await say('Can I bring my dog?', 's2');
    aiDown = false;
    assert.equal(r.status, 200);
    assert.equal(r.body.tier, 'needs_approval');
  });

  await t.test('past the limit: no AI spend, messages still reach staff', async () => {
    await db.query('UPDATE hotels SET usage_messages_month=150, usage_reset_at=NOW() WHERE id=$1', [hotelId]);
    aiCalls = [];
    const a = await say('Can I have a late checkout?', 's3');
    assert.match(a.body.guestReply, /message limit/);
    const u = await say('There is a fire in my room', 's3');
    assert.equal(u.body.tier, 'urgent');
    assert.equal(aiCalls.length, 0);
    const q = (await call('GET', `/dashboard/hotels/${hotelId}/queue`, null, token)).body;
    const pending = q.messages.filter(m => m.approval_status === 'pending').map(m => m.content_original);
    const { rows: wrote } = await db.query("SELECT COUNT(*)::int AS n FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.hotel_id = $1 AND m.role = 'guest' AND m.created_at > NOW() - INTERVAL '24 hours'", [hotelId]);
    assert.deepEqual(Object.keys(q.day).filter(k => !['auto', 'needs_approval', 'urgent', 'human_requested'].includes(k)), []);
    assert.ok(q.day.urgent >= 1);
    assert.equal(Object.values(q.day).reduce((a, b) => a + b, 0), wrote[0].n);
    for (const m of ['Can I bring my dog?', 'Can I have a late checkout?', 'There is a fire in my room']) assert.ok(pending.includes(m), m);
  });

  await t.test('a new month unlocks the hotel and restarts the count', async () => {
    await db.query("UPDATE hotels SET usage_reset_at=NOW() - INTERVAL '40 days' WHERE id=$1", [hotelId]);
    const r = await say('What time is checkout?', 's4');
    assert.equal(r.body.guestReply, 'Checkout is at 11.');
    assert.equal((await hotelRow(hotelId)).usage_messages_month, 1);
  });

  await t.test('saved rooms, answers, questions and operators can be edited, only by their hotel', async () => {
    const other = (await call('POST', '/auth/signup', { email: `o${Date.now()}@example.com`, password: 'password1', propertyName: 'Other Hotel' })).body;
    const cases = [
      ['rooms', 'room_types', { name: 'Twin', price: 50, currency: 'USD', maxGuests: 2, quantity: 1 }, { name: 'Twin deluxe', price: '', currency: 'EUR', maxGuests: 3, quantity: 4 }, { name: 'Twin deluxe', price: null, currency: 'EUR', max_guests: 3, quantity: 4 }],
      ['knowledge', 'knowledge_entries', { question: 'Is there a gym?', answer: 'No.' }, { question: 'Is there a gym?', answer: 'Yes, from 6.', keywords: ['fitness'] }, { answer: 'Yes, from 6.', keywords: ['fitness'] }],
      ['discovery-questions', 'discovery_questions', { question: 'Any allergies?' }, { question: 'Any food allergies?' }, { question: 'Any food allergies?' }],
      ['operators', 'operators', { name: 'Old name', category: 'spa', tags: ['spa', 'relax'], price: 20 }, { name: 'New name', category: 'spa', price: 25, partnered: true, durationDays: 2 }, { name: 'New name', price: '25.00', partnered: true, duration_days: 2, tags: ['spa', 'relax'] }],
    ];
    for (const [path, table, first, change, saved] of cases) {
      const { id } = (await call('POST', `/dashboard/hotels/${hotelId}/${path}`, first, token)).body;
      const row = async () => (await db.query(`SELECT * FROM ${table} WHERE id = $1`, [id])).rows[0];
      const before = await row();
      assert.equal((await call('PATCH', `/dashboard/${path}/${id}`, change, other.token)).status, 404, path);
      assert.equal((await call('PATCH', `/dashboard/${path}/${id}`, {}, token)).status, 400, path);
      assert.deepEqual(await row(), before, path);
      assert.equal((await call('PATCH', `/dashboard/${path}/${id}`, change, token)).status, 200, path);
      const after = await row();
      for (const key in saved) assert.deepEqual(after[key], saved[key], `${path} ${key}`);
      assert.equal((await call('DELETE', `/dashboard/${path}/${id}`, null, token)).status, 200, path);
    }
  });

  await t.test('every table has row level security on', async () => {
    const { rows } = await db.query("SELECT relname FROM pg_class WHERE relkind='r' AND relnamespace='public'::regnamespace AND NOT relrowsecurity");
    assert.deepEqual(rows, []);
  });
});

test('the server survives a database outage', async (t) => {
  const port = 39218;
  const env = { ...process.env, PORT: String(port), JWT_SECRET: 'test', NODE_ENV: 'test', DATABASE_SSL: 'false', DATABASE_URL: 'postgres://x@127.0.0.1:1/none' };
  const server = spawn('node', ['src/server.js'], { env, cwd: require('node:path').join(__dirname, '..'), stdio: 'ignore' });
  t.after(() => server.kill());
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i++) {
    if (await fetch(`${base}/health`).then(r => r.ok, () => false)) break;
    await new Promise(r => setTimeout(r, 100));
  }
  assert.equal((await fetch(`${base}/branding?hotelId=x`)).status, 500);
  const signin = await fetch(`${base}/auth/signin`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"email":"a@b.c","password":"password1"}' });
  assert.equal(signin.status, 500);
  assert.equal((await fetch(`${base}/health`)).status, 200);
});
