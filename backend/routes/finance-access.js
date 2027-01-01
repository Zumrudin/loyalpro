'use strict';

const router = require('express').Router();
const { db } = require('../db');
const policy = require('../services/finance-access-policy');
const { getAbonementAccess } = require('../services/abonement-access');

function actionFor(method, path) {
  if (/^\/kkm(\/|$)/.test(path)) return 'kkm';
  if (path === '/branch-opening' || /^\/cashboxes\/[^/]+\/opening$/.test(path)) return 'branch-opening';
  if (/^\/reports\//.test(path)) return 'reports';
  if (/^\/exchange\/import/.test(path)) return 'import';
  if (/\/export\.|^\/exchange/.test(path)) return 'export';
  if (/^\/receipts/.test(path)) return 'receipts';
  if (/^\/refunds/.test(path)) return 'refund';
  if (/^\/cashboxes|^\/payment-defaults/.test(path)) return 'accounts';
  if (/^\/transfers/.test(path)) return 'transfer';
  if (/^\/(articles|counterparties)(\/|$)/.test(path)) return 'directory';
  if (method === 'POST' && path.endsWith('/cancel')) return 'cancel';
  if (method === 'PATCH' && path.endsWith('/sale')) return 'edit-sale';
  if (method === 'PATCH') return 'edit';
  if (method === 'POST') return 'manual';
  return 'view';
}
function restrictedRead(path) {
  return ['/reports/journal-details','/operations','/operations/export.csv','/accounts','/references','/recipients','/filter-options','/cashboxes'].includes(path) ||
    /^\/operations\/\d+$/.test(path) || /^\/cashboxes\/-?\d+\/activity$/.test(path) ||
    /^\/reports\/(?:options|drilldown(?:\/export\.xlsx)?|(?:documents|period|pnl|day|day-summary|day-visits)(?:\/export\.(?:csv|xlsx))?)$/.test(path) ||
    /^\/exchange\/(?:operations\/)?export\.xlsx$/.test(path);
}
function restrictedWrite(method, path, access, body) {
  if (method === 'PATCH' && /^\/operations\/\d+(?:\/sale)?$/.test(path)) return true;
  if (method === 'POST' && /^\/operations\/\d+\/cancel$/.test(path)) return true;
  const cashboxEdit = /^\/cashboxes\/(-?\d+)(?:\/status)?$/.exec(path);
  if (cashboxEdit && ['PATCH','DELETE'].includes(method)) return policy.canAccessAccount(access,cashboxEdit[1]);
  if (method !== 'POST') return false;
  if (path === '/cashboxes') return access.accounts === null;
  const time = new Date(body?.occurredAt);
  if (!Number.isFinite(time.getTime())) return false;
  const date = new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Moscow'}).format(time);
  if (path === '/operations') return policy.allowsOperation(access,body?.accountId,date);
  return path === '/transfers' && [body?.from,body?.to].every(id => policy.allowsOperation(access,id,date));
}
async function guard(req, res, next) {
  if (req.user.role === 'owner') return next();
  if (!policy.GRANTABLE_ROLES.includes(req.user.role)) return res.status(403).json({error:'Нет доступа'});
  try {
    const path = (req.path || req.url.split('?')[0]).toLowerCase().replace(/\/+$/, '');
    const passRefund = ['GET','HEAD','POST'].includes(req.method) && /^\/refunds\/abonements\/[^/]+$/.test(path);
    if (passRefund && !['admin','admin_cashier'].includes(req.user.role))
      return res.status(403).json({error:'Нет доступа'});
    const row = await db.oneOrNone('SELECT policy FROM finance_user_permissions WHERE salon_id=$1 AND user_id=$2', [req.user.salonId,req.user.userId]);
    if (passRefund) {
      const rights = await getAbonementAccess(req.user);
      if (!rights.viewAbonements || !rights.refundAbonement)
        return res.status(403).json({error:'Недостаточно прав для возврата абонемента'});
      if (row?.policy) req.financeAccess = policy.normalizePolicy(row.policy);
      return next();
    }
    const access = policy.resolveAccess(req.user,row?.policy ? [{...row.policy,userId:req.user.userId}] : []);
    if (path === '/access' && req.method === 'GET') {
      const actions = access.cashboxView && !access.actions.includes('accounts')
        ? [...access.actions, 'accounts']
        : access.actions.filter(action => action !== 'accounts' || access.cashboxView);
      return res.json({ granted: access.granted && (access.actions.length > 0 || access.cashboxView === true), actions,
        restricted: policy.scoped(access), accountRestricted: access.accounts !== null,
        cashboxesWrite: !!row?.policy && policy.can(access,'accounts') });
    }
    if (!access.granted) return res.status(403).json({error:'Нет доступа'});
    if (!row?.policy) return next();
    const action = actionFor(req.method,path);
    const lookup = req.method === 'GET' && ['/accounts','/references','/recipients','/filter-options'].includes(path);
    const canLookup = lookup && (['view','manual','edit','transfer','accounts','reports'].some(a => policy.can(access,a)) ||
        (path === '/accounts' && access.cashboxView));
    const cashboxRead = ['GET','HEAD'].includes(req.method) && /^\/cashboxes(?:\/|$)/.test(path);
    const allowed = cashboxRead ? access.cashboxView : policy.can(access,action);
    if ((!allowed && !canLookup) ||
        (/export\.(xlsx|csv)$/.test(path) && !policy.can(access,'export')) ||
        (policy.scoped(access) && !(req.method === 'GET' ? restrictedRead(path) : restrictedWrite(req.method,path,access,req.body)))) {
      return res.status(403).json({error:'Недостаточно прав для этого раздела'});
    }
    req.financeAccess = access;
    next();
  } catch { res.status(503).json({error:'Не удалось проверить финансовые права'}); }
}

router.get('/access', (req,res) => res.json({ granted:true,actions:policy.ALL_ACTIONS,restricted:false,cashboxesWrite:true }));
router.get('/permissions', async (req,res) => {
  if (req.user.role !== 'owner') return res.sendStatus(403);
  try {
    const rows = await db.any(`SELECT u.id,u.name,u.role,p.policy,COALESCE(a.version,0) AS version
      FROM users u LEFT JOIN finance_user_permissions p ON p.salon_id=u.salon_id AND p.user_id=u.id
      LEFT JOIN staff_permission_assignments a ON a.salon_id=u.salon_id AND a.user_id=u.id
      WHERE u.salon_id=$1 AND u.role=ANY($2::text[]) AND u.is_active ORDER BY u.name,u.id`,[req.user.salonId,policy.GRANTABLE_ROLES]);
    res.json({rows,actions:policy.ALL_ACTIONS});
  } catch {res.status(503).json({error:'Не удалось получить настройки доступа'});}
});
router.put('/permissions/:id', async(req,res) => {
  if(req.user.role!=='owner') return res.sendStatus(403);
  try {
    if (!/^\d{1,9}$/.test(req.params.id) || !Array.isArray(req.body?.actions)) return res.status(400).json({error:'Проверьте параметры доступа'});
    const { actions, accounts, historyDays, cashboxView } = policy.normalizePolicy(req.body);
    const version = await require('../services/staff-permissions').saveLegacyFinance({
      salonId: req.user.salonId, actorId: req.user.userId, userId: Number(req.params.id),
      policy: { actions, accounts, historyDays, ...(cashboxView === undefined ? {} : { cashboxView }) },
      expectedVersion: req.body.version,
    });
    res.json({ saved: true, version });
  } catch (error) {
    const status = error instanceof policy.PolicyError ? 400 : error.status;
    if (status === 404) return res.status(404).json({ saved: false });
    if (status === 409) return res.status(409).json({ error: 'Права уже изменены. Загрузите актуальные настройки.' });
    if (status === 400 || status === 422) return res.status(status).json({ error: 'Проверьте параметры доступа и доступность касс.' });
    res.status(503).json({ error: 'Не удалось сохранить финансовые права.' });
  }
});
module.exports = {router,guard};
