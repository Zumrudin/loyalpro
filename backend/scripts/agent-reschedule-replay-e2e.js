#!/usr/bin/env node
'use strict';

require('./run-local-journal-checks')(
  'agent-reschedule-booking.test.js',
  'agent-chain-reschedule.test.js',
);
