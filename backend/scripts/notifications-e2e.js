#!/usr/bin/env node
'use strict';

require('./run-local-journal-checks')(
  'notification-local-events.test.js',
  'notification-local-confirm.test.js',
  'notifications-source-switch.test.js',
);
