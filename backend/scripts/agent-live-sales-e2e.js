#!/usr/bin/env node
'use strict';

require('./run-local-journal-checks')(
  'agent-book-chain.test.js',
  'agent-booking-write-guards.test.js',
  'agent-tools.test.js',
);
