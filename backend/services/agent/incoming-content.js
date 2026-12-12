'use strict';

// Explicit types shared by webhook admission and transcript selection.
// Service events, stickers and contacts must not start a patient turn.
const ATTACHMENT_TYPES = Object.freeze(['image', 'document', 'video', 'audio', 'voice']);
const TEXT_TYPES = new Set(['text', 'formattedText']);
const labels = { image: 'изображение', document: 'документ', video: 'видео', audio: 'аудио', voice: 'голосовое сообщение' };

function shouldHandle(msg) {
  return !!msg && (ATTACHMENT_TYPES.includes(msg.type)
    || (TEXT_TYPES.has(msg.type) && typeof msg.text === 'string' && !!msg.text.trim()));
}

function transcriptText(type, text) {
  if (!ATTACHMENT_TYPES.includes(type)) return text;
  const caption = typeof text === 'string' ? text.trim() : '';
  return `[Вложение: ${labels[type]}; содержимое недоступно]`
    + (caption ? `\nПодпись клиента: ${caption}` : '\n[Без текстовой подписи]');
}

const PROMPT = '\n\nВХОДЯЩИЕ ВЛОЖЕНИЯ\n'
  + 'Пометка «Вложение» сообщает только тип файла. Содержимое файлов не передано тебе: '
  + 'ты не видишь изображения и документы, не слушаешь аудио и не смотришь видео. '
  + 'Отвечай по подписи клиента и доступному тексту переписки. Если вопрос зависит от содержимого '
  + 'файла или текста недостаточно, кратко попроси описать вопрос словами либо прислать нужный текст. '
  + 'Не утверждай, что просмотрела или распознала файл, и не выдумывай его содержимое. '
  + 'Само вложение без текста не является согласием на запись или изменение записи. '
  + 'Не делай медицинских выводов по вложению; клинический вопрос передавай человеку.\n';

module.exports = { ATTACHMENT_TYPES, shouldHandle, transcriptText, PROMPT };
