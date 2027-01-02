// ── SETTINGS PAGE ──────────────────────────────────────────────
// Зависимости: api(), notify(), avc(), avi()
// Включает: Loyalty Settings + Template Settings

// ── Loyalty Settings ───────────────────────────────────────────
async function loadLs() {
  try { lsData = await api('GET', '/api/loyalty-settings'); renderLvlEditor(); populateLsForm(); } catch {}
}

function renderLvlEditor() {
  const el = document.getElementById('lvlEditor'); if (!el) return;
  el.innerHTML = (lsData.levels || []).map((l, i) => `
    <div style="border:1px solid var(--bd);border-radius:8px;padding:12px;margin-bottom:8px">
      <div style="display:flex;gap:8px;margin-bottom:9px">
        <input type="text" value="${escAttr(l.emoji || '')}" style="width:42px;font-size:17px;text-align:center" id="le_${i}">
        <input type="text" value="${escAttr(l.name || '')}" style="flex:1;font-weight:600" id="ln_${i}">
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px">
        <div><label class="fl" style="font-size:10px">Мин. покупки ₽</label><input type="number" value="${l.minSpent || 0}" id="lm_${i}"></div>
        <div><label class="fl" style="font-size:10px">Кэшбэк %</label><input type="number" value="${l.cashback || 0}" id="lc_${i}"></div>
        <div><label class="fl" style="font-size:10px">Макс. списание %</label><input type="number" value="${l.maxRedemptionPct ?? 30}" id="lx_${i}"></div>
      </div>
    </div>`).join('');
}

function populateLsForm() {
  const s = (id, v) => { const e = document.getElementById(id); if (e) { if (e.type === 'checkbox') e.checked = !!v; else e.value = v !== undefined ? v : ''; } };
  s('ls-bonuses-on', lsData.bonuses_enabled !== false);
  s('ls-exp',        lsData.bonus_expiry_days || 0);
  s('ls-bd-on',      lsData.birthday_enabled !== false);
  s('ls-bd-bonus',   lsData.birthday_bonus || 500);
  s('ls-bd-days',    lsData.birthday_days_before ?? 3);
  s('ls-ref-on',     lsData.referral_enabled !== false);
  s('ls-ref-s',      lsData.referral_bonus_sender || 200);
  s('ls-ref-r',      lsData.referral_bonus_receiver || 150);
  updateBonusBanner();
}

function ltab(t, el) {
  ['levels','services','birthday','referral'].forEach(x => {
    const e = document.getElementById('lt-' + x);
    if (e) e.style.display = x === t ? 'block' : 'none';
  });
  document.querySelectorAll('#ltabs .tab').forEach(e => e.classList.remove('active'));
  el.classList.add('active');
  if (t === 'services') loadSvcCb();
  if (t === 'birthday') loadBdList();
}

async function loadSvcCb() {
  const el = document.getElementById('svcCb');
  try {
    if (!ycSvcs.length) ycSvcs = await api('GET', '/api/loyalty-services');
    const sv  = lsData.service_cashback || {};
    const def = lsData.levels?.[0]?.cashback ?? 5;
    el.innerHTML = ycSvcs.map(s => `
      <div style="display:flex;align-items:center;gap:10px;padding:8px 0;border-bottom:1px solid var(--bd)">
        <div style="flex:1;font-size:13px">${esc(s.title)}</div>
        <input type="number" value="${escAttr(String(sv[s.id] ?? ''))}" placeholder="${Number(def)}" min="0" max="100"  style="width:65px" id="sc_${s.id}">
        <span style="font-size:12px;color:var(--t3)">%</span>
      </div>`).join('');
  } catch(e) { el.innerHTML = `<div class="empty" style="color:var(--danger)">${esc(e.message)}</div>`; }
}

async function loadBdList() {
  const el = document.getElementById('bdList'); if (!el) return;
  try {
    const all = await api('GET', '/api/clients?limit=500');
    const now = new Date();
    const ups = (all.clients || []).filter(c => {
      if (!c.birthday) return false;
      const bd = new Date(c.birthday); if (isNaN(bd)) return false;
      const ty = new Date(now.getFullYear(), bd.getMonth(), bd.getDate());
      const diff = (ty - now) / 864e5;
      return diff >= -1 && diff <= 7;
    });
    if (!ups.length) { el.innerHTML = '<div class="empty">Нет именинников в ближайшие 7 дней</div>'; return; }
    el.innerHTML = ups.map(c => `
      <div style="display:flex;align-items:center;gap:10px;padding:8px 0;border-bottom:1px solid var(--bd)">
        <div class="av" style="background:${avc(c.name)};color:#fff;font-size:10px">${avi(c.name)}</div>
        <div style="flex:1"><div style="font-weight:600;font-size:13px">${esc(c.name)}</div><div style="font-size:11px;color:var(--t3)">${esc(c.phone||'—')}</div></div>
        <button class="btn btn-pri btn-sm" ${UIEvents.attrs("click","settings-1",[UIEvents.value(c.id)])}>🎁 Начислить</button>
      </div>`).join('');
  } catch(e) { el.innerHTML = `<div class="empty" style="color:var(--danger)">${esc(e.message)}</div>`; }
}

async function sendBdB(id) {
  const bonus = parseInt(document.getElementById('ls-bd-bonus')?.value) || 500;
  try {
    await api('POST', '/api/clients/' + id + '/bonus', {amount: bonus, description: '🎂 Подарок на день рождения'});
    notify('+' + bonus + ' бонусов!', 'ok');
    loadBdList();
  } catch(e) { notify(e.message, 'err'); }
}

async function saveLs() {
  const levels = (lsData.levels || []).map((l, i) => ({...l,
    emoji:           document.getElementById('le_' + i)?.value || l.emoji,
    name:            document.getElementById('ln_' + i)?.value || l.name,
    minSpent:        document.getElementById('lm_' + i)?.valueAsNumber ?? l.minSpent,
    cashback:        document.getElementById('lc_' + i)?.valueAsNumber ?? l.cashback,
    maxRedemptionPct:document.getElementById('lx_' + i)?.valueAsNumber ?? l.maxRedemptionPct,
  }));
  const sc = {...lsData.service_cashback};
  ycSvcs.forEach(s => {
    const input = document.getElementById('sc_' + s.id);
    if (!input) return;
    if (input.value === '') delete sc[s.id];
    else sc[s.id] = input.valueAsNumber;
  });
  const g = id => document.getElementById(id);
  const payload = {
    levels, service_cashback: sc,
    bonuses_enabled:          g('ls-bonuses-on')?.checked !== false,
    birthday_enabled:         g('ls-bd-on')?.checked,
    birthday_bonus:           parseInt(g('ls-bd-bonus')?.value) || 500,
    birthday_days_before:     g('ls-bd-days')?.valueAsNumber ?? 3,
    referral_enabled:         g('ls-ref-on')?.checked,
    referral_bonus_sender:    parseInt(g('ls-ref-s')?.value) || 200,
    referral_bonus_receiver:  parseInt(g('ls-ref-r')?.value) || 150,
    bonus_expiry_days:        parseInt(g('ls-exp')?.value) || 0,
  };
  try { await api('PUT', '/api/loyalty-settings', payload); lsData = {...lsData, ...payload}; updateBonusBanner(); notify('Сохранено!', 'ok'); } catch(e) { notify(e.message, 'err'); }
}

function updateBonusBanner() {
  const on = document.getElementById('ls-bonuses-on')?.checked !== false;
  const banner = document.getElementById('bonuses-disabled-banner');
  if (banner) banner.style.display = on ? 'none' : 'flex';
}

// ── Template Settings ──────────────────────────────────────────
function syncColor(key) {
  const txt    = document.getElementById(`tmpl-${key}-txt`);
  const picker = document.getElementById(`tmpl-${key}`);
  if (!txt || !picker) return;
  const v = txt.value.trim();
  if (/^#[0-9a-f]{6}$/i.test(v)) picker.value = v;
}

function setColorPair(key, value) {
  const picker = document.getElementById(`tmpl-${key}`);
  const txt    = document.getElementById(`tmpl-${key}-txt`);
  if (picker) picker.value = value || picker.value;
  if (txt)    txt.value    = value || '';
  if (picker && !picker._synced) {
    picker._synced = true;
    picker.addEventListener('input', () => { if (txt) txt.value = picker.value; });
  }
}

async function loadTemplateSettings() {
  try {
    const d = await api('GET', '/api/template-settings');
    const s = (id, v) => { const e = document.getElementById(id); if (e && v) e.value = v; };
    s('tmpl-line1',    d.template_logo_line1);
    s('tmpl-line2',    d.template_logo_line2);
    s('tmpl-subtitle', d.template_subtitle);
    s('tmpl-phone',    d.template_contact_phone);
    s('tmpl-web',      d.template_contact_web);
    s('tmpl-social',   d.template_contact_social);
    setColorPair('accent', d.template_accent_color || '#b8943e');
    setColorPair('bg',     d.template_bg_color     || '#faf0e6');
    setColorPair('text',   d.template_text_color   || '#2c2020');
    if (d.template_logo_url) {
      const el = document.getElementById('tmplLogoPreview');
      if (el) el.innerHTML = `<img src="${d.template_logo_url}" style="max-height:76px;max-width:100%;object-fit:contain">`;
    }
    if (d.template_wm_url) {
      const el = document.getElementById('tmplWmPreview');
      if (el) el.innerHTML = `<img src="${d.template_wm_url}" style="max-height:76px;max-width:100%;object-fit:contain">`;
    }
    ['accent','bg','text'].forEach(k => setColorPair(k, null));
  } catch(e) { /* silent */ }
}

async function saveTemplateSettings() {
  try {
    await api('PUT', '/api/template-settings', {
      template_logo_line1:     document.getElementById('tmpl-line1')?.value    || null,
      template_logo_line2:     document.getElementById('tmpl-line2')?.value    || null,
      template_subtitle:       document.getElementById('tmpl-subtitle')?.value || null,
      template_accent_color:   document.getElementById('tmpl-accent')?.value   || null,
      template_bg_color:       document.getElementById('tmpl-bg')?.value       || null,
      template_text_color:     document.getElementById('tmpl-text')?.value     || null,
      template_contact_phone:  document.getElementById('tmpl-phone')?.value    || null,
      template_contact_web:    document.getElementById('tmpl-web')?.value      || null,
      template_contact_social: document.getElementById('tmpl-social')?.value   || null,
    });
    const st = document.getElementById('tmplSaveStatus');
    if (st) { st.style.color = 'var(--a)'; st.textContent = '✓ Настройки сохранены'; setTimeout(() => st.textContent = '', 3000); }
  } catch(e) { notify(e.message, 'err'); }
}

async function uploadTemplateImage(type, input) {
  if (!input.files[0]) return;
  const fd  = new FormData();
  fd.append('file', input.files[0]);
  const tok = localStorage.getItem('lp_tk');
  const st  = document.getElementById('tmplSaveStatus');
  if (st) { st.style.color = 'var(--t3)'; st.textContent = 'Загрузка...'; }
  try {
    const r = await fetch(`/api/template-settings/upload/${type}`, {
      method: 'POST', headers: { 'Authorization': `Bearer ${tok}` }, body: fd,
    });
    const d = await r.json();
    if (!r.ok) throw new Error(d.error || 'Ошибка');
    const previewId = type === 'logo' ? 'tmplLogoPreview' : 'tmplWmPreview';
    const el = document.getElementById(previewId);
    if (el) el.innerHTML = `<img src="${d.url}?t=${Date.now()}" style="max-height:76px;max-width:100%;object-fit:contain">`;
    if (st) { st.style.color = 'var(--a)'; st.textContent = '✓ Изображение загружено'; setTimeout(() => st.textContent = '', 3000); }
  } catch(e) { notify(e.message, 'err'); if (st) st.textContent = ''; }
}

// ── App Settings ───────────────────────────────────────────────
async function loadAppSettings() {
  try {
    const d = await api('GET', '/api/app-settings');
    const s = (id, v) => { const e = document.getElementById(id); if (e) e.value = v || ''; };
    s('app-clinic-name', d.clinicName);
    s('app-phone',       d.phone);
    s('app-whatsapp',    d.whatsapp);
    s('app-telegram',    d.telegram);
    s('app-max',         d.max);
    s('app-instagram',   d.instagram);
    s('app-maps-url',    d.mapsUrl);
    s('app-email',       d.email);
    if (d.logoUrl) {
      const el = document.getElementById('appLogoPreview');
      if (el) el.innerHTML = `<img src="${d.logoUrl}?t=${Date.now()}" style="max-height:76px;max-width:100%;object-fit:contain">`;
    }
  } catch {}
}

async function saveAppSettings() {
  const g = id => document.getElementById(id)?.value || null;
  try {
    await api('PUT', '/api/app-settings', {
      clinicName: g('app-clinic-name'),
      phone:      g('app-phone'),
      whatsapp:   g('app-whatsapp'),
      telegram:   g('app-telegram'),
      max:        g('app-max'),
      instagram:  g('app-instagram'),
      mapsUrl:    g('app-maps-url'),
      email:      g('app-email'),
    });
    const st = document.getElementById('appStgStatus');
    if (st) { st.style.color = 'var(--a)'; st.textContent = '✓ Сохранено'; setTimeout(() => st.textContent = '', 3000); }
  } catch(e) { notify(e.message, 'err'); }
}

async function uploadAppLogo(input) {
  if (!input.files[0]) return;
  const fd = new FormData();
  fd.append('file', input.files[0]);
  const tok = localStorage.getItem('lp_tk');
  const st  = document.getElementById('appStgStatus');
  if (st) { st.style.color = 'var(--t3)'; st.textContent = 'Загрузка...'; }
  try {
    const r = await fetch('/api/app-settings/logo', {
      method: 'POST', headers: { 'Authorization': `Bearer ${tok}` }, body: fd,
    });
    const d = await r.json();
    if (!r.ok) throw new Error(d.error || 'Ошибка');
    const el = document.getElementById('appLogoPreview');
    if (el) el.innerHTML = `<img src="${d.logoUrl}?t=${Date.now()}" style="max-height:76px;max-width:100%;object-fit:contain">`;
    if (st) { st.style.color = 'var(--a)'; st.textContent = '✓ Логотип загружен'; setTimeout(() => st.textContent = '', 3000); }
  } catch(e) { notify(e.message, 'err'); if (st) st.textContent = ''; }
}

// ── Salon Logo (favicon) ───────────────────────────────────────
function renderSalonLogo(url) {
  const prev = document.getElementById('salonLogoPreview');
  const del  = document.getElementById('salonLogoDeleteBtn');
  if (!prev) return;
  if (url) {
    prev.innerHTML = `<img src="${escAttr(url)}?t=${Date.now()}" style="max-height:76px;max-width:100%;object-fit:contain">`;
    if (del) del.style.display = '';
  } else {
    prev.innerHTML = '<span style="font-size:12px;color:var(--t3)">Логотип не загружен</span>';
    if (del) del.style.display = 'none';
  }
}

async function uploadSalonLogo(input) {
  if (!input.files[0]) return;
  const fd = new FormData();
  fd.append('file', input.files[0]);
  input.value = '';
  const tok = localStorage.getItem('lp_tk');
  const st  = document.getElementById('salonLogoStatus');
  if (st) { st.style.color = 'var(--t3)'; st.textContent = 'Загрузка...'; }
  try {
    const r = await fetch('/api/salon/logo', {
      method: 'POST', headers: { 'Authorization': `Bearer ${tok}` }, body: fd,
    });
    const d = await r.json();
    if (!r.ok) throw new Error(d.error || 'Ошибка');
    renderSalonLogo(d.logoUrl);
    applyFavicon(d.logoUrl);
    if (st) { st.style.color = 'var(--a)'; st.textContent = '✓ Логотип загружен'; setTimeout(() => st.textContent = '', 3000); }
  } catch(e) { notify(e.message, 'err'); if (st) st.textContent = ''; }
}

async function deleteSalonLogo() {
  try {
    await api('DELETE', '/api/salon/logo');
    renderSalonLogo(null);
    applyFavicon(null);
    notify('Логотип удалён', 'ok');
  } catch(e) { notify(e.message, 'err'); }
}

async function previewTemplateSettings() {
  try {
    const list  = await api('GET', '/api/home-care?limit=1');
    const first = list.rows?.[0] || list[0];
    if (!first) { notify('Нет назначений для предпросмотра. Создайте хотя бы одно.', 'err'); return; }
    const tok = localStorage.getItem('lp_tk');
    const r   = await fetch(`/api/home-care/${first.id}/preview`, { headers: { 'Authorization': `Bearer ${tok}` } });
    if (!r.ok) throw new Error('Ошибка предпросмотра');
    const html = await r.text();
    const blob = new Blob([html], { type: 'text/html' });
    window.open(URL.createObjectURL(blob), '_blank');
  } catch(e) { notify(e.message, 'err'); }
}

// ── Staff Profiles ─────────────────────────────────────────────
let _staffProfiles = [];
let _staffEditingId = null;
let _staffShowFired = false;
let _staffWasDragging = false;

async function loadStaffProfiles(includeFired) {
  if (includeFired !== undefined) _staffShowFired = includeFired;
  const loading = document.getElementById('staff-profiles-loading');
  const list    = document.getElementById('staff-profiles-list');
  if (!list) return;
  loading.style.display = 'block';
  loading.textContent = 'Загрузка...';
  list.style.display = 'none';
  try {
    const data = await api('GET', '/api/staff-profiles?include_fired=1');
    _staffProfiles = data.staff || [];
    loading.style.display = 'none';
    list.style.display = 'block';
    renderStaffProfiles();
  } catch(e) {
    loading.textContent = 'Ошибка загрузки: ' + e.message;
  }
}

function renderStaffProfiles() {
  const list = document.getElementById('staff-profiles-list');
  const active = _staffProfiles.filter(s => s.is_active);
  const fired  = _staffProfiles.filter(s => !s.is_active);

  const toggleBtn = fired.length > 0 || _staffShowFired
    ? `<button class="btn btn-sec" style="font-size:12px;margin-bottom:14px" ${UIEvents.attrs("click","settings-2",[UIEvents.value(_staffShowFired?false:true)])}>
        ${_staffShowFired?'Скрыть уволенных':`Показать уволенных (${fired.length})`}
       </button>`
    : '';

  const display = _staffShowFired ? _staffProfiles : active;
  display.sort((a, b) => (a.display_order ?? 0) - (b.display_order ?? 0));

  if (!display.length) {
    list.innerHTML = toggleBtn + '<div style="color:#9ca3af;font-size:13px">Нет сотрудников.</div>';
    return;
  }
  list.innerHTML = toggleBtn + `
    <div id="staff-cards-grid" style="display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:14px">
      ${display.map(s => staffProfileCard(s)).join('')}
    </div>`;

  initStaffDragDrop();
}

function staffProfileCard(s) {
  const photo = s.custom_photo_url || s.avatar_url || '';
  const photoHtml = photo
    ? `<img src="${escAttr(photo)}" style="width:72px;height:96px;border-radius:8px;object-fit:cover;border:2px solid #e5e7eb">`
    : `<div style="width:72px;height:96px;border-radius:8px;background:#f3f4f6;display:flex;align-items:center;justify-content:center;font-size:32px;border:2px solid #e5e7eb">👤</div>`;
  const hasBio = s.bio && s.bio.trim();
  const firedBadge = !s.is_active ? `<div style="font-size:10px;color:#ef4444;margin-bottom:4px">Уволен</div>` : '';
  const appBadge = s.is_active && !s.show_in_app ? `<div style="font-size:10px;color:#f59e0b">Скрыт в приложении</div>` : '';
  return `
    <div draggable="true" data-staff-id="${s.id}" style="border:1px solid ${s.is_active?'#e5e7eb':'#fecaca'};border-radius:12px;padding:16px;text-align:center;background:${s.is_active?'#fff':'#fff5f5'};cursor:pointer;transition:box-shadow .15s,opacity .15s;position:relative" ${UIEvents.attrs("click","settings-3",[UIEvents.value(s.id)])} ${UIEvents.attrs("mouseover","settings-4",[])} ${UIEvents.attrs("mouseout","settings-5",[])}>
      <div style="position:absolute;top:8px;left:8px;cursor:grab;color:#d1d5db;font-size:14px;line-height:1;user-select:none" title="Перетащите для изменения порядка">⠿</div>
      <div style="display:flex;justify-content:center;margin-bottom:10px">${photoHtml}</div>
      <div style="font-weight:600;font-size:13px;margin-bottom:3px">${esc(s.name||'—')}</div>
      <div style="font-size:11px;color:#9ca3af;margin-bottom:6px">${esc(s.specialization||'')}</div>
      ${firedBadge}
      <div style="font-size:11px;color:${hasBio?'#10b981':'#d1d5db'}">${hasBio?'✓ Биография заполнена':'Биография не заполнена'}</div>
      ${appBadge}
    </div>`;
}

function initStaffDragDrop() {
  const grid = document.getElementById('staff-cards-grid');
  if (!grid) return;
  let dragSrc = null;

  grid.querySelectorAll('[data-staff-id]').forEach(card => {
    card.addEventListener('dragstart', e => {
      dragSrc = card;
      _staffWasDragging = true;
      card.style.opacity = '0.4';
      e.dataTransfer.effectAllowed = 'move';
    });
    card.addEventListener('dragend', () => {
      card.style.opacity = '';
      grid.querySelectorAll('[data-staff-id]').forEach(c => c.classList.remove('drag-over'));
      // click fires after dragend — clear flag after the event loop tick
      setTimeout(() => { _staffWasDragging = false; }, 50);
    });
    card.addEventListener('dragover', e => {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
    });
    card.addEventListener('dragenter', e => {
      e.preventDefault();
      if (card !== dragSrc) card.style.outline = '2px dashed #6366f1';
    });
    card.addEventListener('dragleave', () => {
      card.style.outline = '';
    });
    card.addEventListener('drop', e => {
      e.preventDefault();
      e.stopPropagation();
      card.style.outline = '';
      if (!dragSrc || dragSrc === card) return;

      const cards = [...grid.querySelectorAll('[data-staff-id]')];
      const srcIdx = cards.indexOf(dragSrc);
      const dstIdx = cards.indexOf(card);
      if (srcIdx < dstIdx) grid.insertBefore(dragSrc, card.nextSibling);
      else grid.insertBefore(dragSrc, card);

      saveStaffOrder();
    });
  });
}

async function saveStaffOrder() {
  const grid = document.getElementById('staff-cards-grid');
  if (!grid) return;
  const order = [...grid.querySelectorAll('[data-staff-id]')].map((el, i) => ({
    id: parseInt(el.dataset.staffId),
    display_order: i
  }));
  order.forEach(({ id, display_order }) => {
    const s = _staffProfiles.find(x => x.id === id);
    if (s) s.display_order = display_order;
  });
  try {
    await api('PUT', '/api/staff-profiles/reorder', { order });
    notify('Порядок сотрудников сохранён', 'ok');
  } catch(e) {
    console.error('Ошибка сохранения порядка:', e.message);
    notify('Ошибка сохранения порядка: ' + e.message, 'err');
  }
}

function openStaffModal(staffId) {
  if (_staffWasDragging) return;
  const s = _staffProfiles.find(x => x.id === staffId);
  if (!s) return;
  _staffEditingId = staffId;

  document.getElementById('staff-modal-name').textContent = s.name || '—';
  document.getElementById('staff-modal-spec').textContent = s.specialization || '';
  document.getElementById('staff-modal-bio').value = s.bio || '';
  document.getElementById('staff-modal-show-in-app').checked = s.show_in_app !== false;
  document.getElementById('staff-photo-status').textContent = '';

  const photo = s.custom_photo_url || s.avatar_url || '';
  const img = document.getElementById('staff-modal-photo');
  const placeholder = document.getElementById('staff-modal-photo-placeholder');
  if (photo) {
    img.src = photo; img.style.display = 'block'; placeholder.style.display = 'none';
  } else {
    img.style.display = 'none'; placeholder.style.display = 'flex';
  }
  document.getElementById('staff-photo-input').value = '';

  const modal = document.getElementById('staff-profile-modal');
  modal.style.display = 'flex';
}

function closeStaffModal() {
  document.getElementById('staff-profile-modal').style.display = 'none';
  _staffEditingId = null;
}

async function saveStaffProfile() {
  if (!_staffEditingId) return;
  const bio = document.getElementById('staff-modal-bio').value.trim();
  const show_in_app = document.getElementById('staff-modal-show-in-app').checked;
  try {
    await api('PUT', `/api/staff-profiles/${_staffEditingId}`, { bio, show_in_app });
    const s = _staffProfiles.find(x => x.id === _staffEditingId);
    if (s) { s.bio = bio; s.show_in_app = show_in_app; }
    renderStaffProfiles();
    closeStaffModal();
    notify('Профиль сохранён', 'ok');
  } catch(e) { notify(e.message, 'err'); }
}

async function staffPhotoSelected(input) {
  if (!input.files || !input.files[0] || !_staffEditingId) return;
  const file = input.files[0];
  const statusEl = document.getElementById('staff-photo-status');
  statusEl.textContent = 'Загрузка...';

  const formData = new FormData();
  formData.append('photo', file);
  try {
    const tok = localStorage.getItem('lp_tk');
    const r = await fetch(`/api/staff-profiles/${_staffEditingId}/photo`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${tok}` },
      body: formData,
    });
    const data = await r.json();
    if (!r.ok) throw new Error(data.error || 'Ошибка загрузки');

    const img = document.getElementById('staff-modal-photo');
    const placeholder = document.getElementById('staff-modal-photo-placeholder');
    img.src = data.url + '?t=' + Date.now();
    img.style.display = 'block';
    placeholder.style.display = 'none';
    statusEl.textContent = 'Фото загружено';

    const s = _staffProfiles.find(x => x.id === _staffEditingId);
    if (s) s.custom_photo_url = data.url;
    renderStaffProfiles();
  } catch(e) { statusEl.textContent = e.message; notify(e.message, 'err'); }
}

// Закрыть модал по клику на фон
document.addEventListener('click', e => {
  const modal = document.getElementById('staff-profile-modal');
  if (modal && e.target === modal) closeStaffModal();
});

function finAccessFormValues(row, actions) {
  const grants = row.policy?.actions ?? (row.role === 'admin' ? actions : []);
  return {
    actions: grants.filter(action => action !== 'accounts' || row.policy),
    cashboxView: row.policy?.cashboxView ?? grants.includes('accounts'),
    allAccounts: row.policy?.accounts == null,
    accounts: row.policy?.accounts?.join(', ') || '',
    days: row.policy?.historyDays || '',
  };
}

function finAccessFormPayload(fields, grants, version) {
  const accountIds = fields.accounts.value.trim();
  const accounts = fields.allAccounts.checked ? null : accountIds ? accountIds.split(',').map(value => value.trim()) : [];
  return { actions: grants, accounts, historyDays: fields.days.value || null, cashboxView: fields.cashboxView.checked, version };
}

async function finAccessSettings(host) {
  const panel = document.createElement('div');
  host.replaceChildren(panel);
  panel.textContent = 'Загрузка прав…';
  let data;
  try {
    if (ME?.role !== 'owner') { panel.textContent = 'Нет доступа'; return; }
    const status = await api('GET', '/api/staff-permissions/status');
    if (!panel.isConnected) return;
    if (status.enabled) {
      const { users } = await api('GET', '/api/staff-permissions/catalog');
      if (!panel.isConnected) return;
      panel.replaceChildren();
      for (const user of users) {
        const row = document.createElement('p');
        row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:12px';
        const label = document.createElement('span');
        label.textContent = user.name + ' · ' + (NAV_ROLE_LBL[user.role] || user.role);
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'btn btn-sec btn-sm';
        button.textContent = 'Настроить права';
        button.onclick = () => openStaffPermissions(user.id);
        row.append(label, button);
        panel.append(row);
      }
      if (!users.length) panel.textContent = 'В филиале нет сотрудников, которым можно назначить права.';
      return;
    }
    data = await api('GET','/api/finance/permissions');
  } catch (error) {
    panel.textContent = error.message || 'Не удалось загрузить права';
    return;
  }
  if (!panel.isConnected || ME?.role !== 'owner') return;
  const {rows,actions} = data;
  const labels = {view:'Просмотр',export:'Выгрузка','branch-opening':'Входящий остаток',manual:'Создание платежей',edit:'Изменение','edit-sale':'Редактирование продаж и оплаты',cancel:'Отмена',transfer:'Переводы',accounts:'Управление кассами',directory:'Справочники',reports:'Отчёты',receipts:'Нефискальные чеки',refund:'Возвраты',import:'Импорт',kkm:'Операции ККМ'};
  panel.replaceChildren();
  for (const row of rows) {
    const form = document.createElement('form');
    form.innerHTML = '<h3></h3>' + actions.map(action => '<label><input type="checkbox" name="grant" value="'+finEsc(action)+'"> '+finEsc(labels[action]||action)+'</label> ').join('') +
      '<label><input type="checkbox" name="cashboxView"> Просмотр касс</label>' +
      '<p><label><input type="checkbox" name="allAccounts"> Все кассы</label> <label>ID доступных касс через запятую (пусто — ни одной) <input name="accounts"></label></p>' +
      '<label>Глубина истории в днях (пусто — вся) <input name="days" type="number" min="1" max="36500"></label> <button type="submit" class="btn btn-sec">Сохранить</button> <button type="button" class="btn btn-sec" name="reload" hidden>Обновить права сотрудника</button>';
    const fields = form.elements;
    const loadRow = latest => {
      Object.assign(row, latest);
      form.querySelector('h3').textContent = row.name + ' · ' + (NAV_ROLE_LBL[row.role] || row.role || '');
      const values = finAccessFormValues(row, actions);
      for (const el of form.querySelectorAll('[name=grant]')) el.checked = values.actions.includes(el.value);
      fields.cashboxView.checked = values.cashboxView;
      fields.allAccounts.checked = values.allAccounts;
      fields.accounts.disabled = values.allAccounts;
      fields.accounts.value = values.accounts;
      fields.days.value = values.days;
      fields.reload.hidden = true;
    };
    loadRow(row);
    fields.allAccounts.onchange = () => { fields.accounts.disabled = fields.allAccounts.checked; };
    fields.reload.onclick = async () => {
      try {
        const fresh = await api('GET','/api/finance/permissions');
        const latest = fresh.rows.find(user => user.id === row.id);
        if (latest) loadRow(latest);
        else form.remove();
      } catch (error) { notify(error.message,'err'); }
    };
    form.onsubmit = async e => {
      e.preventDefault();
      const grants = [...form.querySelectorAll('[name=grant]:checked')].map(el=>el.value);
      const save = form.querySelector('[type=submit]');
      save.disabled = true;
      try {
        const result = await api('PUT','/api/finance/permissions/'+encodeURIComponent(row.id),
          finAccessFormPayload(fields, grants, row.version));
        row.version = result.version;
        notify('Права сохранены');
      } catch(error){
        if (error.status === 409) fields.reload.hidden = false;
        notify(error.message,'err');
      } finally { save.disabled = false; }
    };
    panel.append(form);
  }
  if (!rows.length) panel.append('В филиале нет сотрудников, которым можно назначить права.');
}
