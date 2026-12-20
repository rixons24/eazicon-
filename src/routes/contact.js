// The website's contact form. Messages are saved here and read by the Eazicon
// owner (OWNER_ACCOUNT_ID) under "Website messages" in the dashboard.

const asyncRouter = require('../asyncRouter');
const { nanoid } = require('nanoid');
const { query } = require('../db/pool');

const router = asyncRouter();

const HOUR_MS = 60 * 60 * 1000;
const MAX_PER_HOUR = 5;
const recent = new Map(); // visitor address -> times of saved messages

function tooMany(ip) {
  const now = Date.now();
  for (const [key, times] of recent) if (times.at(-1) < now - HOUR_MS) recent.delete(key);
  return (recent.get(ip) || []).filter(t => t > now - HOUR_MS).length >= MAX_PER_HOUR;
}

const oneLine = (v, max) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');

router.post('/contact', async (req, res) => {
  const b = req.body || {};
  // People never see this field; programs that fill in every form do.
  if (b.website) return res.json({ ok: true });

  const name = [oneLine(b.firstName, 80), oneLine(b.lastName, 80)].filter(Boolean).join(' ');
  const email = oneLine(b.email, 200);
  const message = typeof b.message === 'string' ? b.message.trim() : '';
  if (!name) return res.status(400).json({ error: 'Please enter your name.' });
  if (!/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(email)) return res.status(400).json({ error: 'Please enter a valid email address.' });
  if (!message) return res.status(400).json({ error: 'Please write a message.' });
  if (message.length > 5000) return res.status(400).json({ error: 'Please keep your message under 5,000 characters.' });
  if (tooMany(req.ip)) return res.status(429).json({ error: 'You have sent several messages already. Please try again in an hour.' });

  await query(
    'INSERT INTO contact_messages (id, name, email, property, topic, message) VALUES ($1, $2, $3, $4, $5, $6)',
    [nanoid(12), name, email, oneLine(b.property, 200) || null, oneLine(b.topic, 100) || null, message]);
  recent.set(req.ip, [...(recent.get(req.ip) || []).slice(-MAX_PER_HOUR), Date.now()]);
  res.json({ ok: true });
});

module.exports = router;
