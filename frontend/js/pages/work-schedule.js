// График читает доступные смены журнала. Изменения открываются через workScheduleDay.
window.WorkSchedule = (() => {
  'use strict';
  const weekdays = ['Вс', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб'];
  const status = { queued: 'В очереди', running: 'Отправляется', failed: 'Ошибка отправки', done: 'Отправлено' };
  const dateOf = iso => new Date(iso + 'T12:00:00Z');
  const iso = date => date.toISOString().slice(0, 10);
  const add = (day, n) => iso(new Date(+dateOf(day) + n * 86400000));
  const monthName = day => dateOf(day).toLocaleString('ru-RU', { month: 'long', timeZone: 'UTC' });
  const button = (action, label, content = label) =>
    `<button type="button" data-action="${action}" aria-label="${label}" title="${label}">${content}</button>`;
  let root, anchor, data, dates, period, request = 0;
  let mode = 'month', person = '', position = '', totals = true, counts = true;

  function range(day, view, step = 0) {
    if (view === 'week') {
      const first = add(day, -((dateOf(day).getUTCDay() + 6) % 7) + step * 7);
      return Array.from({ length: 7 }, (_, i) => add(first, i));
    }
    const start = dateOf(day);
    start.setUTCMonth(start.getUTCMonth() + step, 1);
    const first = iso(start);
    start.setUTCMonth(start.getUTCMonth() + 1, 0);
    return Array.from({ length: start.getUTCDate() }, (_, i) => add(first, i));
  }

  function periodLabel() {
    const first = dates[0], last = dates.at(-1);
    if (mode === 'month') {
      const month = monthName(first);
      return month[0].toUpperCase() + month.slice(1) + ' ' + first.slice(0, 4);
    }
    const fmt = date => dateOf(date).toLocaleString('ru-RU', { day: 'numeric', month: 'short', timeZone: 'UTC' });
    return `${fmt(first)} – ${fmt(last)} ${last.slice(0, 4)}`;
  }

  function summary(days) {
    let shifts = 0, minutes = 0;
    for (const day of days) {
      if (!day.known || day.locked || !day.slots.length) continue;
      shifts++;
      for (const slot of day.slots) minutes += jrMinutes(slot.to) - jrMinutes(slot.from);
    }
    return { shifts, minutes };
  }

  function staffCell(staff) {
    const avatar = /^https:\/\//i.test(staff.avatar || '')
      ? `<img alt="" src="${jrEscape(staff.avatar)}" loading="lazy" referrerpolicy="no-referrer">` : '';
    return `<th scope="row" class="ws-person"><div><span class="ws-avatar">${jrIcon('user')}${avatar}</span>
      <span title="${jrEscape(staff.name)} · ${jrEscape(staff.position)}">${jrEscape(staff.name)}<small>${jrEscape(staff.position)}</small></span></div></th>`;
  }

  function totalCell(days) {
    const { shifts, minutes } = summary(days);
    const hours = Math.floor(minutes / 60) + ' ч.' + (minutes % 60 ? ' ' + minutes % 60 + ' м.' : '');
    return `<td class="ws-total"><span title="Смены">${jrIcon('calendar')}${shifts}</span><span title="Рабочее время">${jrIcon('clock')}${hours}</span></td>`;
  }

  function dayCell(staff, day, i, j, today) {
    if (!day || day.locked) return '<td class="ws-locked" title="Нет доступа">—</td>';
    const active = day.known && day.slots.length;
    const intervals = active ? day.slots.map(s => `${jrEscape(s.from)}<br>${jrEscape(s.to)}`).join('<hr>') : day.known ? '' : '?';
    const records = counts && day.records > 0 ? day.records : '';
    const sync = status[day.sync] || '';
    const detail = active ? day.slots.map(s => s.from + '–' + s.to).join(', ') : day.known ? 'Выходной' : 'Нет данных';
    const label = jrEscape([staff.name, day.date, detail, records && 'Записей: ' + records, sync].filter(Boolean).join(' · '));
    return `<td${day.date === today ? ' class="ws-today"' : ''}>
      <button type="button" data-row="${i}" data-day="${j}" aria-label="${label}" title="${label}" class="${active ? 'ws-shift' : ''}">
        <span>${intervals}</span><span class="ws-bottom">${jrEscape(records)}${sync ? `<i data-sync="${jrEscape(day.sync)}"></i>` : ''}</span>
      </button></td>`;
  }

  function grid() {
    const target = root.querySelector('.ws-result');
    const rows = data.staff.filter(s => (!person || String(s.id) === person) && (!position || s.position === position));
    root.querySelector('[data-action="print"]').disabled = !rows.length;
    if (!rows.length) {
      target.innerHTML = `<div class="ws-state">${data.staff.length ? 'По фильтрам сотрудников нет ' + button('reset', 'Сбросить фильтры') : 'Нет доступных сотрудников'}</div>`;
      return;
    }
    const today = jrToday();
    const flags = new Set();
    const matrix = rows.map(s => {
      const byDate = new Map(s.days.map(day => [day.date, day]));
      return dates.map(date => {
        const d = byDate.get(date);
        if (!d || d.locked) flags.add('locked');
        else {
          if (!d.known) flags.add('unknown');
          if (status[d.sync]) flags.add(d.sync);
        }
        return d;
      });
    });
    const header = dates.map((date, j) => {
      const dow = dateOf(date).getUTCDay();
      const n = matrix.filter(days => days[j]?.known && !days[j].locked && days[j].slots.length).length;
      return `<th scope="col" data-date="${date}"><span class="${date === today ? 'ws-now' : dow % 6 === 0 ? 'ws-weekend' : ''}">
        ${Number(date.slice(8))}<small>${weekdays[dow]}</small></span><small title="Сотрудников на смене">${n ? jrIcon('user') + n : '–'}</small></th>`;
    }).join('');
    const body = rows.map((s, i) => `<tr>${staffCell(s)}${totals ? totalCell(s.days) : ''}
      ${matrix[i].map((d, j) => dayCell(s, d, i, j, today)).join('')}</tr>`).join('');
    const legend = Array.from(flags, item => item === 'unknown' ? '? Нет данных о смене' : item === 'locked' ? '— Нет доступа'
      : `<span><i data-sync="${item}"></i> ${status[item]}</span>`);
    if (flags.has('unknown') || flags.has('locked')) legend.push('Итоги по доступным сменам');
    const { scrollLeft = 0, scrollTop = 0 } = target.querySelector('.ws-scroll') || {};
    target.innerHTML = `<div class="ws-scroll" tabindex="0" role="region" aria-label="График работы">
      <table aria-label="${period}"><thead><tr><th class="ws-person" scope="col">Сотрудники <b>${rows.length}</b></th>
      ${totals ? `<th class="ws-total" scope="col">Всего<small>${mode === 'month' ? monthName(dates[0]) : 'Неделя'}</small></th>` : ''}
      ${header}</tr></thead><tbody>${body}</tbody></table></div><div class="ws-legend">${legend.join(' ')}</div>`;
    const scroller = target.querySelector('.ws-scroll');
    scroller.scrollLeft = scrollLeft;
    scroller.scrollTop = scrollTop;
    scroller.onclick = event => {
      const cell = event.target.closest('button[data-row]');
      if (!cell) return;
      const { row, day } = cell.dataset;
      window.workScheduleDay(rows[row], matrix[row][day], data.capabilities?.canManageSchedule === true, data.capabilities?.canOpenJournal !== false);
    };
    scroller.querySelectorAll('img').forEach(img => { img.onerror = () => { img.hidden = true; }; });
  }

  function showFilters() {
    const options = (values, selected) => values.map(([value, name]) =>
      `<option value="${jrEscape(value)}"${String(value) === selected ? ' selected' : ''}>${jrEscape(name)}</option>`).join('');
    const roles = [...new Set(data.staff.map(s => s.position).filter(Boolean))];
    if (!roles.includes(position)) position = '';
    if (!data.staff.some(s => String(s.id) === person)) person = '';
    root.querySelector('.ws-filters').innerHTML = `
      <label>Должность<select name="position"><option value="">Все должности</option>${options(roles.map(p => [p, p]), position)}</select></label>
      <label>Сотрудник<select name="person"><option value="">Все сотрудники</option>${options(data.staff.map(s => [s.id, s.name]), person)}</select></label>
      ${button('reset', 'Сбросить фильтры')}`;
    root.querySelector('[data-action="filter"]').classList.toggle('ws-filtered', !!(position || person));
  }

  async function load(keepScroll = false) {
    const ticket = ++request;
    const prev = root.querySelector('.ws-scroll');
    const left = prev?.scrollLeft || 0, top = prev?.scrollTop || 0;
    data = null;
    dates = range(anchor, mode);
    period = periodLabel();
    root.querySelector('.ws-period').textContent = period;
    root.querySelectorAll('[data-mode]').forEach(b => b.setAttribute('aria-pressed', b.dataset.mode === mode));
    const result = root.querySelector('.ws-result');
    result.innerHTML = '<div role="status" class="ws-state">Загружаем график…</div>';
    root.querySelector('[data-action="print"]').disabled = true;
    root.querySelector('[data-action="filter"]').disabled = true;
    try {
      const response = await api('GET', `/api/journal/staff-schedule?from=${dates[0]}&to=${dates.at(-1)}`);
      if (ticket !== request) return;
      data = response;
      showFilters();
      grid();
      root.querySelector('[data-action="filter"]').disabled = false;
      const scroll = root.querySelector('.ws-scroll');
      if (scroll) {
        const col = scroll.querySelector(`[data-date="${anchor}"]`);
        const first = scroll.querySelector('[data-date]');
        scroll.scrollLeft = keepScroll ? left : col ? col.offsetLeft - first.offsetLeft - 2 * col.offsetWidth : 0;
        scroll.scrollTop = keepScroll ? top : 0;
      }
    } catch (error) {
      if (request !== ticket) return;
      data = null;
      result.innerHTML = `<div class="ws-state" role="alert">${error.status === 403 ? 'Нет доступа к графику' : 'Не удалось загрузить график'} ${button('retry', 'Повторить')}</div>`;
    }
  }

  function closePanels() {
    root.querySelectorAll('[aria-expanded="true"]').forEach(b => b.setAttribute('aria-expanded', 'false'));
    root.querySelectorAll('.ws-panel').forEach(panel => { panel.hidden = true; });
  }

  function click(event) {
    const b = event.target.closest('button');
    if (!b || b.dataset.row) return;
    const action = b.dataset.action;
    const expanded = b.getAttribute('aria-expanded') === 'true';
    closePanels();
    if (action === 'filter' || action === 'settings') {
      root.querySelector('#' + b.getAttribute('aria-controls')).hidden = expanded;
      b.setAttribute('aria-expanded', !expanded);
      return;
    }
    if (action === 'print') return window.print();
    if (action === 'reset') {
      position = person = '';
      showFilters();
      return grid();
    }
    if (b.dataset.mode) mode = b.dataset.mode;
    if (action === 'today') anchor = jrToday();
    if (action === 'next' || action === 'prev') anchor = range(anchor, mode, action === 'next' ? 1 : -1)[0];
    return load();
  }

  function open(scheduleDate) {
    root = document.getElementById('work-schedule-root');
    anchor = scheduleDate || jrToday();
    position = person = '';
    root.innerHTML = `<header class="ws-heading"><div><small>Настройки</small><h1>График работы</h1></div>
      ${button('print', 'Выгрузить в PDF')}</header>
      <div class="ws-tools">
        <div class="ws-filter"><button type="button" data-action="filter" aria-expanded="false" aria-controls="ws-filter-options">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M3 4h18v3l-7 7v7l-4-2v-5L3 7z"/></svg>Фильтры ${jrIcon('chevron')}</button>
          <div class="ws-panel ws-filters" id="ws-filter-options" hidden></div></div>
        <div class="ws-nav">${button('prev', 'Предыдущий период', jrIcon('back'))}${button('next', 'Следующий период', jrIcon('back'))}
          <strong class="ws-period" aria-live="polite"></strong>${button('today', 'Сегодня')}</div>
        <div class="ws-views"><button type="button" data-mode="week">Неделя</button><button type="button" data-mode="month">Месяц</button>
          <button type="button" data-action="settings" title="Настройки отображения" aria-label="Настройки отображения" aria-expanded="false" aria-controls="ws-settings">${jrIcon('sliders')}</button>
          <div class="ws-panel" id="ws-settings" hidden>
            <label><input type="checkbox" name="totals" ${totals ? 'checked' : ''}> Итоги за период</label>
            <label><input type="checkbox" name="counts" ${counts ? 'checked' : ''}> Количество записей</label>
          </div></div></div><div class="ws-result"></div>`;
    root.onclick = click;
    root.onchange = event => {
      const field = event.target;
      if (field.name === 'totals') totals = field.checked;
      if (field.name === 'counts') counts = field.checked;
      if (!data) return;
      if (field.name === 'position') position = field.value;
      if (field.name === 'person') person = field.value;
      root.querySelector('[data-action="filter"]').classList.toggle('ws-filtered', !!(position || person));
      grid();
    };
    root.onkeydown = event => {
      if (event.key !== 'Escape') return;
      const trigger = root.querySelector('[aria-expanded="true"]');
      closePanels();
      trigger?.focus();
    };
    root.onpointerdown = event => {
      if (!event.target.closest('.ws-panel, [aria-controls]')) closePanels();
    };
    return load();
  }

  return { open, refresh: () => { if (root) { closePanels(); return load(true); } } };
})();
