'use strict';

const {runImport} = require('./services/abonements/import');
const {parseArgs,reportError} = require('./scripts/abonements-import');

function fixture() {
  return {version:1, company_id:'11', as_of:'2026-03-01', expected_passes:1, expected_operations:2,
    passes:[{company_id:11, client_id:'123', history_count:2, freeze_used:0, frozen_on:null,
      terms:{limit:5,duration:1,unit:'year',activation:'sale',autoDays:null,freezeDays:10},
      snapshot:{id:42,number:'00042',type:{title:'Тестовый курс',cost:'100.50'},status:{slug:'activated'},
        client:{id:123},created_date:'2026-02-01T00:00:00+04:00',activated_date:'2026-02-01',
        expiration_date:'2027-01-31',is_frozen:false,is_united_balance:true,is_united_balance_unlimited:false,
        united_balance_services_count:3,balance_container:{links:[{count:0,service:{id:24,title:'Процедура'}}]}}}],
    operations:[{id:14,company_id:11,abonement_id:42,kind:'price',amount:'-10.50',occurred_at:'2026-02-05T13:00:00+03:00'},
      {id:13,company_id:11,abonement_id:42,kind:'use',quantity:2,service_id:24,occurred_at:'2026-02-04T13:00:00+03:00'}]};
}

function database(options = {}) {
  const calls = [];
  const c = {query:async (sql,params) => {
    calls.push({sql,params});
    if (sql.startsWith('SET TRANSACTION')) return {};
    if (/FROM salons /.test(sql)) {
      expect(params).toEqual([91]);
      return {rows:[{yclients_company_id:options.company ?? '11'}]};
    }
    if (/FROM clients /.test(sql)) {
      expect(params).toEqual([91,['123']]);
      return {rows:options.clients ?? [{id:61,external_id:'123'}]};
    }
    if (/FROM service_catalog/.test(sql)) {
      expect(sql).toMatch(/salon_id=\$1 AND yclients_company_id=\$2/);
      expect(params.slice(0,2)).toEqual([91,'11']);
      return {rows:options.services ?? [{id:71,external_id:'24'}]};
    }
    if (/FROM stock_sale_abonements/.test(sql)) {
      expect(params[0]).toBe(91);
      return {rows:options.reservations ?? []};
    }
    if (/FROM abonement_passes/.test(sql)) {
      expect(params[0]).toBe(91);
      return {rows:options.existing ?? []};
    }
    throw new Error('unexpected query');
  }};
  return {calls,transaction:async fn => fn(c),importPass:jest.fn().mockResolvedValue('created'),c};
}

test('dry run uses read-only transaction and reports only counters',async () => {
  const db = database();
  expect(await runImport(91,fixture(),db)).toEqual({mode:'dry-run',passes:1,operations:2,pending:1,created:0,skipped:0});
  expect(db.calls[0].sql).toMatch(/READ ONLY$/);
  expect(db.importPass).not.toHaveBeenCalled();
});

test('apply maps source ids, preserves source dates and visits, orders history and excludes private fields',async () => {
  const db = database(), input = fixture();
  input.passes[0].snapshot.private_input = 'sensitive-test-marker';
  input.operations[0].comment = 'sensitive-test-marker';
  expect(await runImport(91,input,{...db,apply:true})).toMatchObject({created:1,pending:0});
  const [c,salon,entry] = db.importPass.mock.calls[0];
  expect(c).toBe(db.c);
  expect(salon).toBe(91);
  expect(entry).toMatchObject({externalId:'42',clientId:61,number:'00042',state:{issuedOn:'2026-02-01',remaining:{shared:3},
    type:{price:100.5,services:[{id:71,title:'Процедура',limit:null}]}},
    events:[{externalId:'13',kind:'use',serviceId:71,quantity:2,occurredAt:'2026-02-04T10:00:00.000Z'},
      {externalId:'14',kind:'price',amount:-10.5}]});
  expect(JSON.stringify(entry)).not.toContain('sensitive-test-marker');
  const existing = [{external_id:'42',client_id:61,number:'00042',source_hash:entry.sourceHash}];
  input.operations.reverse();
  const next = database({existing});
  expect(await runImport(91,input,{...next,apply:true})).toMatchObject({created:0,skipped:1});
  expect(next.importPass).not.toHaveBeenCalled();
  input.operations[0].quantity++;
  await expect(runImport(91,input,next)).rejects.toMatchObject({code:'source_conflict',section:'passes',row:1});
});

test('split unlimited and finite limits use individual links',async () => {
  const input = fixture(), row = input.passes[0];
  row.terms.limit = null;
  row.terms.service_limits = {'24':5,'25':null};
  row.snapshot.is_united_balance = false;
  row.snapshot.balance_container.links = [
    {service:{id:25,title:'Вторая'},count:0,is_unlimited:true},
    {service:{id:24,title:'Первая'},count:3,is_unlimited:false}];
  const db = database({services:[{id:71,external_id:'24'},{id:72,external_id:'25'}]});
  await runImport(91,input,{...db,apply:true});
  expect(db.importPass.mock.calls[0][2].state.remaining).toEqual({71:3,72:null});
});

test.each([
  ['archived',3,null,true],['exhausted',0,null,false],['expired',3,'2026-02-25',false]
])('keeps historical pass %s',async (slug,remaining,expires,cancelled) => {
  const input = fixture(), a = input.passes[0].snapshot;
  a.status = {slug};
  a.united_balance_services_count = remaining;
  if (expires) a.expiration_date = expires;
  const db = database();
  await runImport(91,input,{...db,apply:true});
  expect(db.importPass.mock.calls[0][2].state).toMatchObject({remaining:{shared:remaining},cancelled});
});

test('an explicitly empty operation history creates no synthetic usage',async () => {
  const input = fixture(), row = input.passes[0];
  row.snapshot.united_balance_services_count = 5;
  input.expected_operations = row.history_count = 0;
  input.operations = [];
  const db = database();
  await runImport(91,input,{...db,apply:true});
  expect(db.importPass.mock.calls[0][2].events).toEqual([]);
});

test.each([
  [i=>i.expected_passes++, 'incomplete_export'],
  [i=>i.passes[0].history_count++, 'incomplete_history'],
  [i=>i.passes[0].snapshot.company_id = 77, 'company_mismatch'],
  [i=>i.passes[0].snapshot.client.id = 99, 'client_mismatch'],
  [i=>i.operations[0].company_id = 77, 'company_mismatch'],
  [i=>i.operations[1].service_id = 88, 'operation_service_mismatch'],
  [i=>i.operations[0].abonement_id = 77, 'orphan_operation'],
  [i=>i.operations[0].id = 13, 'duplicate_operation'],
  [i=>delete i.passes[0].terms.freezeDays, 'missing_type_terms'],
  [i=>i.passes[0].snapshot.balance_container.links = [{category:{id:1,title:'Категория'}}], 'missing_category_members'],
  [i=>i.passes[0].snapshot.created_date = '2026-02-31', 'invalid_timestamp'],
  [i=>i.operations[1].occurred_at = '2026-03-20T13:00:00+03:00', 'operation_outside_snapshot'],
  [i=>i.passes[0].snapshot.status = {slug:'unexpected'}, 'unknown_status'],
  [i=>i.passes[0].snapshot.status = {slug:'expired'}, 'status_conflict'],
  [i=>i.passes[0].snapshot.id = 1e17, 'invalid_external_id'],
])('rejects invalid bundle before writing %#',async (change,code) => {
  const input = fixture(), db = database();
  change(input);
  await expect(runImport(91,input,{...db,apply:true})).rejects.toMatchObject({code});
  expect(db.importPass).not.toHaveBeenCalled();
});

test.each([
  [{company:'77'},'company_mismatch'],
  [{clients:[]},'missing_client_mapping'],
  [{clients:[{id:61,external_id:'123'},{id:62,external_id:'123'}]}, 'ambiguous_mapping'],
  [{services:[]},'missing_service_mapping'],
  [{reservations:[{number:'00042'}]},'number_conflict'],
  [{existing:[{number:'00042',external_id:null}]}, 'number_conflict'],
  [{existing:[{number:'different',external_id:'42'}]},'source_conflict'],
])('blocks conflicting local mapping %#',async (options,code) => {
  const db = database(options);
  await expect(runImport(91,fixture(),{...db,apply:true})).rejects.toMatchObject({code});
  expect(db.importPass).not.toHaveBeenCalled();
});

test('CLI requires explicit apply and masks untrusted error details', () => {
  const args = ['--file','example.json','--salon','91'];
  expect(parseArgs(args)).toMatchObject({apply:false,salonId:91});
  expect(parseArgs([...args,'--apply'])).toMatchObject({apply:true});
  expect(()=>parseArgs([...args,'--force'])).toThrow('invalid_arguments');
  expect(()=>parseArgs(['--file','example.json'])).toThrow('invalid_arguments');
  expect(reportError(new Error('sensitive-test-marker'))).toEqual({error:'import_failed'});
});

test.each(['shared','split'])('imports time-of-export category members in %s mode',async mode => {
  const input = fixture(), row = input.passes[0];
  row.snapshot.is_united_balance = mode === 'shared';
  row.snapshot.balance_container.links = [{category:{id:5,title:'Категория'},count:3}];
  row.category_services = {'5':[{id:24,title:'Первая'},{id:25,title:'Вторая'}]};
  if (mode === 'split') {
    row.terms.service_limits = {'category:5':5};
    row.terms.limit = null;
  }
  const db = database({services:[{id:71,external_id:'24'},{id:72,external_id:'25'}]});
  await runImport(91,input,{...db,apply:true});
  const state = db.importPass.mock.calls[0][2].state;
  if (mode === 'split') {
    expect(state.remaining).toEqual({'category:5':3});
    expect(state.type.services.map(s => s.poolId)).toEqual(['category:5','category:5']);
  } else expect(state.remaining).toEqual({shared:3});
  row.snapshot.balance_container.links.push({service:{id:24,title:'Первая'},count:3});
  if (mode === 'split') row.terms.service_limits['24'] = 5;
  await expect(runImport(91,input,db)).rejects.toMatchObject({code:'duplicate_service'});
});

test('accepts YCLIENTS Unix seconds and records the Moscow calendar day and stable missing number',async () => {
  const db = database(), input = fixture(), row = input.passes[0];
  row.snapshot.number = '';
  row.snapshot.created_date = row.snapshot.activated_date = Date.parse('2026-01-31T21:15:00Z') / 1000;
  delete row.snapshot.expiration_date;
  row.expires_on = '2027-01-31';
  await runImport(91,input,{...db,apply:true});
  expect(db.importPass.mock.calls[0][2]).toMatchObject({number:'YC-42',state:{issuedOn:'2026-02-01',activatedOn:'2026-02-01'}});
});

test('rejects a future snapshot before any database connection',async () => {
  const input = fixture(), transaction = jest.fn();
  input.as_of = '9999-12-31';
  await expect(runImport(91,input,{transaction})).rejects.toMatchObject({code:'invalid_manifest'});
  expect(transaction).not.toHaveBeenCalled();
});

test('keeps Moscow-midnight operations and assigns stable keys to freeze boundaries with no transaction ID', async () => {
  const input = fixture(), db = database();
  input.expected_operations = input.passes[0].history_count = 2;
  input.operations = [{company_id:11, abonement_id:42, kind:'freeze', occurred_at:'2026-01-31T21:15:00Z'},
    {company_id:11, abonement_id:42, kind:'unfreeze', occurred_at:'2026-02-01T22:15:00Z'}];
  await runImport(91,input,{...db, apply:true});
  expect(db.importPass.mock.calls[0][2].events.map(e => e.externalId)).toEqual([
    'freeze:42:2026-01-31T21:15:00.000Z','unfreeze:42:2026-02-01T22:15:00.000Z']);
});

test('rejects discrepancies with chronology and known source dates', async () => {
  const input = fixture(), db = database();
  input.passes[0].issued_on = '2026-03-01';
  await expect(runImport(91,input,db)).rejects.toMatchObject({code:'snapshot_date_conflict'});
});
