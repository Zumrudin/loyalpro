'use strict';
// All fixtures are session-local TEMP tables in loyalpro_test.
require('dotenv').config({ quiet: true });
const assert = require('node:assert/strict');
const { pool } = require('../db');
const { restore } = require('../services/messaging/restore-max-contact');
(async () => {
  const c = await pool.connect();
  try {
    assert.equal((await c.query('SELECT current_database() AS name')).rows[0].name, 'loyalpro_test');
    const definitions = {
      messenger_accounts: 'id int primary key,salon_id int,channel text,provider text,status text',
      gateway_contacts: 'account_id int,phone text,user_id bigint,primary key(account_id,phone)',
      chatpush_messages: 'id int,salon_id int,chat_id text,channel text,direction text,phone text,client_id int,text text,provider text,customer_id int,external_message_id text',
      gateway_deliveries: 'id int,account_id int,provider_message_id text,status_id int,phone text',
      clients: 'id int,salon_id int,phone text',
      agent_dialogs: 'salon_id int,dialog_key text,status text,dirty boolean,collected jsonb',
      agent_followups: 'id int,salon_id int,dialog_key text,status text',
    };
    for (const [table, definition] of Object.entries(definitions)) await c.query(`CREATE TEMP TABLE ${table} (${definition})`);
    await c.query('SET search_path=pg_temp,public');
    await c.query("INSERT INTO messenger_accounts VALUES (15,1,'max','gateway','active'),(16,2,'max','gateway','active')");
    await c.query("INSERT INTO clients VALUES(7,1,'70000000000'),(8,2,'70000000000')");
    await c.query("INSERT INTO chatpush_messages VALUES (10,1,'123','max','incoming','70000000000',7,NULL,'chatpush',0,'old'),(20,1,'123','max','incoming',NULL,NULL,'Synthetic 70000000000','gateway',15,'confirmation'),(30,2,'456','max','incoming','70000000000',8,NULL,'chatpush',0,'other')");
    const deps = { pool: { connect: async () => ({ query: (...a) => c.query(...a), release() {} }) } };
    const target = { salonId: 1, accountId: 15, peerId: '123', confirmationMessageId: 20 };
    assert.equal((await restore(target, deps)).inserted, false);
    assert.equal((await c.query('SELECT count(*)::int AS n FROM gateway_contacts')).rows[0].n, 0);
    await assert.rejects(restore({ ...target, salonId: 2, apply: true }, deps), { code: 'account_not_active' });
    assert.equal((await restore({ ...target, apply: true }, deps)).inserted, true);
    assert.equal((await restore({ ...target, apply: true }, deps)).alreadyPresent, true);
    await c.query('UPDATE gateway_contacts SET user_id=456 WHERE account_id=15');
    await assert.rejects(restore({ ...target, apply: true }, deps), { code: 'mapping_conflict' });
    assert.equal((await c.query('SELECT user_id::text FROM gateway_contacts WHERE account_id=15')).rows[0].user_id, '456');
    await c.query('UPDATE gateway_contacts SET user_id=123 WHERE account_id=15');
    await c.query("INSERT INTO gateway_deliveries VALUES(50,15,'sent-1',2,'70000000000')");
    await c.query("INSERT INTO chatpush_messages VALUES(40,1,'123','max','outgoing',NULL,NULL,'synthetic','gateway',15,'sent-1')");
    const delivery = { salonId: 1, accountId: 15, peerId: '123', deliveryMessageId: 40 };
    assert.equal((await restore(delivery, deps)).messagesToRepair, 1);
    assert.equal((await c.query('SELECT phone FROM chatpush_messages WHERE id=40')).rows[0].phone, null);
    await c.query("INSERT INTO agent_dialogs VALUES(1,'123','operator',false,'{}')");
    await assert.rejects(restore({ ...delivery, apply: true }, deps), { code: 'dialog_requires_review' });
    await c.query('DELETE FROM agent_dialogs');
    await c.query("INSERT INTO agent_followups VALUES(1,1,'123','scheduled')");
    await assert.rejects(restore({ ...delivery, apply: true }, deps), { code: 'followup_requires_review' });
    await c.query('DELETE FROM agent_followups');
    await c.query("UPDATE gateway_deliveries SET provider_message_id='wrong'");
    await assert.rejects(restore({ ...delivery, apply: true }, deps), { code: 'confirmation_missing_or_ambiguous' });
    await c.query("UPDATE gateway_deliveries SET provider_message_id='sent-1'");
    await assert.rejects(restore({ ...delivery, accountId: 16, apply: true }, deps), { code: 'account_not_active' });
    assert.equal((await restore({ ...delivery, apply: true }, deps)).updated, 1);
    assert.equal((await restore({ ...delivery, apply: true }, deps)).updated, 0);
    assert.deepEqual((await c.query('SELECT phone,client_id FROM chatpush_messages WHERE id=40')).rows[0], { phone: '70000000000', client_id: 7 });
    assert.equal((await c.query('SELECT phone FROM chatpush_messages WHERE id=20')).rows[0].phone, null);
    // Gateway binding uses the same isolated connection and TEMP tables.
    const gatewayDbPath = require.resolve('../../gateway/db');
    require.cache[gatewayDbPath] = { id: gatewayDbPath, filename: gatewayDbPath, loaded: true, exports: {
      pool: deps.pool, db: { any: async (...args) => (await c.query(...args)).rows }
    } };
    const repo = require('../../gateway/lib/accounts-repo');
    assert.equal(await repo.confirmMaxContact(2, 15, '70000000000', '123'), false);
    assert.equal(await repo.confirmMaxContact(1, 15, '70000000001', '123'), false);
    assert.equal(await repo.confirmMaxContact(1, 15, '70000000000', '456'), false);
    assert.equal(await repo.confirmMaxContact(1, 15, '70000000000', '123'), true);
    assert.equal(await repo.confirmMaxContact(2, 16, '70000000000', '456'), true);
    assert.equal(await repo.phoneByUserId(15, '123'), '70000000000');
    assert.equal(await repo.phoneByUserId(16, '123'), null);
    await c.query("INSERT INTO gateway_contacts VALUES(15,'70000000001',123)");
    assert.equal(await repo.phoneByUserId(15, '123'), null);
    // Exercise adoption SQL: collisions in another tenant/channel/account stay put.
    require('../db').db.query = (...args) => c.query(...args);
    const { adoptPhoneForChat } = require('../services/chat-persist');
    await c.query("INSERT INTO chatpush_messages VALUES (41,1,'123','max','outgoing',NULL,NULL,'synthetic','gateway',15,'a'),(42,1,'123','tdlib','outgoing',NULL,NULL,'synthetic','gateway',15,'b'),(43,2,'123','max','outgoing',NULL,NULL,'synthetic','gateway',16,'c'),(44,1,'123','max','outgoing',NULL,NULL,'synthetic','gateway',17,'d'),(45,1,'123','max','outgoing',NULL,NULL,'synthetic','chatpush',0,'e')");
    const scope = { channel: 'max', provider: 'gateway', accountId: 15 };
    await c.query("INSERT INTO agent_dialogs VALUES(1,'123','operator',false,'{}')");
    assert.equal(await adoptPhoneForChat(1, '123', '70000000000', scope), 0);
    await c.query('DELETE FROM agent_dialogs');
    await c.query("INSERT INTO agent_followups VALUES(1,1,'123','scheduled')");
    assert.equal(await adoptPhoneForChat(1, '123', '70000000000', scope), 0);
    await c.query('DELETE FROM agent_followups');
    await c.query("UPDATE chatpush_messages SET phone='70000000002' WHERE id=44");
    assert.equal(await adoptPhoneForChat(1, '123', '70000000000', scope), 0);
    await c.query('UPDATE chatpush_messages SET phone=NULL WHERE id=44');
    assert.equal(await adoptPhoneForChat(1, '123', '70000000000', scope), 2);
    assert.equal(await adoptPhoneForChat(1, '123', '70000000000', scope), 0);
    assert.equal((await c.query('SELECT count(*)::int AS n FROM chatpush_messages WHERE id IN (42,43,44,45) AND phone IS NULL')).rows[0].n, 4);
    console.log(JSON.stringify({ passed: 30, scope: 'synthetic_temp_tables', productionWrites: 0 }));
  } finally { c.release(); await pool.end(); }
})().catch(() => { console.error('isolated_db_test_failed'); process.exitCode = 1; });
