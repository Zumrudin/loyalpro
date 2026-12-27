'use strict';
const { diagnose, advance, message } = require('./services/messenger-health/model');
const now = Date.now();
const ready = {runtimePresent:true,source:'runtime',authState:'ready',connectionState:'connected',checkedAt:new Date(now).toISOString()};
test.each([
  [{},'connected'], [{connectionState:'disconnected'},'connection_disconnected'], [{authState:'wait_qr'},'auth_required'],
  [{runtimePresent:false,source:'database'},'runtime_missing'], [{authState:'other'},'diagnostics_unknown'],
  [{checkedAt:new Date(now-180000)},'diagnostics_unknown'], [{connectionState:'???'},'diagnostics_unknown']
])('diagnosis allowlists runtime and distinguishes auth from transport %p', (change,code) => {
  expect(diagnose({...ready,...change},now).reasonCode).toBe(code);
});
function series(samples,gap=60000) {
  let state, open=false;
  return samples.map((reason,i) => {
    const stamp = now+i*gap;
    const s = advance(state,{status:reason==='connected' ? 'healthy':'unknown',reasonCode:reason},stamp,open);
    state = {...s,first_failure_at:s.since,sample_at:new Date(stamp)};
    if (s.openNow) open=true;
    if (s.closeNow) open=false;
    return s;
  });
}
test('transient outage, 3 samples, interrupted recovery and 2 confirmations',() => {
  const s = series(['failure','connected','failure','failure','failure','connected','failure','connected','connected','connected']);
  expect(s.flatMap((x,i)=>x.openNow ? [i]:[])).toEqual([4]);
  expect(s.flatMap((x,i)=>x.closeNow ? [i]:[])).toEqual([8]);
});
test('unknown coverage opens in 3, common outage blocks channel, gap breaks streak, auth fails immediately',() => {
  expect(series(Array(3).fill('provider_unsupported'))[2].openNow).toBe(true);
  expect(series(Array(5).fill('gateway_blocked')).every(x=>!x.openNow)).toBe(true);
  expect(series(Array(3).fill('failure'),300000)[2].failures).toBe(1);
  expect(series(['auth_required'])[0].openNow).toBe(true);
});
test('safe templates distinguish historical summary and recovery and include Moscow time',() => {
  const event={id:'3',channel:'max',reason_code:'not_allowlisted',opened_at:'2026-01-01T10:00:00Z',closed_at:'2026-01-01T10:08:00Z'};
  expect(message(1,{kind:'summary'},event)).toContain('Наблюдался сбой');
  expect(message(1,{kind:'recovery'},event)).toContain('13:00 МСК');
  expect(message(1,{kind:'alert'},{...event,closed_at:null})).not.toContain('not_allowlisted');
});
