'use strict';

const mountClientComments = (() => {
  const maxLength = 10000;
  const validKey = key => typeof key === 'string' && /^[1-9]\d{0,18}$/.test(key);
  const formatDate = new Intl.DateTimeFormat('ru-RU', {
    dateStyle: 'long', timeStyle: 'short', timeZone: 'Europe/Moscow',
  });

  function commentHtml(item, canRemove) {
    const author = item.author?.trim() || 'Автор не указан';
    const initials = author.split(/\s+/).slice(0, 2).map(part => [...part][0]).join('').toUpperCase();
    const timestamp = Date.parse(item.createdAt);
    const time = Number.isFinite(timestamp)
      ? `<time datetime="${new Date(timestamp).toISOString()}">${formatDate.format(timestamp)}</time>`
      : '';
    return `<article class="cd-comments-item">
      <header class="cd-comments-author">
        <span class="cd-comments-avatar" aria-hidden="true">${esc(initials)}</span>
        <div><strong>${esc(author)}</strong>${time}</div>
      </header>
      <p class="cd-comments-text">${esc(item.body)}</p>
      ${canRemove && validKey(item.removeKey)
        ? `<button type="button" class="btn btn-sec btn-sm" data-comment-remove="${item.removeKey}">Удалить свой комментарий</button>`
        : ''}
    </article>`;
  }

  return function mount(host, clientId, permissions) {
    const id = Number(clientId);
    if (!host || !Number.isSafeInteger(id) || id < 1) return;
    const canAdd = permissions?.addHistoryComment === true;
    const canRemove = permissions?.deleteOwnHistoryComment === true;
    const path = `/api/journal/clients/${id}/comments`;
    host.innerHTML = `<section class="cd-comments">
      <h3 class="cd-comments-title">История комментариев</h3>
      <div class="cd-comments-list" role="region" aria-label="Список комментариев" tabindex="0"></div>
      <p class="cd-comments-status" role="status"></p>
      <button type="button" class="btn btn-sec btn-sm cd-comments-retry" hidden>Повторить загрузку</button>
      ${canAdd ? `<form class="cd-comments-form" hidden>
        <label>Новый комментарий<textarea rows="3" required maxlength="${maxLength}"></textarea></label>
        <button type="submit" class="btn btn-pri">Добавить комментарий</button>
      </form>` : ''}
    </section>`;
    const panel = host.firstElementChild;
    const active = () => panel.isConnected && host.firstElementChild === panel;
    const list = panel.querySelector('.cd-comments-list');
    const status = panel.querySelector('.cd-comments-status');
    const retry = panel.querySelector('.cd-comments-retry');
    const form = panel.querySelector('form');
    const field = form?.querySelector('textarea');
    const submit = form?.querySelector('button');
    let busy = false;
    let draft;

    function setBusy(value) {
      busy = value;
      list.setAttribute('aria-busy', String(value));
      if (form) {
        field.readOnly = value;
        submit.disabled = value;
      }
    }

    async function run(action) {
      if (busy || !active()) return;
      setBusy(true);
      try { await action(); }
      finally { if (active()) setBusy(false); }
    }

    async function load(message = '') {
      retry.hidden = true;
      status.textContent = message || 'Загружаем комментарии…';
      try {
        const data = await api('GET', path);
        if (!active()) return;
        if (data.clientId !== id || !Array.isArray(data.entries)) throw new Error('Invalid comment history');
        list.innerHTML = data.entries.map(item => commentHtml(item, canRemove)).join('') ||
          '<p class="cd-comments-empty">Комментариев пока нет.</p>';
        if (form) form.hidden = false;
        status.textContent = message;
      } catch (error) {
        if (!active()) return;
        list.innerHTML = '';
        if (form) form.hidden = true;
        if (error?.status === 401 || error?.status === 403) {
          status.textContent = [message, 'Нет доступа к истории комментариев.'].filter(Boolean).join(' ');
        } else {
          status.textContent = message ? message + ' Не удалось обновить историю.' : 'Не удалось загрузить комментарии.';
          retry.hidden = false;
        }
      }
    }

    retry.onclick = () => run(load);
    list.onclick = event => {
      const button = event.target.closest('[data-comment-remove]');
      const key = button?.dataset.commentRemove;
      if (!canRemove || !validKey(key) || busy || !active() || !confirm('Удалить свой комментарий из истории?')) return;
      return run(async () => {
        button.disabled = true;
        status.textContent = 'Удаляем комментарий…';
        try { await api('POST', path + '/' + key + '/remove', {}); }
        catch {
          if (active()) {
            button.disabled = false;
            status.textContent = 'Не удалось удалить комментарий.';
          }
          return;
        }
        if (active()) await load('Комментарий удалён.');
      });
    };

    if (form) form.onsubmit = event => {
      event.preventDefault();
      const body = field.value.trim();
      if (form.hidden || busy || !active()) return;
      if (!body || body.length > maxLength) {
        status.textContent = 'Введите комментарий длиной до 10 000 символов.';
        return;
      }
      return run(async () => {
        status.textContent = 'Добавляем комментарий…';
        try {
          if (draft?.body !== body) draft = { body, requestId: crypto.randomUUID() };
          await api('POST', path, draft);
        } catch {
          if (active()) status.textContent = 'Не удалось добавить комментарий.';
          return;
        }
        if (!active()) return;
        draft = undefined;
        field.value = '';
        await load('Комментарий добавлен.');
      });
    };

    return run(load);
  };
})();
