const test = require('node:test');
const assert = require('node:assert');
const { matchKB } = require('../src/services/kbMatch');
const { isUrgent } = require('../src/services/escalation');
const { checkLimit } = require('../src/services/plans');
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
      return Response.json({ candidates: [{ content: { parts: [{ text: 'from gemini' }] } }] });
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

test('translations carry the Swahili clock rule, other languages do not', () => {
  const { clockRules } = require('../src/services/clockRules');
  assert.match(clockRules('sw'), /AM or PM/);
  assert.match(clockRules('en'), /saa tano asubuhi/);
  assert.equal(clockRules('pl'), '');
});
