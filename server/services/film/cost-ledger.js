const currencyCode = column => `NULLIF(UPPER(TRIM(${column})), '')`;
const displayedCurrency = currency => `(${currency} IS NULL OR ${currency} = 'CNY')`;

const costLedger = `WITH costs AS (
  SELECT 'item:' || id AS entity, film_id, ${currencyCode('purchase_currency')} AS currency,
    COALESCE(NULLIF(purchase_price, ''), 0) + COALESCE(NULLIF(purchase_shipping_share, ''), 0) AS purchase, 0 AS develop,
    strftime('%Y-%m', COALESCE(NULLIF(purchase_date, ''), created_at)) AS month
  FROM film_items WHERE deleted_at IS NULL
  UNION ALL
  SELECT 'item:' || id, film_id, ${currencyCode('develop_currency')},
    0, COALESCE(NULLIF(develop_price, ''), 0) + COALESCE(NULLIF(develop_shipping, ''), 0),
    strftime('%Y-%m', develop_date)
  FROM film_items WHERE deleted_at IS NULL AND (NULLIF(develop_price, '') IS NOT NULL OR NULLIF(develop_shipping, '') IS NOT NULL)
  UNION ALL
  SELECT 'roll:' || r.id, r.filmId, NULL, COALESCE(r.purchase_cost, 0), 0, strftime('%Y-%m', r.start_date)
  FROM rolls r WHERE NOT EXISTS (SELECT 1 FROM film_items fi WHERE fi.id = r.film_item_id AND fi.deleted_at IS NULL)
  UNION ALL
  SELECT 'roll:' || r.id, r.filmId, NULL, 0, r.develop_cost,
    strftime('%Y-%m', COALESCE(NULLIF(r.develop_date, ''), r.start_date))
  FROM rolls r WHERE NULLIF(r.develop_cost, '') IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM film_items fi WHERE fi.id = r.film_item_id AND fi.deleted_at IS NULL)
)`;

module.exports = { costLedger, currencyCode, displayedCurrency };
