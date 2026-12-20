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
      const content = classify ? JSON.stringify({ tier: 'auto', detectedLanguage: 'en', reply: 'Checkout is at 11.' }) : 'translated';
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
