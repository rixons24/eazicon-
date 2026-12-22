// The one list of prices. The homepage, the signup page, the dashboard and the
// server all read it, so a price is changed here and nowhere else.
(function (root) {
  const SIZES = [
    { max: 15, price: 29, label: '1 to 15' },
    { max: 40, price: 49, label: '16 to 40' },
    { max: 100, price: 99, label: '41 to 100' },
    { max: Infinity, price: null, label: 'Over 100' }, // agreed with each hotel
  ];
  const VOICE = 19;          // spoken replies, dollars a month. Not offered on any page until the chat can record and play voice
  const YEAR_MONTHS = 10;    // a year costs ten months
  const TRIAL_DAYS = 30;

  const sizeFor = (rooms) => SIZES.find(s => rooms <= s.max);

  // Dollars for one month, or for one year when yearly. null means "talk to us".
  function priceFor({ rooms, voice = false, yearly = false }) {
    const { price } = sizeFor(rooms);
    if (price === null) return null;
    const month = price + (voice ? VOICE : 0);
    return yearly ? month * YEAR_MONTHS : month;
  }

  const api = { SIZES, VOICE, YEAR_MONTHS, TRIAL_DAYS, sizeFor, priceFor };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.EaziconPricing = api;
})(this);
