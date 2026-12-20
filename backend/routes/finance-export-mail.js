'use strict';
const router = require('express').Router();
const { db } = require('../db');
const { exportMessage, deliver } = require('../services/finance-export-mail');
router.post('/exchange/files/:id/email', async (req, res) => {
  const origin = process.env.FINANCE_EXPORT_PUBLIC_URL;
  if (!origin || process.env.FINANCE_EXPORT_SENDMAIL !== '1')
    return res.status(503).json({ error: 'Почтовая доставка выгрузок не настроена.' });
  const id = req.params.id;
  if (!/^[1-9]\d{0,14}$/.test(id)) return res.status(400).json({ error: 'Некорректный файл.' });
  const args = [req.user.salonId, req.user.userId, id];
  try {
    const file = await db.oneOrNone(
      `SELECT u.email,f.email_state FROM finance_exchange_files f
      JOIN users u ON u.salon_id=f.salon_id AND u.id=f.user_id AND u.is_active
      WHERE f.salon_id=$1 AND f.user_id=$2 AND f.id=$3 AND f.direction='export' AND f.content IS NOT NULL AND f.deleted_at IS NULL`,
      args,
    );
    if (!file) return res.status(404).json({ error: 'Файл не найден.' });
    const message = exportMessage(file.email, origin, id);
    const claimed = await db.oneOrNone(
      `UPDATE finance_exchange_files SET email_state='submitting'
      WHERE salon_id=$1 AND user_id=$2 AND id=$3 AND email_state IS NULL AND deleted_at IS NULL RETURNING id`,
      args,
    );
    if (!claimed)
      return res
        .status(file.email_state === 'submitted' ? 200 : 409)
        .json({ status: file.email_state || 'submitting' });
    try {
      await deliver(message);
    } catch (e) {
      if (e.code === 'ENOENT')
        await db.query(
          'UPDATE finance_exchange_files SET email_state=NULL WHERE salon_id=$1 AND user_id=$2 AND id=$3',
          args,
        );
      return res
        .status(503)
        .json({ error: 'Почтовый сервер не подтвердил приём письма. Файл доступен в истории.' });
    }
    await db.query(
      "UPDATE finance_exchange_files SET email_state='submitted' WHERE salon_id=$1 AND user_id=$2 AND id=$3",
      args,
    );
    res.json({ status: 'submitted' });
  } catch {
    res.status(503).json({ error: 'Не удалось отправить ссылку.' });
  }
});
module.exports = router;
