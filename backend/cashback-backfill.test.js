'use strict';

const vm = require('node:vm');
const fs = require('node:fs');

test.each(['cashback-backfill', 'care-backfill', 'notifications-backfill-reminders',
  'run-full-sync', 'journal-mirror-backfill', 'yclients-reconcile-e2e'])(
  '%s refuses a historical write before loading any database or network dependency', name => {
    const source = fs.readFileSync(require.resolve('./scripts/' + name), 'utf8');
    const load = jest.fn(() => { throw Error('unexpected dependency'); });
    const process = {argv:['node', name, '--write', '--execute', '--salon=1']};
    const error = jest.fn();
    vm.runInNewContext(source, { process, console: {error}, require: load });
    expect(load).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('отключены'));
  });
