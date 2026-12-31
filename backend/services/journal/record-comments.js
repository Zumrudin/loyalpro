'use strict';
const { db } = require('../../db');
const m = require('./model');

// A visit stores one string. Keep the boundaries and authors in the local
// overlay so that an append never transfers ownership of the previous text.
async function parts(salon, id, text) {
  if (!text) return [];
  const row = await db.oneOrNone(`SELECT id, user_id, overlay->'commentParts' AS parts,
      COALESCE(overlay->'patch'->>'comment',overlay->>'comment') AS body
    FROM journal_outbox WHERE salon_id=$1 AND overlay->>'localVisit'='true'
      AND status='queued' AND (yclients_record_id=$2 OR ($2<0 AND (id=-$2 OR create_outbox_id=-$2)))
      AND (overlay ? 'comment' OR overlay->'patch' ? 'comment')
    ORDER BY id DESC LIMIT 1`, [salon, id]);
  if (row?.body !== text) return [{ text }];
  if (!row.parts) return [{ text, user: row.user_id, key: String(row.id) }];
  let offset = 0;
  const items = row.parts.map(({ length, user, key }) => {
    const part = text.slice(offset, offset + length);
    offset += length + 1;
    return { text: part, user, key: key || String(row.id) };
  });
  return items.map(p => p.text).join('\n') === text ? items : [{ text }];
}

async function view(salon, record, user) {
  return (await parts(salon, record.id, record.comment)).map(p => ({
    text: p.text, ...(p.user && Number(p.user) === Number(user) ? { removeKey: p.key } : {}),
  }));
}

async function change(salon, id, previous, edit, rights) {
  const items = await parts(salon, id, previous);
  const user = Number(rights.commentUser);
  if (edit.removeComment || edit.comment === '') {
    const index = edit.removeComment ? items.findIndex(p => p.key === edit.removeComment) : items.length === 1 ? 0 : -1;
    if (!rights.deleteOwnRecordComment || !user || Number(items[index]?.user) !== user) m.fail('Можно удалять только свои комментарии.', 403);
    items.splice(index, 1);
  } else {
    if (!rights.addRecordComment || !user) m.fail('Нет права добавлять комментарии к записи.', 403);
    if (previous && !edit.appendComment) m.fail('Нельзя заменить сохранённый комментарий.', 403);
    items.push({ text: edit.appendComment || edit.comment, user });
  }
  const comment = items.map(p => p.text).join('\n');
  if (comment.length > 1000) m.fail('Комментарий слишком длинный.');
  return { comment, parts: items.map(({ text, user, key }) => ({ length: text.length, user, key })) };
}

module.exports = { change, view };
