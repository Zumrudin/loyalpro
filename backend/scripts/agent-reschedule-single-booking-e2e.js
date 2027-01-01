#!/usr/bin/env node
'use strict';

require('./run-local-journal-checks')(
  'agent-reschedule-booking.test.js',
  'agent-booking-modify.test.js',
);
