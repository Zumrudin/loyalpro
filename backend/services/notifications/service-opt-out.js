'use strict';

const SERVICE_OPT_OUT_REASON = 'услуга «Запрет на отправку»';

// Match the service itself, not mentions of it in comments or other service names.
// Titles travel with record events and are retained in notification_record_state.
function hasServiceOptOut(services) {
  return Array.isArray(services) && services.some((service) =>
    typeof service?.title === 'string'
    && service.title.trim().replace(/\s+/gu, ' ').toLowerCase() === 'запрет на отправку');
}

module.exports = { hasServiceOptOut, SERVICE_OPT_OUT_REASON };
