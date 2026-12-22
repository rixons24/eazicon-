const asyncRouter = require('../asyncRouter');
const QRCode = require('qrcode');
const { query } = require('../db/pool');
const { loadHotel } = require('../middleware/auth');

const router = asyncRouter();

// GET /chat/:hotelId — branded standalone page for QR code / bio-link flow.
// This is the "no website access" path: a hotel can be live even without
// touching their own site by sharing this URL or printing the QR code.
router.get('/chat/:hotelId', loadHotel, (req, res) => {
  const b = req.hotel.branding || {};
  const logo = b.logoUrl || '';
  const tagline = b.tagline || 'Your stay, your way';
  const name = req.hotel.name;
  const agentName = b.agentName || `${name} Assistant`;

  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${escapeHtml(agentName)}</title>
${logo ? `<link rel="icon" href="${escapeAttr(logo)}">` : ''}
<meta name="theme-color" content="#e7f2f7">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Onest:wght@400;500;600;700&display=swap">
<style>
  /* The chat itself (widget-ui) shows the hotel's name, logo and colors. */
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { height: 100vh; height: 100dvh; display: flex; flex-direction: column; align-items: center; background: #e7f2f7; color: #0a2e4a; font-family: 'Onest', system-ui, sans-serif; }
  #brand-header { padding: 16px 20px 6px; text-align: center; font-size: 18px; font-weight: 600; letter-spacing: -.02em; }
  #chat-frame { flex: 1; min-height: 0; width: 100%; max-width: 640px; border: 0; }
</style>
</head>
<body>
  <div id="brand-header">
    <p>${escapeHtml(tagline)}</p>
  </div>
  <iframe id="chat-frame" title="Chat with ${escapeAttr(agentName)}"
    src="/widget-ui?hotelId=${encodeURIComponent(req.hotel.id)}&standalone=1"></iframe>
</body>
</html>`);
});

// GET /qr/:hotelId — PNG QR code pointing at the branded page above
router.get('/qr/:hotelId', loadHotel, async (req, res) => {
  const primary = req.hotel.branding?.primaryColor || '#0a2e4a';
  const chatUrl = `${req.protocol}://${req.get('host')}/chat/${req.hotel.id}`;
  try {
    const buffer = await QRCode.toBuffer(chatUrl, {
      width: 512, margin: 2, color: { dark: primary, light: '#FFFFFF' },
    });
    res.set('Content-Type', 'image/png');
    res.send(buffer);
  } catch (e) {
    console.error('[qr] failed', e);
    res.status(500).json({ error: 'qr generation failed' });
  }
});

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function escapeAttr(s) { return escapeHtml(s); }

module.exports = router;
