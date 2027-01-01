#!/usr/bin/env node
'use strict';

require('./run-local-journal-checks')(
  'agent-additional-proposals.test.js',
  'agent-book-chain.test.js',
  'agent-chain-reschedule.test.js',
);
