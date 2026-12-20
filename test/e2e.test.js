// Runs the real server against a real database, with a stand-in AI.
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { spawn, execFileSync } = require('node:child_process');
const { Client } = require('pg');

const DATABASE_URL = process.env.TEST_DATABASE_URL;

test('guest and plan flows', { skip: !DATABASE_URL && 'TEST_DATABASE_URL not set' }, async (t) => {
  let aiCalls = [];
  let aiDown = false;
  let aiBooking = null;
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
    ...process.env, DATABASE_URL, DATABASE_SSL: 'false', JWT_SECRET: 'test', PORT: String(port), NODE_ENV: 'test',
    AI_PROVIDER: 'custom', AI_BASE_URL: `http://127.0.0.1:${ai.address().port}/v1`, AI_API_KEY: 'key', AI_MODEL: 'stub-model', AI_TRANSLATE_MODEL: '',
    TRANSLATION_PROVIDER: 'groq',
  };
  const root = require('node:path').join(__dirname, '..');
  execFileSync('node', ['src/db/migrate.js'], { env, cwd: root });
  execFileSync('node', ['src/db/migrate.js'], { env, cwd: root }); // safe to re-run
  const server = spawn('node', ['src/server.js'], { env, cwd: root, stdio: 'ignore' });
  const db = new Client({ connectionString: DATABASE_URL });
  await db.connect();
  t.after(async () => { server.kill(); ai.close(); await db.end(); });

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
  const signup = await call('POST', '/auth/signup', { email, password: 'password1', propertyName: 'Test Hotel', plan: 'premium' });
  assert.equal(signup.status, 200);
  const { hotelId, token } = signup.body;
  const say = (guestMessage, sessionId) => call('POST', '/message', { hotelId, guestMessage, sessionId });

  await t.test('signup cannot grant a paid plan', async () => {
    const h = await hotelRow(hotelId);
    assert.equal(h.plan, 'free');
    assert.equal(h.requested_plan, 'premium');
  });

  await t.test('duplicate signup leaves nothing behind', async () => {
    const again = await call('POST', '/auth/signup', { email, password: 'password1', propertyName: 'Dup' });
    assert.equal(again.status, 409);
    assert.equal((await db.query("SELECT 1 FROM hotels WHERE name='Dup'")).rowCount, 0);
  });

  await t.test('settings cannot grant a paid plan, but still save', async () => {
    const r = await call('PATCH', `/dashboard/hotels/${hotelId}`, { plan: 'standard', name: 'Renamed' }, token);
    assert.equal(r.body.plan, 'free');
    const h = await hotelRow(hotelId);
    assert.equal(h.plan, 'free');
    assert.equal(h.requested_plan, 'standard');
    assert.equal(h.name, 'Renamed');
    await call('PATCH', `/dashboard/hotels/${hotelId}`, { plan: 'trial' }, token);
    assert.equal((await hotelRow(hotelId)).plan, 'free');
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
    for (const m of ['Can I bring my dog?', 'Can I have a late checkout?', 'There is a fire in my room']) assert.ok(pending.includes(m), m);
  });

  await t.test('a new month unlocks the hotel and restarts the count', async () => {
    await db.query("UPDATE hotels SET usage_reset_at=NOW() - INTERVAL '40 days' WHERE id=$1", [hotelId]);
    const r = await say('What time is checkout?', 's4');
    assert.equal(r.body.guestReply, 'Checkout is at 11.');
    assert.equal((await hotelRow(hotelId)).usage_messages_month, 1);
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
