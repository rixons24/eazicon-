// Owner tool: activate a paid plan once payment is confirmed. Until billing is
// connected this is the only way onto standard or premium.
//   npm run set-plan -- <hotelId> <free|standard|premium|trial>
//   npm run set-plan            (lists hotels waiting for an upgrade)
const { pool, query } = require('./pool');
const { PLAN_LIMITS } = require('../services/plans');
const { priceFor } = require('../../public/pricing');

async function main() {
  const [hotelId, plan] = process.argv.slice(2);
  if (!hotelId) {
    const { rows } = await query('SELECT id, name, plan, requested_plan, plan_choice FROM hotels WHERE requested_plan IS NOT NULL ORDER BY created_at');
    console.table(rows.map(({ plan_choice: c, ...hotel }) => {
      const price = c && priceFor({ ...c, voice: hotel.requested_plan === 'premium' });
      return { ...hotel, rooms: c?.rooms, price: !c ? 'unknown' : price === null ? 'to agree' : `$${price} a ${c.yearly ? 'year' : 'month'}` };
    }));
    return;
  }
  if (!Object.hasOwn(PLAN_LIMITS, plan)) throw new Error(`plan must be one of: ${Object.keys(PLAN_LIMITS).join(', ')}`);
  const { rows } = await query(
    `UPDATE hotels SET plan = $2, requested_plan = NULL,
       trial_started_at = CASE WHEN $2 = 'trial' THEN NOW() ELSE trial_started_at END
     WHERE id = $1 RETURNING id, name, plan`, [hotelId, plan]);
  if (!rows[0]) throw new Error(`no hotel with id ${hotelId}`);
  console.table(rows);
}

main().catch(e => { console.error(e.message); process.exitCode = 1; }).finally(() => pool.end());
