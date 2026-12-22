const test = require('node:test');
const assert = require('node:assert');
const { matchKB } = require('../src/services/kbMatch');
const { isUrgent } = require('../src/services/escalation');
const { checkLimit, readPlanChoice } = require('../src/services/plans');
const { priceFor } = require('../public/pricing');
const { config } = require('../src/services/ai');

const kb = [
  { question: 'What time is breakfast?', answer: 'B', keywords: [] },
  { question: 'What is the wifi password?', answer: 'W', keywords: ['wifi', 'internet'] },
];
const answer = m => matchKB(kb, m)?.answer ?? null;

test('simple questions are answered from the knowledge base', () => {
  assert.equal(answer('What time is breakfast?'), 'B');
  assert.equal(answer('wi-fi password please'), 'W');
  assert.equal(answer("What's the WiFi password?"), 'W');
});

test('questions the entry does not cover go to the AI', () => {
  for (const m of ['What time is checkout?', 'What is the cancellation policy?', 'Is breakfast included?',
    'The wifi has stopped, can someone come?', 'There is no wifi', "The wifi isn't on", 'hello', '早餐几点']) {
    assert.equal(answer(m), null, m);
  }
});

test('an ambiguous match goes to the AI', () => {
  const two = [{ question: 'Pool hours?', answer: '1', keywords: ['pool'] }, { question: 'Pool towels?', answer: '2', keywords: ['pool'] }];
  assert.equal(matchKB(two, 'pool?'), null);
  assert.equal(matchKB([two[0], { ...two[0] }], 'pool?').answer, '1');
});

test('broken things reach staff, ordinary messages do not', () => {
  for (const m of ['The wifi has stopped, can someone come?', "The AC isn't working", 'internet is down', 'my shower stopped working']) assert.ok(isUrgent(m), m);
  for (const m of ['What is the wifi password?', 'I have work tomorrow, is there a desk?', 'Where does the water taxi drop off?']) assert.ok(!isUrgent(m), m);
});

test('the free limit applies this month and clears next month', () => {
  const hotel = { plan: 'free', usage_messages_month: 150, usage_reset_at: new Date() };
  assert.equal(checkLimit(hotel).allowed, false);
  const now = new Date();
  hotel.usage_reset_at = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 15));
  assert.equal(checkLimit(hotel).allowed, true);
});

test('the price follows the number of rooms', () => {
  assert.deepEqual([1, 15, 16, 40, 41, 100, 101].map(rooms => priceFor({ rooms })), [29, 29, 49, 49, 99, 99, null]);
  assert.equal(priceFor({ rooms: 10, voice: true }), 48);
  assert.equal(priceFor({ rooms: 10, voice: true, yearly: true }), 480);
});

test('the free month ends after 30 days', () => {
  const hotel = days => ({ plan: 'trial', trial_started_at: new Date(Date.now() - days * 86400000), usage_messages_month: 9999, usage_reset_at: new Date() });
  assert.equal(checkLimit(hotel(29)).allowed, true);
  assert.equal(checkLimit(hotel(31)).reason, 'trial_expired');
});

test('a plan choice needs a real number of rooms', () => {
  assert.deepEqual(readPlanChoice({ rooms: '12', voice: true, other: 1 }), { rooms: 12, voice: true, yearly: false });
  for (const c of [undefined, null, {}, { rooms: 0 }, { rooms: 2.5 }, { rooms: 'x' }]) assert.equal(readPlanChoice(c), null);
});

test('AI provider comes from the environment', () => {
  assert.equal(config({ GROQ_API_KEY: 'k' }).model, 'openai/gpt-oss-20b');
  const g = config({ AI_PROVIDER: 'gemini', AI_API_KEY: 'k', AI_MODEL: 'm', GROQ_LLM_MODEL: 'x', GROQ_TRANSLATE_MODEL: 'y' });
  assert.equal(g.model, 'm');
  assert.equal(g.translateModel, 'm');
  assert.match(g.baseUrl, /googleapis/);
  assert.throws(() => config({ AI_PROVIDER: 'openai', AI_API_KEY: 'k' }), /AI_MODEL/);
  assert.throws(() => config({ AI_PROVIDER: 'openai', GROQ_API_KEY: 'k', AI_MODEL: 'm' }), /AI_API_KEY/);
});

test('a failing Gemini falls back once, then is skipped for a while', async (t) => {
  const saved = { ...process.env };
  const realFetch = global.fetch;
  t.after(() => { process.env = saved; global.fetch = realFetch; });
  Object.assign(process.env, { TRANSLATION_PROVIDER: 'gemini', GEMINI_API_KEY: 'g', GEMINI_MODEL: 'gemini-3.8-flash', AI_PROVIDER: 'groq', AI_API_KEY: 'k' });
  let geminiCalls = 0;
  let geminiOk = true;
  global.fetch = async (url, opts) => {
    if (url.includes('googleapis')) {
      geminiCalls++;
      assert.ok(opts.signal);
      assert.equal(JSON.parse(opts.body).generationConfig.thinkingConfig.thinkingLevel, 'low');
      if (!geminiOk) throw new Error('timeout');
      return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify({ translation: 'from gemini' }) }] } }] });
    }
    return Response.json({ choices: [{ message: { content: 'from groq' } }] });
  };
  const translate = require('../src/services/translate');
  assert.equal(await translate('hi', 'sw'), 'from gemini');
  geminiOk = false;
  assert.equal(await translate('hi', 'sw'), 'from groq');
  assert.equal(await translate('hi', 'sw'), 'from groq');
  assert.equal(geminiCalls, 2);
});

test('clock times are converted in code for Swahili', () => {
  const { protectTimes, readSwahiliTimes } = require('../src/services/clock');
  const sw = (s) => { const p = protectTimes(s, 'sw'); return p.restore(p.text); };
  assert.equal(sw('Check-out is at 11 AM.'), 'Check-out is at saa tano asubuhi (11:00 AM).');
  assert.equal(sw('Open from 8 AM to 8 PM.'), 'Open from saa mbili asubuhi (8:00 AM) to saa mbili usiku (8:00 PM).');
  assert.equal(sw('7:00 to 10:30 AM'), 'saa moja asubuhi (7:00 AM) to saa nne na nusu asubuhi (10:30 AM)');
  assert.equal(sw('Lunch 11-2 PM'), 'Lunch saa tano asubuhi (11:00 AM)-saa nane mchana (2:00 PM)');
  assert.equal(sw('Closes at 5:45 p.m.'), 'Closes at saa kumi na mbili kasoro robo jioni (5:45 PM).');
  assert.equal(sw('Bar until 12 AM, lunch at 12 PM'), 'Bar until saa sita usiku (12:00 AM), lunch at saa sita mchana (12:00 PM)');
  assert.equal(sw('At 5 p.m. we open.'), 'At saa kumi na moja jioni (5:00 PM) we open.');
  assert.equal(sw('Dinner at 19:30.'), 'Dinner at saa moja na nusu usiku (7:30 PM).');
  assert.equal(sw('From 7:00 at $10.50 for 2 people'), 'From 7:00 at $10.50 for 2 people');

  const p = protectTimes('Check-out is at 11 AM.', 'sw');
  assert.equal(p.restore('Kuondoka ni saa {{T1}}.'), 'Kuondoka ni saa tano asubuhi (11:00 AM).');
  assert.throws(() => p.restore('Kuondoka ni saa 11 asubuhi.'));
  assert.equal(protectTimes('11 AM', 'pl').text, '11 AM');

  for (const [spoken, time] of [['saa tano asubuhi', '11:00 AM'], ['saa mbili usiku', '8:00 PM'], ['saa kumi na moja jioni', '5:00 PM'],
    ['saa kumi na moja alfajiri', '5:00 AM'], ['saa sita mchana', '12:00 PM'], ['saa sita usiku', '12:00 AM'], ['saa saba mchana', '1:00 PM'],
    ['saa nne na nusu usiku', '10:30 PM'], ['saa tano mchana', '11:00 AM'], ['saa nane usiku', '2:00 AM']]) {
    assert.equal(readSwahiliTimes(spoken), time, spoken);
  }
});

test('a broken translation is rejected and the other provider is used', async (t) => {
  const saved = { ...process.env };
  const realFetch = global.fetch;
  t.after(() => { process.env = saved; global.fetch = realFetch; });
  Object.assign(process.env, { TRANSLATION_PROVIDER: 'gemini', GEMINI_API_KEY: 'g', GEMINI_MODEL: 'gemini-3.5-flash-lite', AI_PROVIDER: 'groq', AI_API_KEY: 'k' });
  let gemini = '';
  let groq = '';
  const answer = () => JSON.stringify({ translation: gemini });
  global.fetch = async (url) => (url.includes('googleapis')
    ? Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: answer().slice(0, 5) }, { text: answer().slice(5) }] } }] })
    : Response.json({ choices: [{ message: { content: groq } }] }));
  delete require.cache[require.resolve('../src/services/translate')];
  const translate = require('../src/services/translate');
  const source = 'Check-out is at 11 AM.';
  gemini = 'Kuondoka ni {{T1}}.';
  assert.equal(await translate(source, 'sw'), 'Kuondoka ni saa tano asubuhi (11:00 AM).');
  groq = 'Muda wa kuondoka ni {{T1}}.';
  for (const bad of ['Kuondoka ni saa 11 asubuhi.', 'Kuondoka ni {{T1}}. Tujulis']) {
    gemini = bad;
    assert.equal(await translate(source, 'sw'), 'Muda wa kuondoka ni saa tano asubuhi (11:00 AM).');
  }
  groq = 'Kuondoka ni saa 11 asubuhi.';
  await assert.rejects(translate(source, 'sw'));

  // Seen live: three drafts, a Persian word and the model's own notes.
  const price = 'Our Sample Reef Snorkeling is $35 per person.';
  groq = 'Snorkeling yetu ni dola 35 kwa kila mtu.';
  for (const bad of [
    "Huduma yetu ya snorkeling kwenye Sample Reef in هزینه $35 kwa mtu mmoja. / Safari yetu ni dola 35 kwa kila mtu. Wait, let's keep it very natural like Tanzanian hotel staff: Gharama ni dola 35 kwa kila mtu.",
    'Snorkeling ni dola 35. / Snorkeling yetu ni dola 35 kwa mtu.',
    'Snorkeling ni هزینه $35 kwa mtu.',
    "Wait, let's keep it natural: snorkeling ni $35.",
  ]) {
    gemini = bad;
    assert.equal(await translate(price, 'sw'), groq);
  }
  gemini = 'الغطس بسعر 35 دولارًا للشخص.';
  assert.equal(await translate(price, 'ar'), gemini);
});

test('Swahili lines guests always see are hand-written and match the English in the code', async () => {
  const { fixedLine } = require('../src/services/languageStyle');
  const resolver = require('fs').readFileSync(require.resolve('../src/services/resolver'), 'utf8');
  const english = [...resolver.match(/const TIER_ACK = \{([\s\S]*?)\n\};/)[1].matchAll(/^\s+(\w+): (["'])(.*)\2,$/gm)];
  assert.equal(english.length, 6);
  for (const [, tier, , line] of english) {
    if (tier !== 'limit_reached') assert.ok(await fixedLine(line, 'sw'), `${tier} has no Swahili line`);
  }
  const sent = await fixedLine('Thank you! Your request has been sent: Garden double, 3 nights. It is not confirmed yet. Our team will reply to you here.', 'sw', async () => 'Garden double, usiku 3');
  assert.equal(sent, 'Asante! Ombi lako limetumwa: Garden double, usiku 3. Bado halijathibitishwa. Timu yetu itakujibu hapa.');
  assert.match(require('fs').readFileSync(require.resolve('../src/services/bookings'), 'utf8'), /Thank you! Your request has been sent: \$\{summary\(p\)\}\. It is not confirmed yet\. Our team will reply to you here\./);
  const bookings = require('fs').readFileSync(require.resolve('../src/services/bookings'), 'utf8');
  for (const [en, sw] of [
    ['Good news! Your booking is confirmed:', 'Habari njema! Booking yako imethibitishwa:'],
    ["We're sorry, we can't take this booking:", 'Samahani, hatuwezi kupokea booking hii:'],
    ['Your booking has been cancelled:', 'Booking yako imeghairiwa:'],
  ]) {
    assert.ok(bookings.includes(en));
    assert.equal(await fixedLine(`${en} Garden double, 3 nights. See you soon!`, 'sw', async () => 'Garden double, usiku 3. Karibu!'), `${sw} Garden double, usiku 3. Karibu!`);
  }
  assert.equal(await fixedLine('Hello', 'sw'), null);
  assert.equal(await fixedLine('Let me check on that and get back to you shortly.', 'de'), null);
});

test('the AI gets a calendar with the right weekdays', () => {
  const { calendar } = require('../src/services/bookings');
  const text = calendar('2026-12-20');
  assert.match(text, /^Today is Sunday 2026-12-20\. /);
  assert.match(text, /Wednesday 2026-12-23.*Friday 2026-12-25.*Friday 2027-01-01/);
  assert.equal((text.match(/\d{4}-\d{2}-\d{2}/g) || []).length, 15);
});
