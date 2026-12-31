'use strict';

const { Pool } = require('pg');
const { randomUUID } = require('node:crypto');
const http = require('node:http');
const socket = process.env.FINANCE_TEST_SOCKET;
if (socket && !/^\/tmp\/loyalpro-finance-pg\.[A-Za-z0-9]+$/.test(socket))
  throw Error('Disposable socket required');
const schema = 'finance_kkm_' + process.pid;
const mockPool = socket
  ? new Pool({
      host: socket,
      port: 55437,
      user: 'postgres',
      database: 'postgres',
      options: '-c search_path=' + schema,
    })
  : null;
jest.mock('./db', () => ({
  db: {
    oneOrNone: async (s, p) => (await mockPool.query(s, p)).rows[0],
    query: (s, p) => mockPool.query(s, p),
  },
}));
const svc = require('./services/finance-fiscal');
const { FINANCE_SETTINGS_DDL } = require('./migrations');
(socket ? describe : describe.skip)(
  'KKM command journal against disposable PostgreSQL and a simulated device',
  () => {
    let server;
    let sent = [];
    let uncertain = false;
    beforeAll(async () => {
      await mockPool.query('CREATE SCHEMA ' + schema);
      await mockPool.query(
        "CREATE TABLE salons(id INTEGER PRIMARY KEY); CREATE TABLE users(salon_id INTEGER,id INTEGER,name TEXT,is_active BOOLEAN,UNIQUE(salon_id,id)); INSERT INTO salons VALUES(1); INSERT INTO users VALUES(1,2,'Synthetic',TRUE)",
      );
      await mockPool.query(FINANCE_SETTINGS_DDL);
      await mockPool.query("CREATE TABLE stock_documents(salon_id int,id bigint,status text,updated_at timestamptz)");
      server = http.createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const cmd = JSON.parse(Buffer.concat(chunks).toString());
        sent.push(cmd);
        const response = { IdCommand: cmd.IdCommand, Status: 0 };
        if (uncertain && cmd.Command !== 'GetRezult') res.writeHead(502).end();
        else
          res.end(
            JSON.stringify(
              cmd.Command === 'GetRezult' ? { Command: 'GetRezult', Status: 0, Rezult: response } : response,
            ),
          );
      });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      process.env.FINANCE_KKM_DEVICES = JSON.stringify({
        1: { number: 4, url: 'http://127.0.0.1:' + server.address().port },
      });
    });
    afterAll(async () => {
      delete process.env.FINANCE_KKM_DEVICES;
      if (server) await new Promise((r) => server.close(r));
      await mockPool.query('DROP SCHEMA ' + schema + ' CASCADE');
      await mockPool.end();
    });
    test('uncertain collection blocks further submissions and reconciliation uses the same provider ID', async () => {
      uncertain = true;
      const user = { salonId: 1, userId: 2 },
        key = randomUUID();
      await expect(svc.submit(user, { action: 'collection', amount: '7.50', key })).resolves.toMatchObject({
        state: 'unknown',
      });
      await expect(svc.submit(user, { action: 'collection', amount: '7.50', key })).resolves.toMatchObject({
        state: 'unknown',
      });
      await expect(svc.submit(user, { action: 'open', key: randomUUID() })).rejects.toMatchObject({
        status: 409,
      });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ Command: 'PaymentCash', Amount: 7.5, NumDevice: 4 });
      await expect(svc.reconcile(2, key)).rejects.toMatchObject({ status: 404 });
      await expect(svc.reconcile(1, key)).resolves.toMatchObject({ state: 'completed' });
      expect(sent[1]).toMatchObject({ Command: 'GetRezult', IdCommand: sent[0].IdCommand });
      uncertain = false;
      await expect(svc.submit(user, { action: 'open', key: randomUUID() })).resolves.toMatchObject({
        state: 'completed',
      });
    });
    test('a sale edited after receipt preparation cannot reach the device', async () => {
      await mockPool.query("INSERT INTO stock_documents VALUES(1,5,'posted','2026-12-30T09:00:00Z')");
      const receipt = jest.spyOn(require('./services/finance-fiscal-receipt'),'fiscalReceipt');
      const before = sent.length;
      try {
        receipt.mockResolvedValue({documentId:5,updatedAt:new Date('2026-12-30T08:00:00Z'),payload:{}});
        await expect(svc.submit({salonId:1,userId:2},{action:'sale',key:randomUUID()})).rejects.toMatchObject({status:409});
        expect(sent).toHaveLength(before);
        receipt.mockResolvedValue({documentId:5,updatedAt:new Date('2026-12-30T09:00:00Z'),payload:{}});
        await expect(svc.submit({salonId:1,userId:2},{action:'sale',key:randomUUID()})).resolves.toMatchObject({state:'completed'});
        expect(sent).toHaveLength(before+1);
      } finally { receipt.mockRestore(); }
    });
  },
);
