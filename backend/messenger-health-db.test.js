'use strict';
jest.mock('./db', () => ({db:{query:jest.fn()},withTransaction:jest.fn()}));
jest.mock('./config',()=>({MESSENGER_HEALTH:{enabled:true,deliveryEnabled:true}}));
jest.mock('./services/messaging/gateway-client',()=>({health:jest.fn(),verifyGroup:jest.fn(),sendGroup:jest.fn(),groupDeliveryStatus:jest.fn()}));
jest.mock('./services/messenger-health-fallback',()=>({isConfigured:jest.fn(),verifyDestination:jest.fn(),send:jest.fn()}));
const {Pool}=require('pg');
const {db,withTransaction}=require('./db');
const config=require('./config').MESSENGER_HEALTH;
const gw=require('./services/messaging/gateway-client');
const backup=require('./services/messenger-health-fallback');
const service=require('./services/messenger-health');
const {check}=require('./services/messenger-health/probe');
const {processOne}=require('./services/messenger-health/delivery');
const {MESSENGER_HEALTH_DDL}=require('./migrations');
const socket=process.env.MESSENGER_HEALTH_TEST_SOCKET;
const binding={enabled:false,channels:['tdlib','whatsapp','max'],senderAccountId:'10',groupId:'-123',topicId:null,backupEnabled:false};
const live=(authState='ready',connectionState='connected')=>({runtimePresent:true,authState,connectionState,source:'runtime',checkedAt:new Date().toISOString()});
(socket ? describe:describe.skip)('messenger monitor isolated PostgreSQL',()=>{
  const schema='health_test_'+process.pid+'_'+Date.now();
  let pool;
  const sql=(q,params)=>pool.query(q,params);
  const all=async(q,params)=>(await sql(q,params)).rows;
  const due=async(id=1)=>sql('UPDATE messenger_health_settings SET next_check_at=NULL WHERE salon_id=$1',[id]);
  const flush=async()=>{await sql('UPDATE messenger_health_outbox SET due_at=now() WHERE salon_id=1');return processOne(1);};
  const sendTest = async route => service.test(1,route,(await service.snapshot(1)).settings.destinationVersion);
  async function setup(options={}) {
    await service.save(1,{...binding,...options});
    await sendTest('mila');
    expect((await service.snapshot(1)).settings.testDeliveredAt).toBeNull();
    await flush();
    await service.save(1,{...binding,...options,enabled:true});
  }
  beforeAll(async()=>{
    if(!socket.startsWith('/tmp/') || !/^\d+$/.test(process.env.MESSENGER_HEALTH_TEST_PORT || '')) throw Error('isolated PostgreSQL /tmp socket and port required');
    pool=new Pool({host:socket,port:Number(process.env.MESSENGER_HEALTH_TEST_PORT),user:'postgres',database:'postgres',max:8,options:'-c search_path='+schema});
    await sql('CREATE SCHEMA '+schema);
    await sql('CREATE TABLE salons(id int PRIMARY KEY,is_active boolean DEFAULT TRUE);CREATE TABLE messenger_accounts(id int PRIMARY KEY,salon_id int NOT NULL REFERENCES salons,channel text,provider text,status text)');
    await sql(MESSENGER_HEALTH_DDL); await sql(MESSENGER_HEALTH_DDL);
    db.query.mockImplementation(sql);
    withTransaction.mockImplementation(async fn=>{
      const c=await pool.connect();
      try{await c.query('BEGIN');const result=await fn(c);await c.query('COMMIT');return result;}
      catch(e){await c.query('ROLLBACK');throw e;}
      finally{c.release();}
    });
  });
  beforeEach(async()=>{
    jest.clearAllMocks(); config.enabled=true;config.deliveryEnabled=true;
    await sql('TRUNCATE salons CASCADE');
    await sql(`INSERT INTO salons(id) VALUES(1),(2);
      INSERT INTO messenger_accounts VALUES (10,1,'tdlib','gateway','active'),(11,1,'whatsapp','gateway','active'),
      (12,1,'max','gateway','active'),(20,2,'tdlib','gateway','active')`);
    gw.health.mockImplementation(async()=>live());
    gw.verifyGroup.mockResolvedValue({verified:true});gw.sendGroup.mockResolvedValue({deliveryId:'g42'});
    gw.groupDeliveryStatus.mockResolvedValue({status:'confirmed'});backup.isConfigured.mockReturnValue(true);
    backup.verifyDestination.mockResolvedValue({ok:true});backup.send.mockResolvedValue({status:'confirmed',id:'44'});
  });
  afterAll(async()=>{if(pool){await sql('DROP SCHEMA '+schema+' CASCADE');await pool.end();}});
  test('empty settings, tenant FK, missing account/unsupported provider, disabled manual checks, rate limit and safe fields',async()=>{
    expect((await service.snapshot(1)).settings.enabled).toBe(false);
    await expect(service.save(2,binding)).rejects.toMatchObject({status:400});
    expect(gw.verifyGroup).not.toHaveBeenCalled();
    await expect(sql("UPDATE messenger_health_settings SET sender_account_id=10 WHERE salon_id=2")).rejects.toMatchObject({code:'23503'});
    await sql("UPDATE messenger_accounts SET provider='chatpush' WHERE id=12;UPDATE messenger_accounts SET status='disabled' WHERE id=11");
    await check(1,true);
    const snapshot=await service.snapshot(1);
    expect(snapshot.states.map(s=>s.reasonCode)).toEqual(['connected','no_account','provider_unsupported','connected']);
    expect(snapshot.system.heartbeatAt).toBeNull();
    await expect(check(1,true)).rejects.toMatchObject({status:429});
    expect(gw.health).toHaveBeenCalledWith(10,1);expect(gw.sendGroup).not.toHaveBeenCalled();
    expect((await service.getHeartbeat(2)).checkedAt).toBeNull();
    await sql("UPDATE messenger_health_states SET checked_at=now()-interval '3 minutes' WHERE salon_id=1");
    expect((await service.snapshot(1)).states[0]).toMatchObject({status:'unknown',reasonCode:'stale_check'});
  });
  test('access, verified destination and confirmed owner test are required; accepted is not confirmation',async()=>{
    gw.verifyGroup.mockResolvedValueOnce({verified:false});
    await expect(service.save(1,binding)).rejects.toMatchObject({code:'group_unverified'});
    await service.save(1,binding);
    await expect(service.save(1,{...binding,enabled:true})).rejects.toMatchObject({code:'test_required'});
    await sendTest('mila');
    expect((await service.snapshot(1)).settings.testDeliveredAt).toBeNull();
    await expect(sendTest('mila')).rejects.toMatchObject({status:429});
    await Promise.all([flush(),flush()]);
    expect(gw.sendGroup).toHaveBeenCalledTimes(1);expect(gw.groupDeliveryStatus).toHaveBeenCalledTimes(1);
    expect((await service.snapshot(1)).settings.testDeliveredAt).not.toBeNull();
  });
  test('overlapping workers, common gateway failure, coalesced missed alerts, 2-sample recovery',async()=>{
    await setup();gw.health.mockRejectedValue(new Error('network'));
    const overlapping=await Promise.all([check(1),check(1)]);
    expect(overlapping.sort()).toEqual([false,true]);
    for(let i=0;i<2;i++){await due();await check(1);}
    let snapshot=await service.snapshot(1);
    expect(snapshot.incidents).toHaveLength(1);
    expect(snapshot.incidents[0]).toMatchObject({channel:'gateway',affectedChannels:binding.channels});
    expect(snapshot.deliveries.filter(e=>e.kind==='alert')).toHaveLength(1);
    await processOne(1);
    expect(gw.sendGroup).toHaveBeenCalledTimes(1);
    gw.health.mockImplementation(async()=>live());
    for(let i=0;i<2;i++){await due();await check(1);}
    snapshot=await service.snapshot(1);
    expect(snapshot.incidents[0].closedAt).not.toBeNull();
    expect(snapshot.deliveries.find(e=>e.kind==='alert').status).toBe('cancelled');
    expect(snapshot.deliveries.find(e=>e.kind==='summary').status).toBe('pending');
    await Promise.all([processOne(1),processOne(1)]);
    expect(gw.sendGroup).toHaveBeenCalledTimes(2);
    expect((await service.getHeartbeat(1)).checkedAt).not.toBeNull();
  });
  test('auth opens immediately, changed account during probe discards stale result, pause expiry and audit',async()=>{
    await setup();
    gw.health.mockImplementation(async id=>id===12 ? live('logged_out','disconnected'):live());
    await service.pause(1,7,{channel:'max',minutes:30});await check(1);await processOne(1);
    expect(gw.sendGroup).toHaveBeenCalledTimes(1);
    let snapshot=await service.snapshot(1);
    expect(snapshot.incidents[0].reasonCode).toBe('auth_required');
    expect(snapshot.deliveries.find(e=>e.kind==='alert').reasonCode).toBe('paused');
    expect(await all('SELECT salon_id,actor_id FROM messenger_health_pause_audit')).toEqual([{salon_id:1,actor_id:7}]);
    await sql("UPDATE messenger_health_states SET paused_until=now()-interval '1 second' WHERE channel='max' AND salon_id=1");
    await flush();await flush();
    expect(gw.sendGroup).toHaveBeenCalledTimes(2);
    gw.health.mockImplementation(async id=>{
      if(id===12) await sql("UPDATE messenger_accounts SET status='disabled' WHERE salon_id=1 AND id=12;INSERT INTO messenger_accounts VALUES (13,1,'max','chatpush','active')");
      return live();
    });
    await due();await check(1);snapshot=await service.snapshot(1);
    expect(snapshot.states.find(s=>s.channel==='max')).toMatchObject({accountId:13,status:'unknown',checkedAt:null});
    await due();await check(1);snapshot=await service.snapshot(1);
    expect(snapshot.states.find(s=>s.channel==='max').reasonCode).toBe('provider_unsupported');
    expect(snapshot.incidents[0].closedAt).not.toBeNull();
  });
  test('unknown send, lost process and 10 inconclusive delivery polls never resubmit',async()=>{
    await service.save(1,binding);
    gw.sendGroup.mockRejectedValueOnce(Object.assign(new Error(),{code:'uncertain'}));
    await sendTest('mila');await flush();
    expect((await service.snapshot(1)).deliveries[0].status).toBe('unknown');
    await sql("UPDATE messenger_health_settings SET manual_test_at=NULL WHERE salon_id=1");
    await sendTest('mila');gw.groupDeliveryStatus.mockResolvedValue({status:'accepted'});
    for(let i=0;i<10;i++)await flush();
    expect((await service.snapshot(1)).deliveries.every(e=>e.status==='unknown')).toBe(true);
    await sql("UPDATE messenger_health_outbox SET status='sending',lease_until=now()-interval '1 minute' WHERE salon_id=1");
    await processOne(1);
    expect(gw.sendGroup).toHaveBeenCalledTimes(2);
    expect(backup.send).not.toHaveBeenCalled();
  });
  test('a tested backup handles a primary outage, but an ambiguous primary cannot fail over',async()=>{
    await setup({backupEnabled:true});
    await sql("UPDATE messenger_health_settings SET manual_test_at=NULL WHERE salon_id=1");
    await sendTest('backup');
    expect((await service.snapshot(1)).settings.backupTestDeliveredAt).not.toBeNull();
    gw.health.mockImplementation(async id=>id===12 ? live('logged_out'):live());await check(1);
    gw.sendGroup.mockRejectedValueOnce(Object.assign(new Error(),{code:'uncertain'}));await processOne(1);
    expect(backup.send).toHaveBeenCalledTimes(1);
    gw.health.mockImplementation(async id=>id===10 || id===11 ? live('logged_out'):live());
    await due();await check(1);await processOne(1);
    expect(backup.send).toHaveBeenCalledTimes(2);
  });
  test('changing destination cancels old pending events and queues only open incidents after destination test',async()=>{
    await setup();
    gw.health.mockImplementation(async id=>id===11 ? live('logged_out'):live());
    await check(1);
    await service.save(1,{...binding,enabled:true,groupId:'-456',topicId:5});
    let snap=await service.snapshot(1);
    expect(snap.settings.testDeliveredAt).toBeNull();
    expect(snap.deliveries.find(e=>e.kind==='alert').status).toBe('cancelled');
    await sql('UPDATE messenger_health_settings SET manual_test_at=NULL WHERE salon_id=1');
    await sendTest('mila');await flush();await processOne(1);
    expect(gw.sendGroup.mock.calls.at(-1)).toEqual([10,'-456',5,expect.any(String),1]);
    expect((await service.snapshot(1)).deliveries.filter(e=>e.kind==='alert')).toHaveLength(2);
  });
  test('rolled back enqueue also rolls back telemetry, incident and completed heartbeat; expired lease is reclaimable',async()=>{
    await setup();
    await sql("ALTER TABLE messenger_health_outbox ADD CONSTRAINT test_no_alert CHECK (kind <> 'alert')");
    gw.health.mockImplementation(async id=>id===12 ? live('logged_out'):live());
    try {
      await expect(check(1)).rejects.toMatchObject({code:'23514'});
      expect((await service.snapshot(1)).incidents).toHaveLength(0);
      expect((await service.getHeartbeat(1)).checkedAt).toBeNull();
      expect(await all('SELECT * FROM messenger_health_states WHERE salon_id=1')).toEqual([]);
    } finally {await sql('ALTER TABLE messenger_health_outbox DROP CONSTRAINT test_no_alert');}
    await sql("UPDATE messenger_health_settings SET lease_until=now()-interval '1 second' WHERE salon_id=1");
    await check(1);
    const out=await all("SELECT * FROM messenger_health_outbox WHERE salon_id=1 AND kind='alert'");
    expect(out).toHaveLength(1);
    await expect(sql(`INSERT INTO messenger_health_outbox(salon_id,incident_id,kind,destination_version,sender_account_id,group_id)
      SELECT salon_id,incident_id,kind,destination_version,sender_account_id,group_id FROM messenger_health_outbox WHERE salon_id=1 AND kind='alert'`)).rejects.toMatchObject({code:'23505'});
  });
  test('rejected group, stale UI destination, stale diagnostic, and scoped admin view',async()=>{
    await service.save(1,binding);
    await expect(service.test(1,'mila','1')).rejects.toMatchObject({code:'settings_changed'});
    expect(gw.sendGroup).not.toHaveBeenCalled();
    const admin=await service.snapshot(1,'admin');
    expect(admin.senders).toEqual([]);expect(admin.settings.groupId).toBeUndefined();
    gw.sendGroup.mockRejectedValueOnce(Object.assign(new Error(),{code:'group_forbidden'}));
    await sendTest('mila');
    expect((await service.snapshot(1)).deliveries[0]).toMatchObject({status:'failed',reasonCode:'group_forbidden'});
    await check(1,true);
    await sql("UPDATE messenger_health_states SET checked_at=now()-interval '4 minutes' WHERE salon_id=1");
    expect((await service.snapshot(1)).states.every(s=>s.status==='unknown' && s.reasonCode==='stale_check')).toBe(true);
  });
  test('reminder is hourly, with a single recovery after prior confirmed alert',async()=>{
    await setup();gw.health.mockImplementation(async id=>id===11 ? live('logged_out'):live());
    await check(1);await processOne(1);await flush();
    await due();await check(1);
    expect((await service.snapshot(1)).deliveries.some(e=>e.kind==='reminder')).toBe(false);
    await sql("UPDATE messenger_health_incidents SET next_reminder_at=now()-interval '1 second' WHERE salon_id=1");
    await due();await check(1);await due();await check(1);
    gw.health.mockImplementation(async()=>live());await due();await check(1);await due();await check(1);
    const events=(await service.snapshot(1)).deliveries;
    expect(events.filter(e=>e.kind==='reminder').map(e=>e.status)).toEqual(['cancelled']);
    expect(events.filter(e=>e.kind==='recovery').map(e=>e.status)).toEqual(['pending']);
  });
  test('a closing notice waits for the accepted alarm, then uses the confirmed recovery wording',async()=>{
    await setup();
    gw.health.mockImplementation(async id=>id===12 ? live('logged_out'):live());
    await check(1);await processOne(1);
    gw.health.mockImplementation(async()=>live());
    for(let i=0;i<2;i++){await due();await check(1);}
    const history=(await service.snapshot(1)).deliveries;
    const closing=history.find(e=>e.kind==='summary'), alarm=history.find(e=>e.kind==='alert');
    expect(alarm.status).toBe('accepted');
    await processOne(1,closing.id);
    expect((await service.snapshot(1)).deliveries.find(e=>e.id===closing.id)).toMatchObject({status:'pending',reasonCode:'awaiting_prior_delivery'});
    expect(gw.sendGroup).toHaveBeenCalledTimes(2);
    await sql('UPDATE messenger_health_outbox SET due_at=now() WHERE salon_id=1');
    await processOne(1,alarm.id);await processOne(1,closing.id);
    expect((await service.snapshot(1)).deliveries.find(e=>e.id===closing.id)).toMatchObject({kind:'recovery',status:'accepted'});
    expect(gw.sendGroup.mock.calls.at(-1)[3]).toContain('снова на связи');
  });
  test('a route replacement between probe and dispatch cancels the stale alarm before calling either transport',async()=>{
    await setup();
    gw.health.mockImplementation(async id=>id===11 ? live('logged_out'):live());
    await check(1);
    await sql("UPDATE messenger_accounts SET status='disabled' WHERE salon_id=1 AND id=11;INSERT INTO messenger_accounts VALUES (13,1,'whatsapp','chatpush','active')");
    await processOne(1);
    expect((await service.snapshot(1)).deliveries.find(e=>e.kind==='alert')).toMatchObject({status:'cancelled',reasonCode:'account_changed'});
    expect(gw.sendGroup).toHaveBeenCalledTimes(1);expect(backup.send).not.toHaveBeenCalled();
  });
  test('the gateway alarm waits for fresh affected routes before using a tested backup',async()=>{
    await setup({backupEnabled:true});
    await sql('UPDATE messenger_health_settings SET manual_test_at=NULL WHERE salon_id=1');await sendTest('backup');
    gw.health.mockRejectedValue(new Error('network'));
    for(let i=0;i<3;i++){await due();await check(1);}
    await sql("UPDATE messenger_accounts SET provider='chatpush' WHERE salon_id=1");
    await processOne(1);
    expect((await service.snapshot(1)).deliveries.find(e=>e.kind==='alert')).toMatchObject({status:'pending',reasonCode:'awaiting_fresh_probe'});
    await due();await check(1);
    expect((await service.snapshot(1)).deliveries.find(e=>e.kind==='alert').status).toBe('cancelled');
    expect(backup.send).toHaveBeenCalledTimes(1);
  });
  test('global gate, tests blocked in observation mode, disabled salon ignored, DB errors do not refresh heartbeat',async()=>{
    config.deliveryEnabled=false;await service.save(1,{...binding,enabled:true});
    await expect(sendTest('mila')).rejects.toMatchObject({code:'delivery_disabled'});
    await service.tick();
    expect(gw.sendGroup).not.toHaveBeenCalled();
    const old=(await service.getHeartbeat(1)).checkedAt;
    await sql("UPDATE salons SET is_active=false WHERE id=1");gw.health.mockClear();
    await due();await service.tick();
    expect(gw.health).not.toHaveBeenCalled();
    expect(await service.getHeartbeat(1)).toEqual({enabled:false,checkedAt:old});
    await sql('UPDATE salons SET is_active=true WHERE id=1');
    db.query.mockRejectedValueOnce(new Error('database unavailable'));
    await expect(service.tick()).rejects.toThrow();
    expect((await service.getHeartbeat(1)).checkedAt).toEqual(old);
    config.enabled=false;expect((await service.tick()).completed).toBe(false);
  });
});
