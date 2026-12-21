'use strict';

const router = require('express').Router();
const { db } = require('../db');
const policy = require('../services/finance-access-policy');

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
  if (method === 'PATCH') return 'edit';
  if (method === 'POST') return 'manual';
  return 'view';
}
function restrictedRead(path) {
  return ['/operations','/operations/export.csv','/accounts','/references','/recipients','/filter-options','/cashboxes'].includes(path) ||
    /^\/operations\/\d+(?:\/sale)?$/.test(path) || /^\/cashboxes\/-?\d+\/activity$/.test(path) ||
    /^\/reports\/(?:options|drilldown(?:\/export\.xlsx)?|(?:documents|period|pnl|day|day-summary|day-visits)(?:\/export\.(?:csv|xlsx))?)$/.test(path) ||
    /^\/exchange\/(?:operations\/)?export\.xlsx$/.test(path);
}
function restrictedWrite(method, path, access, body) {
  if (method === 'PATCH' && /^\/operations\/\d+$/.test(path)) return true;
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
    const row = await db.oneOrNone('SELECT policy FROM finance_user_permissions WHERE salon_id=$1 AND user_id=$2', [req.user.salonId,req.user.userId]);
    const access = policy.resolveAccess(req.user,row?.policy ? [{...row.policy,userId:req.user.userId}] : []);
    const path = (req.path || req.url.split('?')[0]).toLowerCase().replace(/\/+$/, '');
    if (path === '/access' && req.method === 'GET') {
      return res.json({ granted: access.granted && access.actions.length > 0, actions: access.actions,
        restricted: policy.scoped(access), accountRestricted: access.accounts !== null,
        cashboxesWrite: !!row?.policy && policy.can(access,'accounts') });
    }
    if (!access.granted) return res.status(403).json({error:'Нет доступа'});
    if (!row?.policy) return next();
    const action = actionFor(req.method,path);
    const lookup = req.method === 'GET' && ['/accounts','/references','/recipients','/filter-options'].includes(path);
    const canLookup = lookup && ['view','manual','edit','transfer','accounts','reports'].some(a => policy.can(access,a));
    if ((!policy.can(access,action) && !canLookup) ||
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
    const rows = await db.any(`SELECT u.id,u.name,u.role,p.policy FROM users u LEFT JOIN finance_user_permissions p
      ON p.salon_id=u.salon_id AND p.user_id=u.id WHERE u.salon_id=$1 AND u.role=ANY($2::text[]) AND u.is_active ORDER BY u.name,u.id`,[req.user.salonId,policy.GRANTABLE_ROLES]);
    res.json({rows,actions:policy.ALL_ACTIONS});
  } catch {res.status(503).json({error:'Не удалось получить настройки доступа'});}
});
router.put('/permissions/:id', async(req,res) => {
  if(req.user.role!=='owner') return res.sendStatus(403);
  try {
    if (!/^\d{1,9}$/.test(req.params.id) || !Array.isArray(req.body?.actions)) return res.status(400).json({error:'Проверьте параметры доступа'});
    const {actions,accounts,historyDays}=policy.normalizePolicy(req.body);
    const saved=await db.oneOrNone(`INSERT INTO finance_user_permissions(salon_id,user_id,policy)
      SELECT salon_id,id,$3::jsonb FROM users WHERE salon_id=$1 AND id=$2 AND role=ANY($4::text[]) AND is_active
      ON CONFLICT(salon_id,user_id) DO UPDATE SET policy=EXCLUDED.policy RETURNING user_id`,
      [req.user.salonId,req.params.id,JSON.stringify({actions,accounts,historyDays}),policy.GRANTABLE_ROLES]);
    res.status(saved?200:404).json({saved:!!saved});
  } catch(e){res.status(e instanceof policy.PolicyError?400:503).json({error:'Не удалось сохранить права. Проверьте параметры.'});}
});
module.exports = {router,guard};
