'use strict';

const LABEL_TITLE = 'Не отправлять уведомления';
// Imported category ids are positive. This id is reserved for the local category.
const LOCAL_LABEL_ID = -1;
const titleKey = (value) => typeof value === 'string' ? value.trim().replace(/\s+/gu, ' ').toLowerCase() : '';
const isOptOutTitle = (label) => titleKey(label?.title || label?.name) === titleKey(LABEL_TITLE);
const isLocalNotificationLabelId = (id) => id === LOCAL_LABEL_ID || id === String(LOCAL_LABEL_ID);

function withNotificationLabel(labels) {
  const values = Array.isArray(labels) ? labels : [];
  return values.some(isOptOutTitle) ? values : [...values, { id: LOCAL_LABEL_ID, title: LABEL_TITLE }];
}

module.exports = { LABEL_TITLE, LOCAL_LABEL_ID, isOptOutTitle, isLocalNotificationLabelId, withNotificationLabel };
