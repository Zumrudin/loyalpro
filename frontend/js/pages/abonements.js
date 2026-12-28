// Staff abonements. Each modal owns its draft and idempotency key.
const abonementsPage = (() => {
  const page = document.getElementById('page-abonements');
  const body = document.getElementById('abBody');
  const dialog = document.getElementById('abDialog');
  const form = document.getElementById('abForm');
  const fields = document.getElementById('abFields');
  const status = document.getElementById('abStatus');
  const error = document.getElementById('abError');
  const applyExisting = document.getElementById('abApplyExisting');
  const save = document.getElementById('abSave');
  const statuses = { issued:'Ожидает активации', active:'Активен', frozen:'Заморожен', expired:'Срок истёк', exhausted:'Посещения закончились', cancelled:'Аннулирован' };
  const labels = { use:'Списать посещения', adjust:'Скорректировать остаток', freeze:'Заморозить', unfreeze:'Разморозить', cancel:'Аннулировать', activate:'Активировать', extend:'Продлить' };
  const events = { undo_use:'Отмена списания посещений', services_added:'Добавлены услуги', import:'Перенос из YClients', refund:'Возврат', transfer:'Перенос', edit:'Изменение', expire:'Окончание срока', price:'Изменение цены', revalue:'Переоценка', issue:'Выдача', use:'Списание посещений', adjust:'Корректировка', freeze:'Заморозка', unfreeze:'Разморозка', cancel:'Аннулирование', activate:'Активация', extend:'Продление' };
  const units = { day:'дн.', week:'нед.', month:'мес.', year:'г.' };
  const currency = new Intl.NumberFormat('ru-RU', { style:'currency', currency:'RUB', maximumFractionDigits:2 });
  const timestamp = new Intl.DateTimeFormat('ru-RU', { timeZone:'Europe/Moscow', dateStyle:'short', timeStyle:'short' });
  let refundMode = false;
  let revision = 0, tab = 'passes', query = '', offset = 0;
  let catalog, selected, submitDraft, writing = false;

  function html(value) {
    return String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  }
  const apiCall = (method, path, data) => api(method, '/api/abonements' + path, data);
  const manual = () => ['owner', 'admin'].includes(ME?.role);
  const canIssue = () => manual() && abonementAllows('sellAbonement');
  const canCatalog = () => abonementAllows('manageAbonementTypes') || abonementAllows('manageAbonementGroups');
  const canAct = kind => {
    if (kind === 'adjust') return abonementAllows('adjustAbonement');
    if (!manual()) return false;
    if (kind === 'use') return abonementAllows('redeemAbonement');
    if (kind === 'cancel') return abonementAllows('refundAbonement');
    return ['activate', 'freeze', 'unfreeze', 'extend'].includes(kind) && abonementAllows('adjustAbonement');
  };
  const date = value => value ? String(value).slice(0,10).split('-').reverse().join('.') : '—';
  const visits = value => value == null ? 'Безлимитно' : String(value);
  const balanceText = (remaining,limit) => visits(remaining)+(limit==null?'':' из '+limit);
  const term = t => t.duration == null ? 'Бессрочно' : t.duration + ' ' + units[t.unit];
  const button = (action, label, id = '', primary = false) => '<button type="button" class="btn '+(primary?'btn-pri':'btn-sec')+'" data-ab="'+html(action)+'" data-id="'+html(id)+'">'+html(label)+'</button>';
  const option = (value, label, current) => '<option value="'+html(value)+'"'+(String(value)===String(current)?' selected':'')+'>'+html(label)+'</option>';
  const numeric = input => input.value === '' ? null : Number(input.value);
  const numberInput = (name, value, attrs) => '<input type="number" name="'+name+'" value="'+html(value)+'" '+attrs+'>';
  const field = (label, markup) => '<label>'+html(label)+markup+'</label>';
  const heading = (title, tools='') => '<div class="ab-heading"><h2>'+html(title)+'</h2><div class="ab-tools">'+tools+'</div></div>';
  const row = (title, subtitle, tools) => '<article class="ab-row"><div><h3>'+html(title)+'</h3><span class="ab-muted">'+html(subtitle)+'</span></div><div class="ab-tools">'+tools+'</div></article>';

  function reset() {
    refundMode = false;
    revision++;
    if (dialog.open) dialog.close();
    catalog = selected = submitDraft = null;
    query = ''; offset = 0; tab = 'passes';
    body.replaceChildren(); fields.replaceChildren(); status.textContent = '';
  }
  async function render(nextTab = tab, id = null) {
    if (!abonementRegisterAllowed()) return reset();
    const catalogAllowed = canCatalog();
    if (nextTab === 'catalog' && !catalogAllowed) nextTab = 'passes';
    const version = ++revision;
    if (nextTab!=='passes' || id!=null || !abonementAllows('refundAbonement')) refundMode = false;
    tab = nextTab;
    selected = null;
    page.querySelectorAll('.ab-tabs button').forEach(el => {
      if (el.dataset.ab === 'catalog') el.hidden = !catalogAllowed;
      if (el.dataset.ab === tab) el.setAttribute('aria-current','page');
      else el.removeAttribute('aria-current');
    });
    status.textContent = 'Загрузка…';
    body.replaceChildren();
    try {
      const [dictionary, data] = await Promise.all([
        tab === 'catalog' || canIssue() ? apiCall('GET','/catalog') : null,
        tab === 'catalog' ? null : apiCall('GET', id == null
          ? '/passes?q='+encodeURIComponent(query)+'&offset='+offset : '/passes/'+encodeURIComponent(id))
      ]);
      if (revision !== version || !abonementRegisterAllowed()) return;
      catalog = dictionary;
      if (tab === 'catalog') showCatalog();
      else if (id != null) showPass(data);
      else showPasses(data);
      status.textContent = '';
    } catch (e) {
      if (revision !== version) return;
      status.textContent = e.message;
      body.innerHTML = button('retry','Обновить',id ?? '');
    }
  }

  function showPasses(data) {
    body.innerHTML = (refundMode ? heading('Выберите абонемент для возврата',button('passes','Отменить выбор')) :
      heading('Выданные абонементы',(canIssue() ? button('issue','Выдать абонемент','',true) : '')+
        (abonementAllows('refundAbonement') ? button('refundMode','Вернуть абонемент') : ''))) +
      '<form class="ab-tools" id="abSearch"><input name="query" type="search" maxlength="100" aria-label="Поиск по клиенту или номеру" placeholder="Клиент или номер абонемента" value="'+html(query)+'"><button class="btn btn-sec">Найти</button></form>'+
      '<div class="ab-list">'+data.passes.map(p => row(p.type.title+' · № '+p.number, [p.clientName,statuses[p.status],p.expiresOn?'До '+date(p.expiresOn):''].filter(Boolean).join(' · '),refundMode && p.status!=='cancelled' ? button('quote','Рассчитать возврат',p.id) : button('pass','Открыть',p.id))).join('')+'</div>'+
      (data.passes.length ? '<div class="ab-tools"><span>Показано '+(offset+1)+'–'+(offset+data.passes.length)+' из '+html(data.total)+'</span>'+
        (offset?button('prev','Назад'):'')+(offset+data.passes.length<data.total?button('next','Далее'):'')+'</div>' :
        '<p>'+ (query?'По этому запросу абонементов нет.':'Выданных абонементов пока нет.')+'</p>'+(offset?button('prev','Назад'):''));
  }
  function showCatalog() {
    const manageTypes = abonementAllows('manageAbonementTypes');
    const manageGroups = abonementAllows('manageAbonementGroups');
    const groups = new Map(catalog.groups.map(g=>[String(g.id),g.title]));
    const typeRow = t => row(t.title, [groups.get(String(t.groupId)) || 'Без группы', currency.format(t.price), term(t),
      t.mode==='shared'?'Общий баланс · '+visits(t.limit):'Баланс по услугам'].join(' · '),
      manageTypes ? button('type','Изменить',t.id)+button('typeArchive',t.archived?'Восстановить':'В архив',t.id) : '');
    const active = catalog.types.filter(t=>!t.archived), archived = catalog.types.filter(t=>t.archived);
    body.innerHTML = heading('Типы абонементов',manageTypes ? button('type','Создать тип','',true) : '')+
      '<div class="ab-list">'+active.map(typeRow).join('')+'</div>'+(!active.length?'<p>Активных типов пока нет.</p>':'')+
      (archived.length?'<details><summary>Архив ('+archived.length+')</summary><div class="ab-list">'+archived.map(typeRow).join('')+'</div></details>':'')+
      heading('Группы',manageGroups ? button('group','Добавить группу') : '')+
      '<div class="ab-list">'+catalog.groups.map(g=>row(g.title,'',manageGroups ?
        button('group','Переименовать',g.id)+button('groupArchive','В архив',g.id) : '')).join('')+'</div>';
  }

  function modal(title, markup, label, handler) {
    document.getElementById('abDialogTitle').textContent = title;
    fields.onchange = null; fields.innerHTML = markup; error.textContent = ''; save.textContent = label;
    applyExisting.hidden = true;
    submitDraft = handler; dialog.showModal();
  }
  function editGroup(id) {
    const group = catalog.groups.find(g=>String(g.id)===id);
    modal(group?'Переименовать группу':'Новая группа',field('Название','<input name="title" maxlength="200" required value="'+html(group?.title)+'">'),'Сохранить',()=>
      apiCall(group?'PATCH':'POST',group?'/groups/'+id:'/groups',{title:form.elements.title.value.trim()}));
  }
  function archive(kind,id) {
    const group = kind==='groupArchive';
    const item = (group?catalog.groups:catalog.types).find(t=>String(t.id)===id);
    const label = item.archived?'Восстановить':'Переместить в архив';
    const note = group?'Типы этой группы останутся в каталоге без группы.':item.archived?'Тип снова появится в списке для выдачи.':'Выданные абонементы сохранят свои условия.';
    modal(label+' «'+item.title+'»','<p>'+note+'</p>',label,()=>
      apiCall('PATCH',(group?'/groups/':'/types/')+id,{archived:!item.archived}));
  }

  function editType(id) {
    const item = catalog.types.find(t=>String(t.id)===id);
    const t = item || {mode:'shared', limit:1, duration:1, unit:'month', activation:'sale', freezeDays:0, services:[]};
    const services = new Map(catalog.services.map(s=>[Number(s.id),s]));
    t.services.forEach(s=>{ if (!services.has(s.id)) services.set(s.id,s); });
    const selectedIds = new Set(t.services.map(s=>Number(s.id)));
    const grouped = new Map();
    for (const service of services.values()) {
      const key = service.categoryId ?? 0;
      if (!grouped.has(key)) grouped.set(key,[]);
      grouped.get(key).push(service);
    }
    const selectedFirst = (a,b)=>Number(selectedIds.has(b.id))-Number(selectedIds.has(a.id));
    const categories = [...grouped].map(([key,items])=>{
      items.sort(selectedFirst);
      const name = items[0].category || 'Без категории';
      return [key,name,items];
    }).sort((a,b)=>selectedFirst(a[2][0],b[2][0]) || a[1].localeCompare(b[1],'ru'));
    const categoryTools = '<p class="ab-muted" data-selection aria-live="polite"></p>'+
      '<input type="search" data-filter aria-label="Поиск услуг и категорий" placeholder="Найти услугу или категорию">';
    const poolRows = [...categories].filter(([key])=>key).map(([key,name])=>{
      const prior = t.services.find(s=>s.poolId==='category:'+key);
      return '<div class="ab-service" data-pool-row="'+key+'">'+
        field('', '<input type="checkbox" name="pool_'+key+'"'+(prior?' checked':'')+'>Один лимит на выбранные услуги · '+html(name))+
        field('Посещения',numberInput('poolLimit_'+key,prior?prior.limit:1,'min="1" step="1" placeholder="Безлимит"'))+'</div>';
    }).join('');
    const serviceRow = s=>{
      const chosen = t.services.find(x=>Number(x.id)===Number(s.id));
      return '<div class="ab-service">'+field('', '<input type="checkbox" data-category="'+Number(s.categoryId || 0)+'" data-service="'+html(s.id)+'"'+(chosen?' checked':'')+'>'+html(s.title))+
        '<label data-split>Посещения'+numberInput('limit_'+Number(s.id),chosen?chosen.limit:1,'min="1" step="1" placeholder="Безлимит"')+'</label></div>';
    };
    const checkRows = categories.map(([key,name,items])=>
      '<section class="ab-category"><label><input type="checkbox" data-all="'+key+'">'+html(name)+
      '<span class="ab-muted"></span></label>'+items.map(serviceRow).join('')+'</section>'
    ).join('');
    modal(item?'Изменить тип':'Новый тип абонемента',
      field('Название','<input name="title" maxlength="255" required value="'+html(t.title)+'">')+
      '<div class="ab-grid">'+field('Группа','<select name="groupId">'+option('','Без группы',t.groupId)+catalog.groups.map(g=>option(g.id,g.title,t.groupId)).join('')+'</select>')+
      field('Цена, ₽',numberInput('price',t.price,'min="0" step="0.01" required'))+'</div>'+
      field('Баланс посещений','<select name="mode">'+option('shared','Общий для всех услуг',t.mode)+option('split','Отдельно по каждой услуге',t.mode)+'</select>')+
      '<div data-shared>'+field('Общее количество посещений',numberInput('limit',t.limit,'min="1" step="1" placeholder="Безлимит"'))+'</div>'+
      '<div><strong>Услуги</strong>'+ (categories.length?categoryTools:'') +'<div class="ab-service-list">'+(checkRows||'В каталоге пока нет услуг.')+'<p data-empty hidden>Ничего не найдено</p></div>'+poolRows+'</div>'+
      '<div class="ab-grid">'+field('Срок действия',numberInput('duration',t.duration,'min="1" step="1" placeholder="Бессрочно"'))+
      field('Единица срока','<select name="unit">'+Object.entries({day:'Дни',week:'Недели',month:'Месяцы',year:'Годы'}).map(([v,n])=>option(v,n,t.unit)).join('')+'</select>')+'</div>'+
      field('Активация','<select name="activation">'+option('sale','При выдаче',t.activation)+option('first','При первом посещении',t.activation)+'</select>')+
      '<div data-auto>'+field('Автоактивация через, дней',numberInput('autoDays',t.autoDays,'min="1" max="999" placeholder="Без автоактивации"'))+'</div>'+
      field('Доступно дней заморозки',numberInput('freezeDays',t.freezeDays,'min="0" max="999" required')),
      'Сохранить',apply=>{
        const f = form.elements;
        const split = f.mode.value==='split';
        const chosen = [...fields.querySelectorAll('[data-service]:checked')].map(el=>{
          const s = services.get(Number(el.dataset.service));
          const pooled = split && f['pool_'+s.categoryId]?.checked;
          const limit = split ? numeric(f[pooled?'poolLimit_'+s.categoryId:'limit_'+s.id]) : null;
          return {id:Number(s.id),title:s.title,limit,...(pooled?{poolId:'category:'+s.categoryId}:{})};
        });
        if (!chosen.length) throw Error('Выберите хотя бы одну услугу.');
        const duration = numeric(f.duration), limit = split?null:numeric(f.limit);
        if (duration===null && (split?chosen.some(s=>s.limit===null):limit===null)) throw Error('Для безлимитных посещений укажите срок действия.');
        if (apply && !window.confirm('Сохранить тип и добавить все недостающие услуги в активные и ожидающие активации абонементы этого типа? Замороженные абонементы будут пропущены. Остатки, цены и сроки выданных абонементов сохранятся.')) return null;
        return apiCall(item?'PATCH':'POST',item?'/types/'+id:'/types',{
          ...(apply?{applyToExisting:true}:{}),
          title:f.title.value.trim(), groupId:numeric(f.groupId), price:numeric(f.price), mode:f.mode.value, limit, services:chosen,
          duration,unit:f.unit.value,activation:f.activation.value,autoDays:f.activation.value==='first'?numeric(f.autoDays):null,freezeDays:numeric(f.freezeDays)
        });
      });
    const sections = [...fields.querySelectorAll('.ab-category')].map(section=>({
      section, all:section.querySelector('[data-all]'), boxes:[...section.querySelectorAll('[data-service]')]
    }));
    const filter = fields.querySelector('[data-filter]');
    if (filter) {
      filter.onkeydown = event=>{ if (event.key==='Enter') event.preventDefault(); };
      filter.oninput = ()=>{
        const term = filter.value.trim().toLowerCase();
        for (const {section,all,boxes} of sections) {
          const match = (grouped.get(Number(all.dataset.all))[0].category || 'Без категории').toLowerCase().includes(term);
          for (const box of boxes) {
            box.closest('.ab-service').hidden = !match && !services.get(Number(box.dataset.service)).title.toLowerCase().includes(term);
          }
          section.hidden = !section.querySelector('.ab-service:not([hidden])');
        }
        fields.querySelector('[data-empty]').hidden = sections.some(({section})=>!section.hidden);
      };
    }
    const toggle = event => {
      let total = 0;
      for (const {all,boxes} of sections) {
        if (event?.target===all) boxes.forEach(box=>{ box.checked = all.checked; });
        const count = boxes.filter(box=>box.checked).length;
        total += count;
        all.checked = count===boxes.length;
        all.indeterminate = count>0 && !all.checked;
        all.nextElementSibling.textContent = count+' из '+boxes.length;
      }
      if (filter) fields.querySelector('[data-selection]').textContent = 'Выбрано услуг: '+total+'. Флажок категории выбирает все её услуги.';
      const split = form.elements.mode.value==='split';
      applyExisting.hidden = !item || item.archived || item.mode!=='shared' || split;
      fields.querySelector('[data-shared]').hidden = split;
      form.elements.limit.disabled = split;
      const selectedCategories = new Set([...fields.querySelectorAll('[data-service]:checked')].map(el=>el.dataset.category));
      fields.querySelectorAll('[data-pool-row]').forEach(row=>{
        const key = row.dataset.poolRow;
        row.hidden = !split || !selectedCategories.has(key);
        form.elements['poolLimit_'+key].disabled = row.hidden || !form.elements['pool_'+key].checked;
      });
      fields.querySelectorAll('[data-split]').forEach(label=>{
        const service = label.parentElement.querySelector('[data-service]');
        label.hidden = !split || !!form.elements['pool_'+service.dataset.category]?.checked;
        label.querySelector('input').disabled = label.hidden || !service.checked;
      });
      const first = form.elements.activation.value==='first';
      fields.querySelector('[data-auto]').hidden = !first;
      form.elements.autoDays.disabled = !first;
      form.elements.duration.max = ({day:999,week:99,month:99,year:9})[form.elements.unit.value];
    };
    fields.onchange = toggle; toggle();
  }
  function issue() {
    const types = catalog.types.filter(t=>!t.archived);
    if (!types.length) {
      status.textContent = 'Для выдачи создайте тип абонемента в разделе «Типы и группы».';
      return;
    }
    const requestId = crypto.randomUUID();
    modal('Выдать абонемент',
      field('Тип абонемента','<select name="typeId" required>'+option('','Выберите тип','')+types.map(t=>option(t.id,t.title+' · '+currency.format(t.price))).join('')+'</select>')+
      field('Найти клиента','<input type="search" name="clientSearch" maxlength="100" placeholder="Имя или ID" autocomplete="off">')+
      '<span id="abClientHint" role="status"></span>'+field('Клиент','<select name="clientId" required>'+option('','Введите имя или ID','')+'</select>')+
      field('Номер абонемента','<input name="number" maxlength="100" placeholder="Назначить автоматически">')+
      '<p class="ab-muted">Выдача абонемента не проводит оплату.</p>','Выдать',()=>{
        const f = form.elements;
        return apiCall('POST','/passes',{clientId:numeric(f.clientId),typeId:numeric(f.typeId),number:f.number.value.trim() || undefined,requestId});
      });
    const input = form.elements.clientSearch, select = form.elements.clientId;
    const hint = document.getElementById('abClientHint');
    let timer, searchVersion = 0;
    input.addEventListener('input',()=>{
      clearTimeout(timer);
      const n = ++searchVersion, q = input.value.trim();
      select.innerHTML = option('','Выберите клиента','');
      hint.textContent = q?'Поиск…':'';
      if (!q) return;
      timer = setTimeout(async()=>{
        if (!dialog.open || !input.isConnected || !canIssue()) return;
        try {
          const result = await apiCall('GET','/clients?q='+encodeURIComponent(q));
          if (n!==searchVersion || !input.isConnected) return;
          select.innerHTML += result.clients.map(c=>option(c.id,c.name+' · ID '+c.id)).join('');
          hint.textContent = result.clients.length?'':'Клиенты не найдены.';
        } catch(e) { if (n===searchVersion) hint.textContent = e.message; }
      },220);
    });
  }

  function showPass({pass:p, events:history}) {
    selected = p;
    const actions = [];
    if (!p.cancelled && p.status!=='cancelled') {
      if (['issued','active'].includes(p.status)) actions.push('use');
      if (p.status==='issued') actions.push('activate');
      if (p.status==='active' && p.type.freezeDays>p.freezeUsed) actions.push('freeze');
      if (p.status==='frozen') actions.push('unfreeze');
      if (p.expiresOn) actions.push('extend');
      if (Object.values(p.remaining).some(v=>v!==null)) actions.push('adjust');
      actions.push('cancel');
    }
    const line = (k,v) => '<dt>'+html(k)+'</dt><dd>'+html(v)+'</dd>';
    const pools = new Map();
    for (const service of p.type.services) {
      const key = String(service.poolId ?? service.id);
      if (!pools.has(key)) pools.set(key,[]);
      pools.get(key).push(service);
    }
    const balances = p.type.mode==='shared'
      ? line('Общий остаток',balanceText(p.remaining.shared,p.type.limit))+line('Услуги',p.type.services.map(s=>s.title).join(', '))
      : [...pools].map(([key,services])=>{
          const names = services.map(s=>s.title).join(', ');
          const label = services.some(s=>s.poolId!=null)?'Общий остаток группы · '+names:names;
          return line(label,balanceText(p.remaining[key],services[0].limit));
        }).join('');
    body.innerHTML = button('passes','← К списку')+heading(p.type.title+' · № '+p.number)+
      '<section class="ab-detail"><h3>'+html(p.clientName)+'</h3><dl>'+
      line('Статус',statuses[p.status])+line('Источник',p.source==='yclients'?'YClients':'LoyalPro')+
      line('Цена типа',currency.format(p.type.price))+line('Выдан',date(p.issuedOn))+line('Активирован',date(p.activatedOn))+
      line('Действует до',p.expiresOn?date(p.expiresOn):p.type.duration==null?'Бессрочно':'Срок начнётся при активации')+
      line('Заморозка',p.freezeUsed+' из '+p.type.freezeDays+' дн. использовано')+
      (p.frozenOn?line('Заморожен с',date(p.frozenOn)):'')+
      (p.frozenUntil?line('Разморозка',date(p.frozenUntil)):'')+
      balances+
      '</dl><div class="ab-tools">'+actions.filter(canAct).map(k=>button('action',labels[k],k,k==='use')).join('')+'</div></section>'+
      heading('История операций')+'<div class="ab-list">'+history.map(ev=>{
        const service = p.type.services.find(s=>Number(s.id)===Number(ev.serviceId));
        const when = new Date(ev.occurredAt);
        const info = [ev.asOf?'Срез на '+date(ev.asOf):'',!Number.isNaN(+when)?timestamp.format(when)+' МСК':'',service?.title,ev.services?.map(s=>s.title).join(', '),ev.actorId!=null?'Сотрудник № '+ev.actorId:'',ev.amount!=null?currency.format(ev.amount):'',ev.quantity!=null?'Посещения: '+ev.quantity:'',ev.days!=null?'Дни: '+ev.days:'',ev.reason].filter(Boolean).join(' · ');
        return row(events[ev.kind] || 'Операция',info,'');
      }).join('')+'</div>'+(!history.length?'<p>История пока пуста.</p>':'');
  }
  async function refundQuote(id) {
    const version = ++revision;
    const url = '/api/finance/refunds/abonements/'+encodeURIComponent(id);
    status.textContent = 'Расчёт возврата…';
    try {
      const q = await api('GET',url);
      if (revision!==version || !abonementAllows('refundAbonement')) return;
      status.textContent = '';
      const requestId = crypto.randomUUID();
      const items = q.lines.map(l=>'<li>'+html(l.title)+' · '+l.quantity+' × '+currency.format(l.price)+' = '+currency.format(l.total)+'</li>').join('');
      const methods = q.tenders.map(t=>(t.method==='cash'?'Наличные':'Карта')+(t.account?' · '+html(t.account):'')+' — '+currency.format(t.amount)).join('<br>');
      modal('Возврат абонемента','<p>'+html(q.clientName+' · '+q.title+' · № '+q.number)+'</p>'+
        '<p>Оплачено за абонемент — '+currency.format(q.cost)+'</p>'+
        (items?'<div>Вычитаем по полному прайсу<ul>'+items+'</ul></div>':'<p>Списанных процедур нет.</p>')+
        '<strong>К возврату — '+currency.format(q.amount)+'</strong><p>'+methods+'</p>'+
        '<p>Остаток обнулится, абонемент будет аннулирован. Возврат запишется в кассу. Деньги клиенту нужно передать отдельно.</p>',
        'Подтвердить возврат',()=>api('POST',url,{requestId,version:q.version}));
    } catch (e) { if (version===revision) status.textContent = e.message; }
  }
  function action(kind) {
    const pass = selected, requestId = crypto.randomUUID();
    const count = ['use','adjust'].includes(kind), days = ['freeze','extend'].includes(kind);
    const reason = ['adjust','extend','cancel'].includes(kind);
    const services = pass.type.services.filter(s=>{
      const left = pass.remaining[pass.type.mode==='shared'?'shared':s.poolId ?? s.id];
      return kind==='adjust'?left!=null:left!==0;
    });
    let content = '<p>'+html(pass.clientName+' · '+pass.type.title+' · № '+pass.number)+'</p>';
    if (count) content += field('Услуга','<select name="serviceId" required>'+services.map(s=>option(s.id,s.title)).join('')+'</select>')+
      field(kind==='use'?'Количество посещений':'Изменение остатка (+ или −)',numberInput('quantity',1,'required step="1" '+(kind==='use'?'min="1"':'')));
    if (days) content += field('Количество дней',numberInput('days',1,'required min="1" '+(kind==='freeze'?'max="'+Number(pass.type.freezeDays-pass.freezeUsed)+'"':'')));
    if (reason) content += field('Причина','<input name="reason" maxlength="300" required>');
    modal(labels[kind],content,labels[kind],()=>{
      const f = form.elements, payload = {kind,requestId};
      if (count) {
        payload.quantity = numeric(f.quantity); payload.serviceId = numeric(f.serviceId);
        if (!payload.quantity) throw Error('Укажите ненулевое количество.');
      }
      if (days) payload.days = numeric(f.days);
      if (reason) payload.reason = f.reason.value.trim();
      return apiCall('POST','/passes/'+pass.id+'/actions',payload);
    });
  }
  dialog.addEventListener('cancel',e=>{ if (writing) e.preventDefault(); });
  page.addEventListener('click',event=>{
    const b = event.target.closest('button[data-ab]');
    if (!b || writing || !abonementRegisterAllowed()) return;
    const id = b.dataset.id;
    switch (b.dataset.ab) {
      case 'refundMode': if (abonementAllows('refundAbonement')) { refundMode = true; render(); } break;
      case 'quote': if (abonementAllows('refundAbonement')) refundQuote(id); break;
      case 'passes': case 'catalog': refundMode = false; render(b.dataset.ab); break;
      case 'pass': case 'retry': render(tab,id || null); break;
      case 'next': offset+=50; render(); break;
      case 'prev': offset=Math.max(0,offset-50); render(); break;
      case 'close': dialog.close(); break;
      case 'issue': if (canIssue()) issue(); break;
      case 'action': if (selected && canAct(id)) action(id); break;
      case 'group': if (abonementAllows('manageAbonementGroups')) editGroup(id); break;
      case 'type': if (abonementAllows('manageAbonementTypes')) editType(id); break;
      case 'groupArchive': if (abonementAllows('manageAbonementGroups')) archive(b.dataset.ab,id); break;
      case 'typeArchive': if (abonementAllows('manageAbonementTypes')) archive(b.dataset.ab,id); break;
    }
  });
  page.addEventListener('submit',async e=>{
    e.preventDefault();
    if (writing || !abonementRegisterAllowed()) return;
    if (e.target.id==='abSearch') {
      query = e.target.elements.query.value.trim(); offset = 0; return render();
    }
    if (e.target!==form || !dialog.open || !submitDraft) return;
    const version = revision, draft = submitDraft;
    writing = true; save.disabled = applyExisting.disabled = true; error.textContent = '';
    try {
      const result = await draft(e.submitter===applyExisting);
      if (result===null) return;
      if (version!==revision || !abonementRegisterAllowed()) return;
      dialog.close(); submitDraft = null;
      await render(tab,tab==='passes'?result.id:null);
      if (revision===version+1 && !status.textContent && result.amount!=null)
        status.textContent = 'Оформлен возврат на '+currency.format(result.amount)+'.';
      if (revision===version+1 && !status.textContent && Number.isInteger(result.updatedPasses))
        status.textContent = 'Тип сохранён. Обновлено абонементов: '+result.updatedPasses+'.';
    } catch (ex) {
      if (version===revision && dialog.open) error.textContent = ex.message;
    } finally { writing = false; save.disabled = applyExisting.disabled = false; }
  });
  return { load:()=>render('passes'), reset };
})();
function loadAbonements() { return abonementsPage.load(); }
function resetAbonements() { abonementsPage.reset(); }
