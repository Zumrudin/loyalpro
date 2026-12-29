'use strict';

module.exports = `
CREATE TABLE IF NOT EXISTS gift_certificate_visit_uses (
  salon_id INTEGER NOT NULL,
  record_id BIGINT NOT NULL CHECK (record_id > 0),
  certificate_id INTEGER NOT NULL,
  event_id BIGINT NOT NULL,
  undo_event_id BIGINT,
  outbox_id BIGINT NOT NULL,
  PRIMARY KEY (salon_id, event_id),
  UNIQUE (salon_id, undo_event_id),
  FOREIGN KEY (salon_id, certificate_id) REFERENCES gift_certificates(salon_id, id),
  FOREIGN KEY (salon_id, event_id) REFERENCES gift_certificate_events(salon_id, id),
  FOREIGN KEY (salon_id, undo_event_id) REFERENCES gift_certificate_events(salon_id, id)
);
CREATE INDEX IF NOT EXISTS gift_certificate_visit_active
  ON gift_certificate_visit_uses (salon_id, record_id) WHERE undo_event_id IS NULL;
`;
