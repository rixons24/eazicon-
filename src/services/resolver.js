// Core tier resolver. This is THE piece of the concierge — everything else
// (routes, channels, voice/text) funnels through here so the classification
// logic lives in exactly one place.
//
// Flow:
//   0. If a human has taken over (ai_paused), log the message for staff and
//      generate NO reply at all — the AI stays silent until a manager
//      explicitly resumes it.
//   1. Enforce plan limits (free tier cap, trial expiry) — fail fast, no LLM cost
//   2. Check for urgent keywords, human handoff requests, explicit language
//      switches, and itinerary browsing — all free/cheap, skip the LLM
//   3. Try quick keyword match against knowledge base — cheap, no LLM cost
//   4. Fall through to LLM classification + drafting — the expensive path
//
// Every message row stores BOTH the original-language text and an English
// version in content_english — this is what lets a manager see what a guest
// actually said even if the concierge misread the tier, without needing to
// re-translate anything themselves.
//
// Returns { tier, guestReplyText, guestReplyEnglish, guestMessageEnglish, staffDraft?, detectedLanguage }.
// guestReplyText is null when the AI is paused for this conversation — callers
// must not send anything to the guest in that case, just store the message.

const { query } = require('../db/pool');
const { nanoid } = require('nanoid');
const groq = require('./groq');
const translateRaw = require('./translate');
const { matchKB } = require('./kbMatch');
const { isUrgent } = require('./escalation');
const { loadBookable, draftFromAi } = require('./bookings');
const { continueBooking, loadDraft } = require('./bookingChat');
const { isItineraryIntent } = require('./itineraryIntent');
const { isHumanRequest } = require('./humanRequest');
const { detectLanguageSwitch, CODE_TO_DISPLAY_NAME } = require('./languageSwitch');
const { checkLimit, tickUsage } = require('./plans');

// If translation is down or rate limited, the guest gets English rather than
// an error, and the message still reaches staff.
async function translate(text, lang) {
  try { return await translateRaw(text, lang); }
  catch (e) { console.warn('[resolver] translation failed, sending English', e.message); return text; }
}

const BOOKING_WORDS = /\b(book|booking|reserve|reservation)\b/i;

const TIER_ACK = {
  urgent: "Got it, I've let our front desk know and they'll be with you shortly.",
  needs_approval: "Let me check on that and get back to you shortly.",
  booking: "Great choice! Check the details below and send your request. Our team will confirm it with you here.",
  limit_reached: 'This concierge has reached its message limit for now. Please ask at the front desk.',
  itinerary: "I'd love to help you plan your day! Pick what interests you and I'll put together some options.",
  human_requested: "Of course! I've let our team know, someone will be with you shortly.",
};

// Cheap, zero-cost language guess from character script alone — used only for
// paths that deliberately skip the LLM call (and its language detection) to
// stay free. Catches the scripts that are visually unambiguous; Latin-script
// languages fall back further down the chain since telling Polish from
// German from Swahili needs real detection.
function guessScriptLanguage(text) {
  if (/[\u4e00-\u9fff]/.test(text)) return 'zh';
  if (/[\u0600-\u06ff]/.test(text)) return 'ar';
  if (/[\u3040-\u30ff]/.test(text)) return 'ja';
  if (/[\u0400-\u04ff]/.test(text)) return 'ru';
  if (/[\uac00-\ud7af]/.test(text)) return 'ko';
  return null; // Latin-script or unrecognized — caller decides the fallback
}

async function loadKB(hotelId) {
  const { rows } = await query(
    'SELECT question, answer, keywords FROM knowledge_entries WHERE hotel_id = $1',
    [hotelId]
  );
  return rows;
}

// Resolves a language for paths that skip full LLM classification and
// therefore get no free language detection. Tries cheapest-first: passed-in
// hint → free script guess (catches Chinese/Arabic/Japanese/Korean/Russian
// instantly) → this conversation's last known language (avoids re-guessing
// cold on a short/ambiguous follow-up message) → one cheap standalone LLM
// call as a last resort → English.
async function resolveLanguage(guestMessage, guestLanguage, storedLanguage) {
  if (guestLanguage) return guestLanguage;
  const scriptGuess = guessScriptLanguage(guestMessage);
  if (scriptGuess) return scriptGuess;
  if (storedLanguage) return storedLanguage;
  try { return await groq.detectLanguage(guestMessage); }
  catch { return 'en'; }
}

// Persists both messages with full bilingual context: the guest row carries
// their original text AND its English translation; the agent row carries the
// English version staff would recognize AND whatever language the guest saw.
// Also stamps the detected language onto the conversation record itself, so
// the dashboard's language badge reflects reality instead of staying blank.
//
// approval_status is set to 'pending' for needs_approval, urgent, AND
// human_requested tiers — none of these have a draft to approve, but they DO
// need a human to mark them handled, and giving them the same pending/
// dismissed lifecycle is what lets "dismiss" actually remove them from the
// queue. Without this, those items have no status to change and reappear on
// every refresh regardless of what staff do with them.
//
// pauseAi flags the conversation so subsequent guest messages skip straight
// to human-handoff (see step 0 below) instead of the AI answering behind a
// human's back once handoff has been requested.
async function persistMessages({ conversationId, guestMessage, guestMessageEnglish, tier, staffDraft, agentReplyOriginalLang, agentReplyEnglish, detectedLanguage, pauseAi }) {
  const needsStatus = tier === 'needs_approval' || tier === 'urgent' || tier === 'human_requested';
  await query(
    `INSERT INTO messages (id, conversation_id, role, content_original, content_english, tier, approval_status, approval_draft, created_at)
     VALUES ($1, $2, 'guest', $3, $4, $5, $6, $7, NOW())`,
    [nanoid(12), conversationId, guestMessage, guestMessageEnglish || null, tier, needsStatus ? 'pending' : null, staffDraft || null]
  );
  await query(
    `INSERT INTO messages (id, conversation_id, role, content_original, content_english, tier, created_at)
     VALUES ($1, $2, 'agent', $3, $4, $5, NOW())`,
    [nanoid(12), conversationId, agentReplyOriginalLang, agentReplyEnglish, tier]
  );
  await query(
    `UPDATE conversations SET updated_at = NOW(),
       guest_language = COALESCE($2, guest_language),
       ai_paused = CASE WHEN $3 THEN TRUE ELSE ai_paused END
     WHERE id = $1`,
    [conversationId, detectedLanguage || null, !!pauseAi]
  );
}

// Best-effort translate-to-English for the guest's own message, used purely
// for the staff-facing caption. Never blocks or fails the main reply flow.
async function toEnglish(text, lang) {
  if (!lang || lang === 'en') return null;
  try { return await translateRaw(text, 'en'); } catch { return null; }
}

// Main entry point. Callers pass a hotel row (already loaded), the guest
// message string, and the conversation id. Voice callers also pass a
// pre-detected language from Whisper. aiPaused/storedLanguage come from
// ensureConversation() and carry state across a guest's messages.
async function resolveTieredReply({ hotel, conversationId, guestMessage, guestLanguage, storedLanguage, aiPaused, canBook, whatsappGuest }) {
  // 0. A human has already taken over this conversation (guest asked for one
  // earlier). Log the message for staff — including a re-notification via
  // whichever channels are configured, handled by the caller — but generate
  // no AI reply at all. Stays this way until a manager explicitly resumes
  // the AI. No plan-limit or usage cost either: no AI processing happened.
  if (aiPaused) {
    const targetLang = await resolveLanguage(guestMessage, guestLanguage, storedLanguage);
    const gmEn = await toEnglish(guestMessage, targetLang);
    await query(
      `INSERT INTO messages (id, conversation_id, role, content_original, content_english, tier, approval_status, created_at)
       VALUES ($1, $2, 'guest', $3, $4, 'human_requested', 'pending', NOW())`,
      [nanoid(12), conversationId, guestMessage, gmEn]
    );
    await query('UPDATE conversations SET updated_at = NOW() WHERE id = $1', [conversationId]);
    return {
      tier: 'human_requested',
      guestReplyText: null,
      guestReplyEnglish: null,
      guestMessageEnglish: gmEn,
      detectedLanguage: targetLang,
    };
  }

  // 1. Plan limit check. No AI spend past the limit, but the message is still
  // saved and queued so staff can answer it, above all if it's an emergency.
  const limit = checkLimit(hotel);
  if (!limit.allowed) {
    const tier = isUrgent(guestMessage) ? 'urgent' : isHumanRequest(guestMessage) ? 'human_requested' : 'needs_approval';
    const ack = tier === 'urgent' ? TIER_ACK.urgent : TIER_ACK.limit_reached;
    const lang = guestLanguage || guessScriptLanguage(guestMessage) || storedLanguage || null;
    await persistMessages({
      conversationId, guestMessage, guestMessageEnglish: null, detectedLanguage: lang,
      tier, agentReplyOriginalLang: ack, agentReplyEnglish: ack,
    });
    return {
      tier,
      limitReached: true,
      guestReplyText: ack,
      guestReplyEnglish: ack,
      guestMessageEnglish: null,
      detectedLanguage: lang || 'en',
    };
  }

  // 2. Urgent escalation (English keyword regex — the LLM path also catches non-English urgent)
  if (isUrgent(guestMessage)) {
    const targetLang = await resolveLanguage(guestMessage, guestLanguage, storedLanguage);
    const gmEn = await toEnglish(guestMessage, targetLang);
    await persistMessages({
      conversationId, guestMessage, guestMessageEnglish: gmEn, detectedLanguage: targetLang,
      tier: 'urgent', agentReplyOriginalLang: TIER_ACK.urgent, agentReplyEnglish: TIER_ACK.urgent,
    });
    await tickUsage(query, hotel.id);
    return {
      tier: 'urgent',
      guestReplyText: TIER_ACK.urgent,
      guestReplyEnglish: TIER_ACK.urgent,
      guestMessageEnglish: gmEn,
      detectedLanguage: targetLang,
    };
  }

  // 2a. Explicit request for a human — a preference, not an emergency, so it
  // gets its own tier rather than being folded into "urgent". Skips the LLM
  // entirely: no attempt at answering, just an immediate handoff acknowledgment.
  // Also flips ai_paused so subsequent messages go straight to step 0 above
  // instead of the AI answering behind the human's back.
  if (isHumanRequest(guestMessage)) {
    const targetLang = await resolveLanguage(guestMessage, guestLanguage, storedLanguage);
    const ack = targetLang === 'en' ? TIER_ACK.human_requested : await translate(TIER_ACK.human_requested, targetLang).catch(() => TIER_ACK.human_requested);
    const gmEn = await toEnglish(guestMessage, targetLang);
    await persistMessages({
      conversationId, guestMessage, guestMessageEnglish: gmEn, detectedLanguage: targetLang,
      tier: 'human_requested', agentReplyOriginalLang: ack, agentReplyEnglish: TIER_ACK.human_requested,
      pauseAi: true,
    });
    await tickUsage(query, hotel.id);
    return {
      tier: 'human_requested',
      guestReplyText: ack,
      guestReplyEnglish: TIER_ACK.human_requested,
      guestMessageEnglish: gmEn,
      detectedLanguage: targetLang,
    };
  }

  // 2b. Explicit language-switch request ("speak in English", "switch to
  // French", "English please"). Scoped to the request being phrased in
  // English naming the target language — see languageSwitch.js for why a
  // fully general "any source language naming any target language" detector
  // is out of scope here. Confirms immediately in the new language and
  // updates the conversation's stored language for future messages.
  const switchLang = detectLanguageSwitch(guestMessage);
  if (switchLang) {
    const displayName = CODE_TO_DISPLAY_NAME[switchLang];
    const confirmationEn = `Sure, I'll continue in ${displayName} from here.`;
    const confirmation = switchLang === 'en' ? confirmationEn : await translate(confirmationEn, switchLang).catch(() => confirmationEn);
    await persistMessages({
      conversationId, guestMessage, guestMessageEnglish: null, detectedLanguage: switchLang,
      tier: 'auto', agentReplyOriginalLang: confirmation, agentReplyEnglish: confirmationEn,
    });
    await tickUsage(query, hotel.id);
    return {
      tier: 'auto',
      guestReplyText: confirmation,
      guestReplyEnglish: confirmationEn,
      guestMessageEnglish: null,
      detectedLanguage: switchLang,
    };
  }

  // 2c. Itinerary intent — "what is there to do", "activities", etc. Skips the
  // full classifyAndDraft LLM call (free, no KB context needed) and tells the
  // widget to render the interactive interest picker instead of plain text.
  // This is what actually surfaces the itinerary builder in conversation,
  // rather than it sitting unused behind the /itinerary API.
  // "Book the snorkeling" is a booking, not browsing, so it goes on to the AI.
  // A booking in progress on WhatsApp reads the message first: "2", "Asha" or
  // "the safari" answers its question and is not for the steps below.
  const booking = whatsappGuest ? await loadDraft(conversationId) : null;
  if (!booking && isItineraryIntent(guestMessage) && !BOOKING_WORDS.test(guestMessage)) {
    const targetLang = await resolveLanguage(guestMessage, guestLanguage, storedLanguage);
    const prompt = targetLang === 'en' ? TIER_ACK.itinerary : await translate(TIER_ACK.itinerary, targetLang);
    const gmEn = await toEnglish(guestMessage, targetLang);
    await persistMessages({
      conversationId, guestMessage, guestMessageEnglish: gmEn, detectedLanguage: targetLang,
      tier: 'itinerary', agentReplyOriginalLang: prompt, agentReplyEnglish: TIER_ACK.itinerary,
    });
    await tickUsage(query, hotel.id);
    return {
      tier: 'itinerary',
      guestReplyText: prompt,
      guestReplyEnglish: TIER_ACK.itinerary,
      guestMessageEnglish: gmEn,
      detectedLanguage: targetLang,
    };
  }

  // 3. Cheap KB keyword lookup
  const kb = await loadKB(hotel.id);
  let kbHit = booking ? null : matchKB(kb, guestMessage);
  let lang = guessScriptLanguage(guestMessage) || guestLanguage;
  let gmEn = null;
  let understood = guestMessage;

  // Not a plain English question we know. Find out the language and work from
  // the English version: the saved answers, the urgent words and the AI are
  // all far more reliable in English than in, say, Swahili.
  if (!kbHit) {
    // Too short to tell ("2", "Asha"): stay in the language of the booking.
    if (!lang && booking && storedLanguage && guestMessage.trim().split(/\s+/).length <= 3) lang = storedLanguage;
    if (!lang) lang = await groq.detectLanguage(guestMessage).catch(() => storedLanguage || 'en');
    gmEn = await toEnglish(guestMessage, lang);
    if (gmEn) {
      understood = gmEn;
      kbHit = booking || isUrgent(gmEn) ? null : matchKB(kb, gmEn);
    }
  }

  const bookable = canBook || whatsappGuest ? await loadBookable(hotel.id) : null;

  // Replies with the next step of a WhatsApp booking, or says that the message
  // should be answered normally.
  async function bookingStep(start) {
    const step = await continueBooking({
      hotel, conversationId, guestPhone: whatsappGuest, original: guestMessage, english: gmEn, language: lang, bookable, start,
    });
    if (step.pass || step.handOff) return step;
    const said = !lang || lang === 'en' ? step.english : await translate(step.english, lang);
    const withList = (text) => (step.list ? `${text}\n\n${step.list}` : text);
    await persistMessages({
      conversationId, guestMessage, guestMessageEnglish: step.sent || gmEn, detectedLanguage: lang,
      tier: 'booking', agentReplyOriginalLang: withList(said), agentReplyEnglish: withList(step.english),
    });
    await tickUsage(query, hotel.id);
    return {
      result: {
        tier: 'booking', guestReplyText: withList(said), guestReplyEnglish: withList(step.english),
        guestMessageEnglish: gmEn, detectedLanguage: lang || 'en',
      },
    };
  }
  let handOff = false;
  if (booking && !(gmEn && isUrgent(gmEn))) {
    const step = await bookingStep(null);
    if (step.result) return step.result;
    handOff = !!step.handOff;
    if (!handOff) kbHit = matchKB(kb, understood);
  }

  if (kbHit) {
    const targetLang = lang || await resolveLanguage(guestMessage, guestLanguage, storedLanguage);
    const translated = targetLang === 'en' ? kbHit.answer : await translate(kbHit.answer, targetLang);
    if (!gmEn) gmEn = await toEnglish(guestMessage, targetLang);
    await persistMessages({
      conversationId, guestMessage, guestMessageEnglish: gmEn, detectedLanguage: targetLang,
      tier: 'auto', agentReplyOriginalLang: translated, agentReplyEnglish: kbHit.answer,
    });
    await tickUsage(query, hotel.id);
    return {
      tier: 'auto',
      guestReplyText: translated,
      guestReplyEnglish: kbHit.answer,
      guestMessageEnglish: gmEn,
      detectedLanguage: targetLang,
    };
  }

  // 4. LLM classification + drafting (the expensive path)
  const finalLang = lang;
  let result;
  if (gmEn && isUrgent(gmEn)) {
    result = { tier: 'urgent' };
  } else if (handOff) {
    result = { tier: 'needs_approval', draft: '' };
  } else {
    try {
      result = await groq.classifyAndDraft({ guestMessage: understood, hotelName: hotel.name, knowledgeBase: kb, bookable });
    } catch (e) {
      // AI down or rate limited: hand the message to staff instead of losing it.
      console.error('[resolver] AI unavailable, queueing for staff', e.message);
      result = { tier: 'needs_approval', draft: '' };
    }
  }

  if (result.tier === 'urgent') {
    const ack = finalLang === 'en' ? TIER_ACK.urgent : await translate(TIER_ACK.urgent, finalLang);
    await persistMessages({
      conversationId, guestMessage, guestMessageEnglish: gmEn, detectedLanguage: finalLang,
      tier: 'urgent', agentReplyOriginalLang: ack, agentReplyEnglish: TIER_ACK.urgent,
    });
    await tickUsage(query, hotel.id);
    return {
      tier: 'urgent',
      guestReplyText: ack,
      guestReplyEnglish: TIER_ACK.urgent,
      guestMessageEnglish: gmEn,
      detectedLanguage: finalLang,
    };
  }

  // Caught here for any phrasing/language the free regex missed — same
  // reasoning as the itinerary branch below. Also pauses the AI, same as
  // the regex-detected case above.
  if (result.tier === 'human_requested') {
    const ack = finalLang === 'en' ? TIER_ACK.human_requested : await translate(TIER_ACK.human_requested, finalLang);
    await persistMessages({
      conversationId, guestMessage, guestMessageEnglish: gmEn, detectedLanguage: finalLang,
      tier: 'human_requested', agentReplyOriginalLang: ack, agentReplyEnglish: TIER_ACK.human_requested,
      pauseAi: true,
    });
    await tickUsage(query, hotel.id);
    return {
      tier: 'human_requested',
      guestReplyText: ack,
      guestReplyEnglish: TIER_ACK.human_requested,
      guestMessageEnglish: gmEn,
      detectedLanguage: finalLang,
    };
  }

  // Caught here for any phrasing/language the free regex missed — the LLM
  // understands "I want to explore with my wife" or its equivalent in any
  // language means the same thing as "what things are there to do".
  if (result.tier === 'itinerary') {
    const prompt = finalLang === 'en' ? TIER_ACK.itinerary : await translate(TIER_ACK.itinerary, finalLang);
    await persistMessages({
      conversationId, guestMessage, guestMessageEnglish: gmEn, detectedLanguage: finalLang,
      tier: 'itinerary', agentReplyOriginalLang: prompt, agentReplyEnglish: TIER_ACK.itinerary,
    });
    await tickUsage(query, hotel.id);
    return {
      tier: 'itinerary',
      guestReplyText: prompt,
      guestReplyEnglish: TIER_ACK.itinerary,
      guestMessageEnglish: gmEn,
      detectedLanguage: finalLang,
    };
  }

  if (result.tier === 'booking' && whatsappGuest && bookable.any) {
    const { options, rooms, ...start } = draftFromAi(result.booking, bookable);
    const step = await bookingStep(start);
    if (step.result) return step.result;
  }

  if (result.tier === 'booking' && canBook && bookable.any) {
    const prompt = finalLang === 'en' ? TIER_ACK.booking : await translate(TIER_ACK.booking, finalLang);
    await persistMessages({
      conversationId, guestMessage, guestMessageEnglish: gmEn, detectedLanguage: finalLang,
      tier: 'booking', agentReplyOriginalLang: prompt, agentReplyEnglish: TIER_ACK.booking,
    });
    await tickUsage(query, hotel.id);
    return {
      tier: 'booking',
      booking: draftFromAi(result.booking, bookable),
      guestReplyText: prompt,
      guestReplyEnglish: TIER_ACK.booking,
      guestMessageEnglish: gmEn,
      detectedLanguage: finalLang,
    };
  }

  if (result.tier === 'auto') {
    const translated = finalLang === 'en' ? result.draft : await translate(result.draft, finalLang);
    await persistMessages({
      conversationId, guestMessage, guestMessageEnglish: gmEn, detectedLanguage: finalLang,
      tier: 'auto', agentReplyOriginalLang: translated, agentReplyEnglish: result.draft,
    });
    await tickUsage(query, hotel.id);
    return {
      tier: 'auto',
      guestReplyText: translated,
      guestReplyEnglish: result.draft,
      guestMessageEnglish: gmEn,
      detectedLanguage: finalLang,
    };
  }

  // needs_approval: guest gets a holding message, staff gets the draft in their queue
  const ack = finalLang === 'en' ? TIER_ACK.needs_approval : await translate(TIER_ACK.needs_approval, finalLang);
  await persistMessages({
    conversationId, guestMessage, guestMessageEnglish: gmEn, detectedLanguage: finalLang,
    tier: 'needs_approval', staffDraft: result.draft,
    agentReplyOriginalLang: ack, agentReplyEnglish: TIER_ACK.needs_approval,
  });
  await tickUsage(query, hotel.id);
  return {
    tier: 'needs_approval',
    guestReplyText: ack,
    guestReplyEnglish: TIER_ACK.needs_approval,
    guestMessageEnglish: gmEn,
    staffDraft: result.draft,
    detectedLanguage: finalLang,
  };
}

module.exports = { resolveTieredReply };
