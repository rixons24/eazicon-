// Plan definitions and enforcement. Every paid call goes through checkAndTick()
// which increments usage BEFORE any LLM/translation/STT/TTS spend happens.

const { TRIAL_DAYS } = require('../../public/pricing');

// One plan is sold: 'standard', or 'premium' when it includes spoken replies.
// New hotels start on 'trial', which has everything. 'free' is only for hotels
// that signed up while there was a free plan.
const PLAN_LIMITS = {
  free:     { messagesPerMonth: 150,      voice: false, languages: 1 },
  standard: { messagesPerMonth: Infinity, voice: false, languages: Infinity },
  premium:  { messagesPerMonth: Infinity, voice: true,  languages: Infinity },
  trial:    { messagesPerMonth: Infinity, voice: true,  languages: Infinity, trialDays: TRIAL_DAYS },
};

function getPlan(hotel) {
  return PLAN_LIMITS[hotel.plan] || PLAN_LIMITS.free;
}

// Returns { allowed: bool, reason?: string }.
// Does NOT mutate state — call tickUsage() separately after a successful send.
function checkLimit(hotel) {
  const plan = getPlan(hotel);
  if (hotel.plan === 'trial' && hotel.trial_started_at) {
    const days = (Date.now() - new Date(hotel.trial_started_at).getTime()) / 86400000;
    if (days > plan.trialDays) return { allowed: false, reason: 'trial_expired' };
  }
  // A counter from an earlier month is spent: tickUsage() restarts it at 1.
  const reset = new Date(hotel.usage_reset_at);
  const now = new Date();
  const sameMonth = reset.getUTCFullYear() === now.getUTCFullYear() && reset.getUTCMonth() === now.getUTCMonth();
  if (sameMonth && hotel.usage_messages_month >= plan.messagesPerMonth) {
    return { allowed: false, reason: 'monthly_limit' };
  }
  return { allowed: true };
}

// Increment usage counter and roll over the month if we've crossed into a new one.
// Called after a message is successfully processed, not before.
async function tickUsage(query, hotelId) {
  await query(
    `UPDATE hotels
     SET usage_messages_month = CASE
       WHEN DATE_TRUNC('month', usage_reset_at AT TIME ZONE 'UTC') < DATE_TRUNC('month', NOW() AT TIME ZONE 'UTC')
         THEN 1
       ELSE usage_messages_month + 1
     END,
     usage_reset_at = CASE
       WHEN DATE_TRUNC('month', usage_reset_at AT TIME ZONE 'UTC') < DATE_TRUNC('month', NOW() AT TIME ZONE 'UTC')
         THEN NOW()
       ELSE usage_reset_at
     END
     WHERE id = $1`,
    [hotelId]
  );
}

// Cleans what the browser sent. null when there is no usable number of rooms.
function readPlanChoice(choice) {
  const rooms = Number(choice?.rooms);
  if (!Number.isInteger(rooms) || rooms < 1 || rooms > 5000) return null;
  return { rooms, voice: choice.voice === true, yearly: choice.yearly === true };
}

module.exports = { PLAN_LIMITS, readPlanChoice, getPlan, checkLimit, tickUsage };
