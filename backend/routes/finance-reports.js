'use strict';

const router = require('express').Router();
const {
  auth
} = require('../middleware/auth');
const reports = require('../services/finance-reports');
router.use('/reports', auth, (req, res, next) => {
  if (['owner', 'admin'].includes(req.user.role) || req.financeAccess?.granted) return next();
  res.status(403).json({
    error: 'Нет доступа к финансовым отчётам.'
  });
});
router.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});
router.use('/reports', (req, res, next) => {
  const a = req.financeAccess;
  if (!a) return next();
  const p = require('../services/finance-access-policy');
  if (!p.can(a, 'reports') || (req.path || req.url).includes('export') && !p.can(a, 'export')) return res.status(403).json({
    error: 'Недостаточно прав для финансовых отчётов.'
  });
  next();
});
const wrap = fn => async (req, res) => {
  try {
    await fn(req, res);
  } catch (e) {
    res.status(e instanceof reports.ReportInputError ? e.status : 500).json({
      error: e instanceof reports.ReportInputError ? e.message : 'Не удалось загрузить финансовый отчёт.'
    });
  }
};
router.get('/reports/options', wrap(async (req, res) => {
  const {
    db
  } = require('../db');
  const [services, goods] = await Promise.all([db.any('SELECT id,title AS name FROM service_categories WHERE salon_id=$1 AND NOT archived ORDER BY title,id LIMIT 500', [req.user.salonId]), db.any('SELECT category_id AS id,MAX(category_title) AS name FROM yclients_goods_catalog WHERE salon_id=$1 AND category_id IS NOT NULL GROUP BY category_id ORDER BY name LIMIT 500', [req.user.salonId])]);
  res.json({
    services,
    goods
  });
}));
const documentColumns = [['date', 'Дата'], ['kind', 'Тип документа'], ['contents', 'Содержимое'], ['number', '№ документа'], ['recipient', 'Получатель / плательщик'], ['articleTitle', 'Статья'], ['account', 'Касса'], ['method', 'Способ'], ['status', 'Статус'], ['amount', 'Сумма'], ['author', 'Автор'], ['comment', 'Комментарий'], ['visitId', 'Визит']];
const reportColumns = [['month', 'Месяц'], ['articleTitle', 'Статья'], ['label', 'Группа'], ['count', 'Операций'], ['income', 'Приход'], ['expense', 'Расход'], ['net', 'Денежный результат']];
for (const type of ['documents', 'period', 'pnl', 'day', 'day-summary']) {
  const options = req => {
    const f = {
      ...reports.filters(req.query),
      access: req.financeAccess
    };
    if ((type === 'day' || type === 'day-summary') && !(req.path || req.url).includes('export') && f.from !== f.to) throw new reports.ReportInputError('Выберите один день.');
    if (type === 'pnl') f.group = f.group === 'day' ? 'month' : f.group;
    return f;
  };
  const data = (req, f, extra) => type === 'documents' ? reports.documents(req.user.salonId, f, extra) : type.startsWith('day') ? reports.day(req.user.salonId, f) : reports.period(req.user.salonId, f);
  router.get('/reports/' + type, wrap(async (req, res) => {
    const f = options(req);
    res.json(await data(req, f));
  }));
  router.get('/reports/' + type + '/export.xlsx', wrap(async (req, res) => {
    const f = options(req);
    const d = await data(req, f, {
      exportAll: true
    });
    if (d.total > reports.LIMIT) return res.status(422).json({
      error: 'Сократите период: максимум 20000 документов.'
    });
    res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.set('Content-Disposition', `attachment; filename="finance-${type}-${f.from}-${f.to}.xlsx"`);
    res.send(await reports.xlsx(d.rows, type === 'documents' ? documentColumns : reportColumns, d));
  }));
  router.get('/reports/' + type + '/export.csv', wrap(async (req, res) => {
    const f = options(req);
    const d = await data(req, f, {
      exportAll: true
    });
    if (d.total > reports.LIMIT) return res.status(422).json({
      error: 'Сократите период: максимум 20000 документов.'
    });
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="finance-${type}-${f.from}-${f.to}.csv"`);
    res.send(reports.csv(d.rows, type === 'documents' ? documentColumns : reportColumns));
  }));
}
const visitColumns = [['date', 'Дата'], ['visitAt', 'Время'], ['client', 'Клиент'], ['staff', 'Сотрудник'], ['contents', 'Услуги'], ['gross', 'Стоимость'], ['discount', 'Скидка'], ['payable', 'К оплате'], ['paid', 'Оплачено деньгами'], ['loyalty', 'Лояльность'], ['method', 'Способы оплаты']];
const visitData = async (req, exportAll = false) => {
  const f = {
    ...reports.filters(req.query),
    access: req.financeAccess
  };
  return require('../services/finance-report-visits').load(req.user.salonId, f, reports.where(req.user.salonId, f), {
    exportAll
  });
};
router.get('/reports/journal-details', wrap(async (req, res) => {
  const {date, summaryKey: key, limit, offset} = req.query;
  if (!date || !['bookedAmount','completedAmount','loyaltyAmount'].includes(key)) {
    throw new reports.ReportInputError('Укажите день и показатель журнала.');
  }
  const f = reports.filters({from: date, to: date, limit, offset});
  const cutoff = require('../services/finance-access-policy').historyCutoff(req.financeAccess);
  const denied = () => { throw new reports.ReportInputError('Нет доступа к детализации за этот день.', 403); };
  if (cutoff && date < cutoff || req.financeAccess?.accounts != null && key === 'loyaltyAmount') denied();
  const access = await require('../services/journal-access').getJournalAccess(req.user);
  if (!access?.showStats) denied();
  let scope;
  try {
    scope = await require('../services/journal/scope').resolve(req.user.salonId, access);
  } catch (e) {
    if (e.status === 403) denied();
    throw e;
  }
  if (!scope.date(date) || scope.ids && key === 'loyaltyAmount') denied();
  const summary = require('../services/journal/day-summary');
  res.json(await summary.load(req.user.salonId, date, scope.ids ? scope : null, {key, limit:f.limit, offset:f.offset}));
}));
router.get('/reports/day-visits', wrap(async (req, res) => res.json(await visitData(req))));
router.get('/reports/day-visits/export.xlsx', wrap(async (req, res) => {
  const d = await visitData(req, true);
  if (d.total > reports.LIMIT) return res.status(422).json({
    error: 'Сократите период: максимум 20000 записей.'
  });
  res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.set('Content-Disposition', `attachment; filename="finance-visits-${d.from}-${d.to}.xlsx"`);
  res.send(await reports.xlsx(d.rows, visitColumns, d));
}));
router.get('/reports/drilldown/export.xlsx', wrap(async (req, res) => {
  const f = {
    ...reports.filters(req.query),
    access: req.financeAccess
  };
  const data = await reports.documents(req.user.salonId, f, {
    confirmed: true,
    exportAll: true
  });
  if (data.total > reports.LIMIT) return res.status(422).json({
    error: 'Сократите период: максимум 20000 операций.'
  });
  res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.set('Content-Disposition', `attachment; filename="finance-detail-${f.from}-${f.to}.xlsx"`);
  res.send(await reports.xlsx(data.rows, documentColumns, data));
}));
router.get('/reports/drilldown', wrap(async (req, res) => {
  res.json(await reports.documents(req.user.salonId, {
    ...reports.filters(req.query),
    access: req.financeAccess
  }, {
    confirmed: true
  }));
}));
module.exports = router;
