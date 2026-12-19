const rollFields = {
  purchase_cost: 'purchase_price',
  develop_cost: 'develop_price',
  develop_lab: 'develop_lab',
  develop_date: 'develop_date',
  develop_process: 'develop_process',
  develop_note: 'develop_note',
  purchase_channel: 'purchase_channel',
  batch_number: 'batch_number',
};

function filmItemJoin(rollAlias) {
  return `LEFT JOIN film_items film_record ON film_record.id = ${rollAlias}.film_item_id AND film_record.deleted_at IS NULL`;
}

function filmRecordColumns(rollAlias, fields = Object.keys(rollFields)) {
  return fields.map(field =>
    `CASE WHEN film_record.id IS NULL THEN ${rollAlias}.${field} ELSE film_record.${rollFields[field]} END AS ${field}`
  ).join(', ');
}

module.exports = { rollFields, filmItemJoin, filmRecordColumns };
