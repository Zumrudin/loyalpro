'use strict';

const { db } = require('../db');

function adherenceDays(prescription, salonId, clientId) {
  return db.any(
    `WITH days AS (
       SELECT generate_series(
         $1::date,
         LEAST(COALESCE($2::date, CURRENT_DATE), CURRENT_DATE),
         '1 day'::interval
       )::date AS d
         FROM home_care_prescriptions p
        WHERE p.id = $3 AND p.salon_id = $5 AND p.client_id IS NOT DISTINCT FROM $4
     )
     SELECT
       d.d AS date,
       (
         SELECT COUNT(*)::int FROM home_care_items i
          WHERE i.prescription_id = $3
            AND i.time_of_day IN ('morning','evening','additional')
            AND (i.days_of_week IS NULL
                 OR cardinality(i.days_of_week) = 0
                 OR (EXTRACT(ISODOW FROM d.d)::int - 1) = ANY(i.days_of_week))
       ) AS expected,
       (
         SELECT COUNT(*)::int FROM home_care_completions c
          JOIN home_care_items i ON i.id = c.item_id
          WHERE i.prescription_id = $3
            AND c.client_id      = $4
            AND c.completion_date = d.d
            AND i.time_of_day IN ('morning','evening','additional')
       ) AS completed
     FROM days d
     ORDER BY d.d`,
    [prescription.start_date, prescription.end_date, prescription.id, clientId, salonId]
  );
}

module.exports = { adherenceDays };
