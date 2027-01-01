'use strict';
// The archive is a historical projection only. Never feed these rows into accounting.
const list = value => Array.isArray(value) ? value : [];
const num = v => v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v);
const text = v => typeof v === 'string' ? v : '';
function instant(v) {
  if (!v) return null;
  let s = v instanceof Date ? v.toISOString() : String(v).replace(' ', 'T');
  if (/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?$/.test(s)) s += '+03:00';
  return Number.isFinite(Date.parse(s)) ? new Date(s).toISOString() : null;
}
function line(item) {
  return { title: text(item.title || item.name), quantity: num(item.amount ?? item.quantity) ?? 1,
    cost: num(item.cost ?? item.cost_to_pay), discount: num(item.discount) };
}
const loyalty = {
  1:'Скидка по акции', 2:'Начисление по программе лояльности', 3:'Списание бонусов',
  8:'Списание с сертификата', 9:'Использование абонемента', 10:'Перерасчёт стоимости по абонементу', 11:'Списание с личного счёта',
};
function buildEntry(r, sales = [], partial = false) {
  const services = list(r.services).map(line), goods = list(r.goods_transactions).map(line);
  const lines = [...services, ...goods];
  const payments = [];
  for (const {id, state} of sales) {
    for (const [kind, txs] of [['cash',state.payment_transactions],['loyalty',state.loyalty_transactions]]) {
      for (const tx of txs) {
        const item = state.items.find(i => Number(i.id) === Number(tx.sale_item_id));
        const type = kind === 'loyalty' ? Number(tx.type_id) : 0;
        if (!Number.isSafeInteger(+tx.id) || +tx.id <= 0 || num(tx.amount) === null ||
            (kind === 'loyalty' && (!loyalty[type] || +tx.status_id !== 1))) throw Error('unverified_operation');
        const title = type ? loyalty[type] : text(tx.account?.title) || 'Оплата';
        const instrument = tx.loyalty_abonement?.type || tx.loyalty_certificate?.type;
        payments.push({ id: kind + '-' + tx.id, title: [title, text(instrument?.title), text(item?.title)].filter(Boolean).join(' · '),
          amount: Number(tx.amount), unit: [2,3].includes(type) ? 'балл.' : '₽', at: instant(tx.created_at),
          _rank: (Number(item?.record_id) === Number(r.id) ? 4 : 0) + (Number(tx.attendance_document_id) === Number(id) ? 2 : 0)
            + (item?.type === 'good' && list(r.goods_transactions).some(g => +g.id === +item.item_id) ? 1 : 0),
          _type:type, _account:num(tx.account_id) });
      }
    }
  }
  const fields = [];
  for (const [key,field] of Object.entries(r.custom_fields || {})) {
    const value = field?.value ?? field;
    if (['string','number','boolean'].includes(typeof value)) fields.push({title:text(field?.title) || key,value:String(value)});
  }
  const status = ({'-1':'Не пришёл',0:'Ожидание',1:'Пришёл',2:'Подтверждена'})[r.attendance ?? r.visit_attendance];
  return {recordId:Number(r.id),visitId:num(r.visit_id),staffId:num(r.staff_id ?? r.staff?.id),
    at:instant(r.datetime || r.date),duration:Math.round((num(r.seance_length ?? r.length) || 0)/60),
    staff:text(r.staff?.name),status: r.deleted === true || Number(r.deleted) === 1 ? 'Удалена' : status || 'Статус не указан',
    comment:text(r.comment),labels:list(r.record_labels).map(l => text(l.title)).filter(Boolean),fields,
    services,goods,consumables:list(r.consumables).filter(c=>!Number(c.deleted)).map(line),
    total:lines.length && lines.every(l=>l.cost!==null) ? lines.reduce((s,l)=>s+Math.round(l.cost*100),0)/100 : null,
    paidFull:r.paid_full == null ? null : Number(r.paid_full) === 1,payments,partial,source:'YCLIENTS'};
}

// A multi-record visit returns the same operations on several sale documents.
// Prefer the owning item, then the attendance document. Never match by amount.
function allocate(entries, finance = new Map()) {
  const chosen = new Map();
  for (const e of entries) for (const p of e.payments) {
    const other = chosen.get(p.id);
    if (other && (other.e.visitId !== e.visitId || other.p.amount !== p.amount || other.p._type !== p._type ||
        other.p._account !== p._account)) throw Error('inconsistent_operation');
    if (Number(finance.get(p.id)?.record) === e.recordId) p._rank += 8;
    if (!other || p._rank > other.p._rank || (p._rank === other.p._rank && e.recordId < other.e.recordId))
      chosen.set(p.id,{p,e});
  }
  for (const e of entries) {
    e.payments = e.payments.filter(p=>chosen.get(p.id).p===p).map(({_rank,_account,_type,...p})=>p);
  }
  return chosen;
}
module.exports = {buildEntry,allocate};
