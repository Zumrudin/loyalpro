#!/usr/bin/env node
'use strict';

require('./run-local-journal-checks')(
  'agent-booking-write-guards.test.js',
  'agent-booking.test.js',
);
