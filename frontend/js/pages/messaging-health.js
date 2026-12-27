'use strict';

const MSG_HEALTH_URL = '/api/messaging/health';
const MSG_HEALTH_CHANNELS = new Map([
  ['tdlib', 'Telegram'], ['whatsapp', 'WhatsApp'], ['max', 'MAX'], ['gateway', 'Общий шлюз'],
]);
const MSG_HEALTH_REASONS = new Map([
  ['runtime_missing', 'Живая сессия не найдена'],
  ['auth_required', 'Требуется повторное подключение'],
  ['no_account', 'Нет активного аккаунта'],
  ['provider_unsupported', 'Провайдер не поддерживает проверку связи'],
  ['gateway_unreachable', 'Шлюз не отвечает'],
  ['gateway_diagnostics_unavailable', 'Диагностика шлюза недоступна'],
  ['transport_stale', 'Давно нет сигнала от соединения'],
  ['connection_disconnected', 'Соединение разорвано'],
  ['connection_connecting', 'Идёт переподключение'],
  ['diagnostics_unknown', 'Не удалось определить состояние'],
  ['gateway_blocked', 'Проверка недоступна из-за сбоя шлюза'],
  ['sender_unavailable', 'Telegram Милы недоступен'],
  ['backup_unavailable', 'Резервный бот временно недоступен'],
  ['group_forbidden', 'У отправителя нет доступа к группе или теме'],
  ['delivery_rejected', 'Telegram отклонил отправку'],
  ['primary_rejected', 'Telegram Милы отклонил отправку'],
  ['paused', 'Уведомления на паузе'],
]);
const MSG_HEALTH_AUTH = new Map([
  ['ready', 'Сессия авторизована'], ['starting', 'Сессия запускается'],
  ['wait_phone', 'Ожидается номер'], ['wait_code', 'Ожидается код'],
  ['wait_password', 'Ожидается пароль'], ['wait_qr', 'Ожидается QR'],
  ['logged_out', 'Сессия завершена'], ['error', 'Ошибка сессии'],
]);
const MSG_HEALTH_DELIVERY = new Map([
  ['pending', 'В очереди'], ['sending', 'Отправляется'], ['accepted', 'Ожидает подтверждения Telegram'],
  ['confirmed', 'Отправка подтверждена Telegram'], ['unknown', 'Результат неизвестен'],
  ['failed', 'Отправка не удалась'], ['cancelled', 'Отменено'],
]);
const MSG_HEALTH_EVENT = new Map([
  ['alert', 'Тревога'], ['reminder', 'Напоминание'], ['recovery', 'Восстановление'],
  ['summary', 'Итог инцидента'], ['test', 'Тестовое уведомление'],
]);
const MSG_HEALTH_ERRORS = new Map([
  ['invalid_input', 'Проверьте параметры контроля связи.'],
  ['settings_changed', 'Настройки изменились. Обновите состояние.'],
  ['group_unverified', 'Не подтверждён доступ аккаунта Милы к группе или теме.'],
  ['backup_unverified', 'Не подтверждён доступ резервного бота к группе или теме.'],
  ['test_required', 'Сначала сохраните назначение и дождитесь подтверждения отправки теста от Telegram.'],
  ['check_in_progress', 'Проверка уже выполняется. Обновите состояние через несколько секунд.'],
  ['check_rate_limited', 'Проверку можно повторить через 30 секунд.'],
  ['test_rate_limited', 'Повторная отправка теста доступна через минуту.'],
  ['test_in_progress', 'Предыдущая тестовая отправка ещё выполняется.'],
  ['delivery_disabled', 'Служебная отправка выключена на сервере.'],
]);
const MSG_HEALTH_TIME = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Europe/Moscow', dateStyle: 'short', timeStyle: 'short',
});

let msgHealthSnapshot = null;
let msgHealthSession = null;
let msgHealthBusy = false;
let msgHealthRefreshTimer = null;

function msgHealthEl(id) { return document.getElementById('msg-health' + (id ? '-' + id : '')); }
function msgHealthTime(value) {
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? `${MSG_HEALTH_TIME.format(timestamp)} МСК` : '';
}

function msgHealthStateLabel(state, monitored, now = Date.now()) {
  if (state.provider === 'chatpush' || state.reasonCode === 'provider_unsupported') return 'Проверка через Chatpush недоступна';
  if (!monitored) return 'Канал не выбран для проверки';
  if (!state.checkedAt) return 'Ожидается первая проверка';
  const age = now - Date.parse(state.checkedAt);
  if (state.reasonCode === 'stale_check' || !Number.isFinite(age) || age > 150_000 || age < -60_000) return 'Состояние неизвестно · проверка устарела';
  if (state.status === 'healthy' && state.channel === 'gateway') return 'Шлюз отвечает';
  if (state.status === 'healthy' && state.source === 'runtime') return 'Связь установлена';
  if (state.status === 'unavailable') return 'Связь недоступна';
  return 'Состояние неизвестно';
}

function msgHealthMake(tag, label, className) {
  const element = document.createElement(tag);
  element.textContent = label;
  if (className) element.className = className;
  return element;
}

function msgHealthId(value) {
  return /^[1-9]\d{0,18}$/.test(String(value)) ? String(value) : '';
}

function msgHealthGroup(value) {
  return /^-[1-9]\d{0,15}$/.test(String(value)) && Number.isSafeInteger(Number(value)) ? String(value) : '';
}

function msgHealthTopic(value) {
  return /^[1-9]\d{0,9}$/.test(String(value)) && Number(value) <= 2147483647 ? Number(value) : null;
}

function msgHealthDraft() {
  const { settings, system } = msgHealthSnapshot;
  return {
    enabled: msgHealthEl('enabled').checked,
    channels: Array.from(msgHealthEl('settings').querySelectorAll('input[name="channel"]:checked'), input => input.value),
    senderAccountId: msgHealthEl('sender').value || null,
    groupId: msgHealthEl('group').value.trim() || null,
    topicId: system.topicSupported ? msgHealthTopic(msgHealthEl('topic').value.trim()) : settings.topicId ?? null,
    backupEnabled: msgHealthEl('backup').checked,
  };
}

function msgHealthSameBinding(draft, settings) {
  return draft.senderAccountId === (msgHealthId(settings.senderAccountId) || null) &&
    draft.groupId === (msgHealthGroup(settings.groupId) || null) && draft.topicId === (settings.topicId ?? null);
}

function msgHealthUpdateActions() {
  const snapshot = msgHealthSnapshot;
  const form = msgHealthEl('settings');
  msgHealthEl('refresh').disabled = msgHealthBusy;
  msgHealthEl('check').disabled = msgHealthBusy || !snapshot;
  msgHealthEl('config').disabled = msgHealthBusy;
  msgHealthEl('pause-minutes').disabled = msgHealthBusy;
  msgHealthEl('states').querySelectorAll('button').forEach(button => { button.disabled = msgHealthBusy; });
  if (!snapshot || form.hidden) {
    for (const id of ['save', 'test', 'test-backup']) msgHealthEl(id).disabled = true;
    return;
  }

  const { settings, system } = snapshot;
  const draft = msgHealthDraft();
  const validTopic = !system.topicSupported || !msgHealthEl('topic').value.trim() || !!draft.topicId;
  const invalidGroup = !!draft.groupId && !msgHealthGroup(draft.groupId);
  const groupInput = msgHealthEl('group');
  groupInput.setAttribute('aria-invalid', String(invalidGroup));
  groupInput.setAttribute('aria-describedby', 'msg-health-binding');
  groupInput.placeholder = '-1001234567890';
  const destinationHint = invalidGroup
    ? 'ID группы Telegram должен начинаться с минуса и содержать только цифры после него, например -1001234567890. Введите полный ID группы, затем сохраните настройки.'
    : !validTopic ? 'ID темы должен быть целым положительным числом. Если темы не используются, оставьте поле пустым.'
    : 'Укажите аккаунт и полный ID служебной группы (с минусом), затем сохраните настройки для проверки доступа.';
  const savedBinding = validTopic && msgHealthSameBinding(draft, settings);
  const verified = savedBinding && !!settings.verifiedAt && snapshot.senders.some(account => msgHealthId(account.id) === draft.senderAccountId);
  const testDelivered = verified && !!settings.testDeliveredAt && (!draft.backupEnabled || !!settings.backupTestDeliveredAt);
  const canSaveEnabled = settings.enabled || !system.deliveryEnabled || testDelivered;
  const validDestination = validTopic && ((!draft.senderAccountId && !draft.groupId && !draft.topicId && !draft.backupEnabled) ||
    (draft.senderAccountId && msgHealthGroup(draft.groupId)));
  const hasPendingTest = route => snapshot.deliveries.some(delivery =>
    delivery.kind === 'test' && delivery.route === route && delivery.currentDestination && ['pending', 'sending', 'accepted'].includes(delivery.status));
  const backupOptions = system.backupAvailable || settings.backupEnabled;
  msgHealthEl('backup-options').hidden = !backupOptions;
  msgHealthEl('backup').disabled = !system.backupAvailable && !draft.backupEnabled;
  msgHealthEl('enabled').disabled = !canSaveEnabled && !draft.enabled;
  msgHealthEl('enable-hint').textContent = !system.deliveryEnabled || testDelivered ? '' : settings.enabled && !savedBinding
    ? 'После сохранения нового назначения уведомления будут ждать подтверждения теста от Telegram.'
    : settings.enabled ? '' : !verified ? 'Сначала сохраните корректные настройки группы, затем отправьте тест.'
      : 'Для включения дождитесь, пока Telegram подтвердит отправку теста в выбранную группу.';
  const testDisabled = msgHealthBusy || !verified || !msgHealthId(settings.destinationVersion) || !system.enabled || !system.deliveryEnabled;
  msgHealthEl('test').disabled = testDisabled || hasPendingTest('mila');
  msgHealthEl('test-backup').hidden = !backupOptions;
  msgHealthEl('test-backup').disabled = testDisabled || !system.backupAvailable || hasPendingTest('backup');
  msgHealthEl('save').disabled = msgHealthBusy || !validDestination || (draft.enabled && (!canSaveEnabled || !draft.channels.length));
  const milaTest = msgHealthTime(settings.testDeliveredAt);
  const backupTest = msgHealthTime(settings.backupTestDeliveredAt);
  msgHealthEl('binding').textContent = verified ? [
    `Доступ к группе проверен ${msgHealthTime(settings.verifiedAt)}.`,
    milaTest ? `Отправка теста от Милы подтверждена ${milaTest}.` : 'Отправка теста от Милы ещё не подтверждена.',
    backupOptions && (backupTest ? `Отправка теста резервного бота подтверждена ${backupTest}.` : 'Отправка теста резервного бота ещё не подтверждена.'),
  ].filter(Boolean).join(' ') : destinationHint;
}

function msgHealthFillSenders(senders, selected) {
  const sender = msgHealthEl('sender');
  const placeholder = msgHealthMake('option', 'Выберите аккаунт');
  placeholder.value = '';
  sender.replaceChildren(placeholder);
  for (const account of senders) {
    const id = msgHealthId(account.id);
    if (!id) continue;
    const option = msgHealthMake('option', `Telegram · свой шлюз · аккаунт №${id}`);
    option.value = id;
    sender.append(option);
  }
  if (selected && ![...sender.options].some(option => option.value === selected)) {
    const missing = msgHealthMake('option', `Аккаунт №${selected} недоступен`);
    missing.value = selected;
    missing.disabled = true;
    sender.append(missing);
  }
  sender.value = selected;
}

function msgHealthFillSettings({ settings, senders }) {
  msgHealthFillSenders(senders, msgHealthId(settings.senderAccountId));
  msgHealthEl('group').value = msgHealthGroup(settings.groupId);
  msgHealthEl('topic').value = msgHealthTopic(settings.topicId) ?? '';
  msgHealthEl('backup').checked = !!settings.backupEnabled;
  msgHealthEl('enabled').checked = !!settings.enabled;
  msgHealthEl('settings').querySelectorAll('input[name="channel"]').forEach(input => {
    input.checked = settings.channels.includes(input.value);
  });
}

function msgHealthRender(snapshot, resetForm) {
  const { settings, system, states, incidents, deliveries } = snapshot;
  const pausedControls = settings.channels.length > 0;
  const now = Date.now();
  msgHealthEl('content').hidden = false;
  msgHealthEl('settings').hidden = msgHealthSession.role !== 'owner';
  msgHealthEl('topic-field').hidden = !system.topicSupported;
  msgHealthEl('pause').hidden = !pausedControls;
  msgHealthEl('mode').textContent = !settings.enabled ? 'Мониторинг выключен'
    : system.enabled ? 'Мониторинг включён' : 'Мониторинг выключен на сервере';
  const heartbeat = msgHealthTime(system.heartbeatAt);
  msgHealthEl('cycle').textContent = heartbeat
    ? `Последний завершённый цикл ${heartbeat}${settings.enabled && Date.parse(system.heartbeatAt) < now - 5 * 60_000 ? ' · данные устарели' : ''}`
    : 'Циклы мониторинга ещё не завершались';
  let deliveryMode = 'Если Telegram Милы или общий шлюз недоступен, уведомления ожидают восстановления связи.';
  if (!system.enabled || !system.deliveryEnabled) deliveryMode = 'Служебные отправки выключены на сервере.';
  else if (settings.enabled && !settings.testDeliveredAt) deliveryMode = 'Уведомления ожидают подтверждения отправки теста от Милы.';
  else if (settings.backupEnabled && system.backupAvailable && settings.backupTestDeliveredAt) deliveryMode = 'Настроен резервный путь доставки через служебного бота.';
  msgHealthEl('delivery-mode').textContent = deliveryMode;
  if (!msgHealthEl('settings').hidden) {
    if (resetForm) msgHealthFillSettings(snapshot);
    else msgHealthFillSenders(snapshot.senders, msgHealthEl('sender').value);
  }

  const rows = [];
  for (const [channel, title] of MSG_HEALTH_CHANNELS) {
    const state = states.find(item => item.channel === channel);
    if (!state && channel === 'gateway') continue;
    const monitored = channel === 'gateway' || settings.channels.includes(channel);
    const row = msgHealthMake('li', '');
    row.append(msgHealthMake('h3', title), msgHealthMake('p', msgHealthStateLabel(state || {}, monitored, now), 'msg-health-status'));
    const details = [MSG_HEALTH_REASONS.get(state?.reasonCode), MSG_HEALTH_AUTH.get(state?.authState)].filter(Boolean);
    if (details.length) row.append(msgHealthMake('p', details.join(' · ')));
    if (state?.checkedAt) {
      const source = state.source === 'runtime' ? ' · живая сессия'
        : state.source === 'database' ? ' · данные аккаунта' : channel === 'gateway' ? ' · свой шлюз' : '';
      row.append(msgHealthMake('p', `Проверка ${msgHealthTime(state.checkedAt)}${source}`));
    }
    if (state?.lastSuccessAt) row.append(msgHealthMake('p', `Связь подтверждена ${msgHealthTime(state.lastSuccessAt)}`));
    if (monitored) {
      const paused = Date.parse(state?.pausedUntil) > now;
      if (paused) row.append(msgHealthMake('p', `Уведомления на паузе до ${msgHealthTime(state.pausedUntil)}`));
      const button = msgHealthMake('button', paused ? 'Возобновить уведомления' : 'Пауза уведомлений', 'btn btn-sec btn-sm');
      button.type = 'button';
      button.setAttribute('aria-label', `${button.textContent} · ${title}`);
      button.addEventListener('click', () => {
        const minutes = paused ? 0 : Number(msgHealthEl('pause-minutes').value);
        const feedback = minutes ? 'Пауза обновлена. Проверки связи продолжаются.' : 'Уведомления возобновлены.';
        return msgHealthRequest('POST', '/pause', { channel, minutes }, { success: feedback });
      });
      row.append(button);
    }
    rows.push(row);
  }
  msgHealthEl('states').replaceChildren(...rows);
  msgHealthRenderHistory(incidents, deliveries);
  const delivered = msgHealthTime(system.lastDeliveredAt);
  msgHealthEl('delivered').textContent = delivered ? `Последнее подтверждение отправки от Telegram ${delivered}` : 'Telegram ещё не подтвердил отправку уведомлений';
}

function msgHealthRenderHistory(incidents, deliveries) {
  const incidentRows = incidents.map(incident => {
    const affected = (incident.affectedChannels || []).map(channel => MSG_HEALTH_CHANNELS.get(channel)).filter(Boolean);
    const reason = MSG_HEALTH_REASONS.get(incident.reasonCode) || 'Причина уточняется';
    const time = incident.closedAt ? `закрыт ${msgHealthTime(incident.closedAt)}` : 'открыт';
    return msgHealthMake('li', [
      `№${msgHealthId(incident.id)}`, MSG_HEALTH_CHANNELS.get(incident.channel), reason,
      affected.join(', '), `начало ${msgHealthTime(incident.openedAt)}`, time,
    ].filter(Boolean).join(' · '));
  });
  const deliveryRows = deliveries.map(delivery => msgHealthMake('li', [
    MSG_HEALTH_EVENT.get(delivery.kind) || 'Уведомление',
    MSG_HEALTH_DELIVERY.get(delivery.status) || 'Состояние неизвестно',
    delivery.route === 'backup' ? 'служебный бот' : delivery.route === 'mila' ? 'Мила' : '',
    delivery.currentDestination === false ? 'предыдущее назначение' : '',
    MSG_HEALTH_REASONS.get(delivery.reasonCode), msgHealthTime(delivery.updatedAt),
  ].filter(Boolean).join(' · ')));
  msgHealthEl('incidents').replaceChildren(...(incidentRows.length ? incidentRows : [msgHealthMake('li', 'Инцидентов нет')]));
  msgHealthEl('deliveries').replaceChildren(...(deliveryRows.length ? deliveryRows : [msgHealthMake('li', 'Уведомлений пока нет')]));
}

async function msgHealthRequest(method, path = '', body, { success = '', resetForm = false, silent = false } = {}) {
  if (msgHealthBusy || !msgHealthSession || ME !== msgHealthSession) return;
  const session = msgHealthSession;
  msgHealthBusy = true;
  if (!silent) msgHealthEl('feedback').textContent = method === 'GET' ? 'Обновляем состояние…' : 'Выполняется запрос…';
  msgHealthUpdateActions();
  try {
    const snapshot = await api(method, MSG_HEALTH_URL + path, body);
    if (ME !== session || msgHealthSession !== session) return;
    msgHealthRender(snapshot, resetForm || !msgHealthSnapshot);
    msgHealthSnapshot = snapshot;
    if (!silent || msgHealthEl('feedback').textContent === 'Не удалось обновить состояние.') {
      msgHealthEl('feedback').textContent = success;
    }
  } catch (error) {
    if (ME !== session || msgHealthSession !== session) return;
    if (error.status === 401 || error.status === 403) {
      msgHealthSnapshot = null;
      msgHealthEl('content').hidden = true;
      msgHealthEl('feedback').textContent = 'Доступ к контролю связи недоступен.';
    } else if (MSG_HEALTH_ERRORS.has(error.code)) {
      msgHealthEl('feedback').textContent = MSG_HEALTH_ERRORS.get(error.code);
    } else if (error.status === 429) {
      msgHealthEl('feedback').textContent = 'Запросы выполняются слишком часто. Повторите позже.';
    } else if (method === 'GET') {
      if (msgHealthSnapshot) msgHealthRender(msgHealthSnapshot, false);
      msgHealthEl('feedback').textContent = 'Не удалось обновить состояние.';
    } else {
      msgHealthEl('feedback').textContent = 'Не удалось выполнить запрос. Проверьте настройки и состояние связи.';
    }
  } finally {
    if (msgHealthSession === session) {
      msgHealthBusy = false;
      msgHealthUpdateActions();
    }
  }
}

function msgHealthRefresh(silent = false) {
  return msgHealthRequest('GET', '', undefined, { resetForm: !msgHealthHasDraft(), silent });
}

function loadMessagingHealth() {
  const root = msgHealthEl('');
  if (!root) return;
  const user = typeof ME === 'undefined' ? null : ME;
  root.hidden = !['owner', 'admin'].includes(user?.role);
  if (msgHealthSession !== user) {
    msgHealthSession = user;
    msgHealthSnapshot = null;
    msgHealthBusy = false;
    msgHealthEl('content').hidden = true;
    msgHealthEl('mode').textContent = '';
  }
  if (root.hidden) return;
  msgHealthEl('refresh').onclick = () => msgHealthRefresh();
  msgHealthEl('check').onclick = () => msgHealthRequest('POST', '/check', {}, { success: 'Проверка связи завершена.' });
  const form = msgHealthEl('settings');
  form.oninput = msgHealthUpdateActions;
  form.onsubmit = event => {
    event.preventDefault();
    if (ME.role !== 'owner' || msgHealthEl('save').disabled) return;
    return msgHealthRequest('PUT', '/settings', msgHealthDraft(), { success: 'Настройки сохранены.', resetForm: true });
  };
  function sendTest(route, buttonId) {
    if (ME.role !== 'owner' || msgHealthEl(buttonId).disabled) return;
    const { settings } = msgHealthSnapshot;
    const sender = route === 'backup' ? 'от резервного бота' : `с Telegram-аккаунта Милы №${msgHealthId(settings.senderAccountId)}`;
    const topic = settings.topicId ? `, тема №${msgHealthTopic(settings.topicId)}` : '';
    if (!confirm(`Отправить тестовое уведомление ${sender} в группу ${msgHealthGroup(settings.groupId)}${topic}?`)) return;
    return msgHealthRequest('POST', '/test', { route, destinationVersion: settings.destinationVersion },
      { success: 'Статус теста указан в списке уведомлений.' });
  }
  msgHealthEl('test').onclick = () => sendTest('mila', 'test');
  msgHealthEl('test-backup').onclick = () => sendTest('backup', 'test-backup');
  clearInterval(msgHealthRefreshTimer);
  msgHealthRefreshTimer = setInterval(() => {
    if (ME !== user || document.body.dataset.page !== 'settings' || !root.closest('.stg-section.active')) {
      clearInterval(msgHealthRefreshTimer);
      msgHealthRefreshTimer = null;
      return;
    }
    if (document.visibilityState === 'visible') msgHealthRefresh(true);
  }, 60_000);
  return msgHealthRefresh();
}

function msgHealthHasDraft() {
  if (!msgHealthSnapshot || msgHealthEl('settings').hidden) return false;
  const draft = msgHealthDraft();
  const { settings } = msgHealthSnapshot;
  return !msgHealthSameBinding(draft, settings) || draft.enabled !== settings.enabled ||
    draft.backupEnabled !== settings.backupEnabled || draft.channels.join(',') !== settings.channels.join(',') ||
    (msgHealthEl('topic').value.trim() !== '' && !draft.topicId);
}
