'use strict';
const svcState={data:{categories:[],services:[],staffMembers:[]},category:null,expandedCategories:new Set(),query:'',staffFilter:'',request:0,busy:false,priceBusy:false,pricePhotoRequest:0,priceCategoryId:null,editing:null,formDirty:false};
const svcEl=id=>document.getElementById(id);
const svcEscape=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
async function svcApi(path='',body,method) {return api(body===undefined?(method||'GET'):(method||'POST'),'/api/service-catalog'+path,body);}
function svcCategoryPath(id) {
 const titles=[],seen=new Set();let node=svcState.data.categories.find(c=>Number(c.id)===Number(id));
 while(node&&!seen.has(node.id)){seen.add(node.id);titles.unshift(node.title);node=svcState.data.categories.find(c=>Number(c.id)===Number(node.parent_id));}
 return titles.join(' / ')||'Без категории';
}
function svcDescendants(id) {
 const ids=new Set([Number(id)]);let changed=true;
 while(changed){changed=false;for(const c of svcState.data.categories)if(ids.has(Number(c.parent_id))&&!ids.has(Number(c.id))){ids.add(Number(c.id));changed=true;}}
 return ids;
}
async function loadServiceCatalog() {
 const request=++svcState.request;svcEl('svcStatus').textContent='Загрузка…';
 try {const data=await svcApi();if(request!==svcState.request)return;svcState.data=data;svcRender();svcEl('svcStatus').textContent=`${data.services.length} услуг · ${data.categories.length} категорий`;}
 catch(e){if(request===svcState.request)svcEl('svcStatus').textContent=e.message;}
}
function svcRender() {
 svcEnsureToolbar();
 const directories=svcEl('svcDirectories');
 if(directories){
  directories.hidden=typeof ME==='undefined'||ME?.role!=='owner';
  directories.onclick=svcDirectories;
 }
 const nodes=svcState.data.categories;
 const branch=(parent,depth=0)=>nodes.filter(c=>Number(c.parent_id||0)===Number(parent||0)).map(c=>{
  const id=Number(c.id),hasChildren=nodes.some(child=>Number(child.parent_id)===id),expanded=svcState.expandedCategories.has(id);
  return `<div class="svc-category" style="padding-left:${Math.min(depth,12)*14}px"><button type="button" class="${Number(svcState.category)===id?'active':''}" data-category="${id}"${hasChildren?` aria-expanded="${expanded}"`:''}>${hasChildren?`<span aria-hidden="true">${expanded?'▾':'▸'}</span> `:''}${svcEscape(c.title)}</button><button type="button" data-edit-category="${id}" aria-label="Изменить категорию">✎</button></div>${hasChildren&&expanded&&depth<50?branch(id,depth+1):''}`;
 }).join('');
 svcEl('svcTree').innerHTML=`<button class="btn btn-sec" type="button" id="svcAll">Все услуги</button>${branch(null)}`;
 svcEl('svcAll').onclick=()=>{svcState.category=null;svcRender();};
 svcEl('svcTree').querySelectorAll('[data-category]').forEach(b=>b.onclick=()=>svcSelectCategory(Number(b.dataset.category)));
 svcEl('svcTree').querySelectorAll('[data-edit-category]').forEach(b=>b.onclick=()=>svcEditCategory(Number(b.dataset.editCategory)));
 const included=svcState.category?svcDescendants(svcState.category):null;
 const services=svcState.data.services.filter(s=>{const assignments=Array.isArray(s.assignments)?s.assignments:[];const staffIds=Array.isArray(s.assignments)?assignments.map(svcStaffId):[];return (!included||[s.category_id,...(s.secondary_category_ids||[])].some(id=>included.has(Number(id))))&&s.title.toLowerCase().includes(svcState.query.toLowerCase())&&(!svcState.staffFilter||staffIds.includes(Number(svcState.staffFilter)));});
 svcEl('svcList').innerHTML=(services.length?services.map(s=>{const count=Array.isArray(s.assignments)?s.assignments.length:(Array.isArray(s.staff)?s.staff.length:0);return `<article class="svc-item${s.active?'':' svc-archived'}"><div><h3>${svcEscape(s.title)}</h3><small>${svcEscape(svcCategoryPath(s.category_id))}</small><p>${Number(s.duration)} мин · ${s.price_min==null?'Цена не задана':svcEscape(Number(s.price_min).toLocaleString('ru-RU'))+' ₽'}${Number(s.price_max)>Number(s.price_min)?' — '+svcEscape(Number(s.price_max).toLocaleString('ru-RU'))+' ₽':''}</p><small>${s.active?'Услуга LoyalPro':'В архиве'} · ${count} ${svcPlural(count,'специалист','специалиста','специалистов')}${count?'':' · Без назначений — запись недоступна'}</small></div><div class="svc-item-actions"><button type="button" class="btn btn-sec" data-edit-service="${Number(s.id)}">Изменить</button>${s.economics_yc_id?`<button type="button" class="btn btn-sec" data-economics="${Number(s.id)}">Экономика ↗</button>`:''}</div></article>`;}).join(''):'<div class="empty">Услуг нет. Создайте первую услугу.</div>');
 svcEl('svcList').querySelectorAll('[data-edit-service]').forEach(b=>b.onclick=()=>svcEditService(Number(b.dataset.editService)));
 svcEl('svcList').querySelectorAll('[data-economics]').forEach(b=>b.onclick=()=>svcEconomics(Number(b.dataset.economics)));
 const filter=svcEl('svcStaffFilter');if(filter)filter.onchange=()=>{svcState.staffFilter=filter.value;svcRender();};
}
function svcSelectCategory(id) {
 svcState.category=id;
 if(svcState.expandedCategories.has(id)){
  for(const childId of svcDescendants(id))svcState.expandedCategories.delete(childId);
 }else svcState.expandedCategories.add(id);
 svcRender();
}
function svcEnsureToolbar(){if(typeof document==='undefined'||typeof document.querySelector!=='function')return;const toolbar=document.querySelector('#page-service-catalog .svc-toolbar');if(!toolbar)return;if(!svcEl('svcStaffFilter')){const select=document.createElement('select');select.id='svcStaffFilter';select.className='svc-staff-filter';select.setAttribute('aria-label','Фильтр по специалисту');select.innerHTML='<option value="">Все специалисты</option>'+(svcState.data.staffMembers||[]).map(x=>`<option value="${Number(x.id)}">${svcEscape(x.name||`Специалист #${Number(x.id)}`)}</option>`).join('');toolbar.appendChild(select);}const filter=svcEl('svcStaffFilter');filter.innerHTML='<option value="">Все специалисты</option>'+(svcState.data.staffMembers||[]).map(x=>`<option value="${Number(x.id)}">${svcEscape(x.name||'Специалист')}</option>`).join('');filter.value=svcState.staffFilter;}
async function svcDirectories() {
 const request=svcState.request;
 try {
  const data=await api('GET','/api/journal-directories');
  if(request!==svcState.request||ME?.role!=='owner')return;
  const kinds={staff:'Сотрудники',resources:'Оборудование',services:'Оборудование для услуги',accounts:'Кассы'};
  const select=(label,id,items)=>`<label>${label}<select id="${id}">${items.map(([value,text])=>`<option value="${svcEscape(value)}">${svcEscape(text)}</option>`).join('')}</select></label>`;
  const field=(label,value='',id='sdTitle')=>`<label>${label}<input id="${id}" maxlength="150" required value="${svcEscape(value)}"></label>`;
  const value=id=>svcEl(id).value;
  const services=svcState.data.services.filter(s=>s.active&&(s.linked||s.yclients_id==null));
  let kind, rows, current;
  function edit() {
   const id=Number(value('sdRow'));
   current=rows.find(row=>Number(row.id)===id);
   let html='';
   if(kind==='staff') {
    html=field('ФИО сотрудника',current?.name)+field('Специализация',current?.specialization,'sdPosition').replace('required','')+
     `<label><input id="sdActive" type="checkbox" ${current?.fired?'':'checked'}> Работает</label>`;
   } else if(kind==='resources') {
    html=field('Группа оборудования',current?.title)+select('Аппарат','sdInstance', [['','Добавить аппарат'],...(current?.instances||[]).map(i=>[i.id,i.title])])+field('Название аппарата','','sdInstanceTitle');
   } else if(kind==='accounts') {
    html=field('Название кассы',current?.title)+select('Способ оплаты','sdType',[['cash','Наличные'],['cashless','Безналичная оплата']]);
   } else if(current) {
    const key=Number(current.yclients_id)||-Number(current.id);
    const assigned=data.services.find(s=>Number(s.id)===key)?.resources?.map(Number)||[];
    html=data.resources.length?data.resources.map(group=>`<label><input type="checkbox" name="sdGroup" value="${Number(group.id)}" ${assigned.includes(Number(group.id))?'checked':''}> ${svcEscape(group.title)}</label>`).join(''):'Сначала добавьте оборудование.';
   } else html='Сначала создайте услугу.';
   svcEl('sdFields').innerHTML=html;
   if(kind==='accounts'&&current){svcEl('sdType').value=current.type_slug;svcEl('sdType').disabled=true;}
   if(kind==='resources') {
    const update=()=>{
     const instance=current?.instances.find(i=>Number(i.id)===Number(value('sdInstance')));
     svcEl('sdInstanceTitle').value=instance?.title||'';
     svcEl('sdInstanceTitle').required=!!instance||!current;
    };
    svcEl('sdInstance').onchange=update;
    update();
   }
   svcEl('svcSave').disabled=kind==='services'&&(!current||!data.resources.length);
  }
  function changeKind() {
   kind=value('sdKind');
   rows=kind==='services'?services:data[kind];
   const options=rows.map(row=>[row.id,row.name||row.title]);
   if(kind!=='services')options.unshift(['','Добавить']);
   svcEl('sdRows').innerHTML=select('Выберите запись','sdRow',options);
   svcEl('sdRow').onchange=edit;
   edit();
  }
  svcEl('svcSave').disabled=false;
  svcModal('Справочники журнала',select('Раздел','sdKind',Object.entries(kinds))+
   '<div id="sdRows" class="svc-form"></div><div id="sdFields" class="svc-form"></div>',()=>{
    const body={id:current?.id};
    if(kind==='staff')Object.assign(body,{name:value('sdTitle'),specialization:value('sdPosition'),active:svcEl('sdActive').checked});
    if(kind==='accounts')Object.assign(body,{title:value('sdTitle'),type_slug:value('sdType')});
    if(kind==='resources')Object.assign(body,{title:value('sdTitle'),instanceId:Number(value('sdInstance'))||null,instanceTitle:value('sdInstanceTitle')});
    if(kind==='services')Object.assign(body,{catalogId:current.id,resources:[...svcEl('sdFields').querySelectorAll('input:checked')].map(i=>Number(i.value))});
    return api('POST','/api/journal-directories/'+kind,body);
  });
  svcEl('sdKind').onchange=changeKind;
  changeKind();
 } catch(e){svcEl('svcStatus').textContent=e.message;}
}
function svcPlural(n,one,few,many){const x=Math.abs(Number(n))%100,y=x%10;return x>10&&x<20?many:y>1&&y<5?few:y===1?one:many;}
function svcStaffId(a){return Number(a?.staffMemberId??a?.staff_member_id??a?.staffId??a?.staff_id??0);}
function svcAssignmentRows(s){
 const known=new Map((svcState.data.staffMembers||[]).map(x=>[Number(x.id),x]));
 return (Array.isArray(s?.assignments)?s.assignments:[]).map(a=>({...a,staffMemberId:svcStaffId(a),_unresolved:!known.has(svcStaffId(a))}));
}
function svcStaffOptions(selected){return '<option value="">Выберите специалиста</option>'+(svcState.data.staffMembers||[]).filter(x=>x.is_active!==false).map(x=>`<option value="${Number(x.id)}" ${Number(selected)===Number(x.id)?'selected':''}>${svcEscape(x.name||x.title||`Специалист #${Number(x.id)}`)}</option>`).join('');}
function svcAssignmentHtml(s){
 const rows=svcAssignmentRows(s);
 const rowHtml=(a,i)=>{const staff=(svcState.data.staffMembers||[]).find(x=>Number(x.id)===Number(a.staffMemberId));const name=staff?.name||`Недоступный специалист #${a.staffMemberId}`;const pInherit=a.priceMin==null,dInherit=a.duration==null;const pMin=a.priceMin==null?(s?.price_min??''):Number(a.priceMin),pMax=a.priceMax==null?(a.priceMin==null?(s?.price_max??''): ''):Number(a.priceMax),dur=a.duration==null?(s?.duration==null?'':Number(s.duration)):Number(a.duration);const effectiveMin=pInherit?(s?.price_min??null):a.priceMin,effectiveMax=pInherit?(s?.price_max??null):(a.priceMax??a.priceMin),effectiveDuration=dInherit?(Number(s?.duration)||null):a.duration;return `<div class="svc-staff-row${a._unresolved?' svc-staff-unresolved':''}${staff&&staff.is_active===false?' svc-staff-inactive':''}" data-staff-row="${i}" data-staff-id="${Number(a.staffMemberId)||''}"><div class="svc-staff-name"><strong>${svcEscape(name)}</strong>${a._unresolved?'<small>Связь недоступна в списке сотрудников</small>':''}${staff&&staff.is_active===false?'<small>Специалист неактивен — удалите назначение</small>':''}</div><div class="svc-staff-values"><label>Цена от<input type="number" min="0" step="0.01" data-staff-price-min="${i}" value="${pMin}" ${pInherit?'disabled':''}></label><label>Цена до<input type="number" min="0" step="0.01" data-staff-price-max="${i}" value="${pMax}" ${pInherit?'disabled':''}></label><label>Длительность, мин<input type="number" min="1" max="1440" data-staff-duration="${i}" value="${dur}" ${dInherit?'disabled':''}></label></div><div class="svc-staff-effective" data-staff-effective="${i}">Для специалиста: ${effectiveMin==null?'Цена не задана':svcEscape(Number(effectiveMin).toLocaleString('ru-RU'))+' ₽'+(effectiveMax!=null&&Number(effectiveMax)!==Number(effectiveMin)?' — '+svcEscape(Number(effectiveMax).toLocaleString('ru-RU'))+' ₽':'')} · ${Number(effectiveDuration)||'—'} мин</div><div class="svc-staff-flags"><label><input type="checkbox" data-staff-price-inherit="${i}" ${pInherit?'checked':''}> Цена как у услуги</label><label><input type="checkbox" data-staff-duration-inherit="${i}" ${dInherit?'checked':''}> Длительность как у услуги</label></div><button type="button" class="btn btn-sec svc-remove-staff" data-remove-staff="${i}" aria-label="Удалить назначение">Удалить</button></div>`;};
 return `<section class="svc-staff-editor"><div class="svc-staff-heading"><h3>Специалисты, оказывающие услугу</h3><span class="svc-note">Включите «как у услуги», чтобы использовать базовые значения.</span></div><div id="svcStaffRows">${rows.map(rowHtml).join('')}</div><div class="svc-staff-add"><select id="svcStaffAdd" aria-label="Добавить специалиста">${svcStaffOptions('')}</select><button type="button" class="btn btn-sec" id="svcAddStaff">Добавить специалиста</button></div>${s?.assignmentsUnresolved?'<div class="svc-warning"><strong>Есть назначения, которых нет среди сотрудников салона.</strong><br>Неизвестные связи нельзя сохранить повторно. Для их удаления и замены текущим списком включите подтверждение ниже.</div><label class="svc-check svc-replace-unresolved"><input id="svcReplaceUnresolved" type="checkbox"> Подтвердить замену неизвестных назначений</label>':''}<p class="svc-note">Цена и длительность наследуются независимо. Изменение настроек не меняет существующие визиты.</p></section>`;
}
function svcBindAssignments(s){
 const rows=svcAssignmentRows(s);const root=svcEl('svcModalBody');
 const updateEffective=()=>{const baseMin=svcEl('svcMin')?.value===''?null:Number(svcEl('svcMin')?.value),baseMax=svcEl('svcMax')?.value===''?null:Number(svcEl('svcMax')?.value),baseDuration=Number(svcEl('svcDuration')?.value)||null;root.querySelectorAll('[data-staff-row]').forEach(row=>{const i=Number(row.dataset.staffRow),pInherit=row.querySelector(`[data-staff-price-inherit="${i}"]`)?.checked!==false,dInherit=row.querySelector(`[data-staff-duration-inherit="${i}"]`)?.checked!==false,min=row.querySelector(`[data-staff-price-min="${i}"]`)?.value,max=row.querySelector(`[data-staff-price-max="${i}"]`)?.value,dur=row.querySelector(`[data-staff-duration="${i}"]`)?.value;const effectiveMin=pInherit?baseMin:(min===''?null:Number(min)),effectiveMax=pInherit?baseMax:(max===''?effectiveMin:Number(max)),effectiveDuration=dInherit?baseDuration:Number(dur);if(pInherit){row.querySelector(`[data-staff-price-min="${i}"]`).value=baseMin??'';row.querySelector(`[data-staff-price-max="${i}"]`).value=baseMax??'';}if(dInherit)row.querySelector(`[data-staff-duration="${i}"]`).value=baseDuration??'';const out=row.querySelector(`[data-staff-effective="${i}"]`);if(out)out.textContent=`Для специалиста: ${effectiveMin==null?'Цена не задана':Number(effectiveMin).toLocaleString('ru-RU')+' ₽'}${effectiveMax!=null&&Number(effectiveMax)!==Number(effectiveMin)?' — '+Number(effectiveMax).toLocaleString('ru-RU')+' ₽':''} · ${effectiveDuration||'—'} мин`;});};
 root.querySelectorAll('[data-staff-price-inherit]').forEach(el=>el.onchange=()=>{const i=Number(el.dataset.staffPriceInherit);const min=root.querySelector(`[data-staff-price-min="${i}"]`),max=root.querySelector(`[data-staff-price-max="${i}"]`);if(!el.checked){if(min.value==='')min.value=svcEl('svcMin')?.value||'';if(max.value==='')max.value=svcEl('svcMax')?.value||'';}min.disabled=el.checked;max.disabled=el.checked;updateEffective();});
 root.querySelectorAll('[data-staff-duration-inherit]').forEach(el=>el.onchange=()=>{const i=Number(el.dataset.staffDurationInherit),input=root.querySelector(`[data-staff-duration="${i}"]`);if(!el.checked&&input.value==='')input.value=svcEl('svcDuration')?.value||'';input.disabled=el.checked;updateEffective();});
 root.querySelectorAll('[data-staff-price-min],[data-staff-price-max],[data-staff-duration]').forEach(el=>el.oninput=updateEffective);
 ['svcMin','svcMax','svcDuration'].forEach(id=>{const el=svcEl(id);if(el)el.oninput=updateEffective;});
 root.querySelectorAll('[data-remove-staff]').forEach(el=>el.onclick=()=>{el.closest('[data-staff-row]').remove();svcState.formDirty=true;});
 updateEffective();
 const add=svcEl('svcAddStaff');if(add)add.onclick=()=>{const id=Number(svcEl('svcStaffAdd').value);if(!id)return;if([...root.querySelectorAll('[data-staff-row]')].some(x=>Number(x.dataset.staffId)===id))return;const indexes=[...root.querySelectorAll('[data-staff-row]')].map(x=>Number(x.dataset.staffRow));const idx=indexes.length?Math.max(...indexes)+1:0;const wrap=document.createElement('div');wrap.innerHTML=`${svcAssignmentHtml({...s,assignments:[...rows,{staffMemberId:id,priceMin:null,priceMax:null,duration:null}]})}`;const newRow=wrap.querySelectorAll('[data-staff-row]')[rows.length];newRow.dataset.staffRow=String(idx);newRow.querySelectorAll('[data-staff-price-min]').forEach(x=>x.dataset.staffPriceMin=String(idx));newRow.querySelectorAll('[data-staff-price-max]').forEach(x=>x.dataset.staffPriceMax=String(idx));newRow.querySelectorAll('[data-staff-duration]').forEach(x=>x.dataset.staffDuration=String(idx));newRow.querySelectorAll('[data-staff-price-inherit]').forEach(x=>x.dataset.staffPriceInherit=String(idx));newRow.querySelectorAll('[data-staff-duration-inherit]').forEach(x=>x.dataset.staffDurationInherit=String(idx));newRow.querySelectorAll('[data-staff-effective]').forEach(x=>x.dataset.staffEffective=String(idx));newRow.querySelector('[data-remove-staff]').dataset.removeStaff=String(idx);svcEl('svcStaffRows').appendChild(newRow);svcState.formDirty=true;svcBindAssignments(s);svcEl('svcStaffAdd').value='';};
}
function svcCollectAssignments(){return [...svcEl('svcStaffRows').querySelectorAll('[data-staff-row]')].map(row=>{const i=Number(row.dataset.staffRow),pInherit=row.querySelector(`[data-staff-price-inherit="${i}"]`)?.checked!==false,dInherit=row.querySelector(`[data-staff-duration-inherit="${i}"]`)?.checked!==false,min=row.querySelector(`[data-staff-price-min="${i}"]`),max=row.querySelector(`[data-staff-price-max="${i}"]`),dur=row.querySelector(`[data-staff-duration="${i}"]`);if(!pInherit&&min.value==='')throw new Error('Укажите индивидуальную цену или включите базовую.');if(!dInherit&&dur.value==='')throw new Error('Укажите индивидуальную длительность или включите базовую.');return {staffMemberId:Number(row.dataset.staffId),priceMin:pInherit?null:(min.value===''?null:Number(min.value)),priceMax:pInherit?null:(max.value===''?null:Number(max.value)),duration:dInherit?null:(dur.value===''?null:Number(dur.value))};});}
function svcOptions(selected,excluded=new Set()) {
 return '<option value="">Без категории</option>'+svcState.data.categories.filter(c=>!excluded.has(Number(c.id))).map(c=>`<option value="${Number(c.id)}" ${Number(selected)===Number(c.id)?'selected':''}>${svcEscape(svcCategoryPath(c.id))}</option>`).join('');
}
function svcModal(title,html,save) {
 svcEl('svcSave').disabled=false;svcState.formDirty=false;svcEl('svcModalTitle').textContent=title;svcEl('svcModalBody').innerHTML=html;svcEl('svcError').textContent='';svcEl('svcForm').oninput=()=>{svcState.formDirty=true;};svcEl('svcForm').onchange=()=>{svcState.formDirty=true;};svcEl('svcModal').showModal();
 svcEl('svcForm').onsubmit=async e=>{e.preventDefault();if(svcState.busy)return;svcState.busy=true;svcEl('svcSave').disabled=true;svcEl('svcError').textContent='';
 try{await save();svcState.formDirty=false;svcEl('svcModal').close();await loadServiceCatalog();}catch(e){svcEl('svcError').textContent=e.message;}finally{svcState.busy=false;svcEl('svcSave').disabled=false;}};
}
function svcClose(){if(svcState.busy)return;if(svcState.formDirty&&typeof window!=='undefined'&&typeof window.confirm==='function'&&!window.confirm('Закрыть без сохранения?'))return;svcState.formDirty=false;svcEl('svcModal').close();}
function svcPricePhotosMarkup(data,loading=false){
 if(loading)return '<section class="svc-price-photos"><h3>Картинки прайса</h3><p class="svc-note">Загрузка…</p></section>';
 const photos=Array.isArray(data?.photos)?data.photos:[];
 const inherited=Array.isArray(data?.inheritedPhotos)?data.inheritedPhotos:[];
 const own=photos.length?photos.map((p,i)=>svcPricePhotoMarkup(p,i,photos.length)).join(''):'<p class="svc-note">Собственных картинок пока нет.</p>';
 const inheritedBlock=!photos.length&&inherited.length?`<div class="svc-price-inherited"><strong>Унаследованные картинки${data.inheritedFrom?.title?' из «'+svcEscape(data.inheritedFrom.title)+'»':''}</strong><div class="svc-price-grid">${inherited.map(p=>svcPricePhotoMarkup(p,null,inherited.length,true)).join('')}</div></div>`:'';
 return `<section class="svc-price-photos" data-price-photos="${Number(data?.categoryId||0)}"><h3>Картинки прайса</h3><p class="svc-note">JPEG, PNG или WEBP, до 5 МБ на файл, максимум 10 картинок. При изменении цены проверьте картинки прайса вручную.</p><div class="svc-price-grid">${own}</div>${inheritedBlock}<label class="svc-price-upload">Добавить картинки<input type="file" accept="image/jpeg,image/png,image/webp" multiple data-price-upload></label><p class="svc-error" data-price-error role="alert"></p></section>`;
}
function svcPricePhotoMarkup(photo,index,total,inherited=false){
 const controls=inherited?'':`<div class="svc-price-photo-actions"><button type="button" class="btn btn-sec btn-sm" data-price-move="-1" data-photo-id="${Number(photo.id)}" ${index===0?'disabled':''}>↑</button><button type="button" class="btn btn-sec btn-sm" data-price-move="1" data-photo-id="${Number(photo.id)}" ${index===total-1?'disabled':''}>↓</button><button type="button" class="btn btn-sec btn-sm" data-price-delete="${Number(photo.id)}">Удалить</button></div>`;
 return `<figure class="svc-price-photo${inherited?' svc-price-photo-inherited':''}"><img src="${svcEscape(photo.fileUrl)}" alt="${svcEscape(photo.fileName||'Картинка прайса')}" loading="lazy"><figcaption>${svcEscape(photo.fileName||'Картинка прайса')}${controls}</figcaption></figure>`;
}
async function svcLoadPricePhotos(id){
 const request=++svcState.pricePhotoRequest;const section=svcEl('svcPricePhotos');if(!section||Number(svcState.priceCategoryId)!==Number(id))return;
 try{const data=await svcApi(`/categories/${encodeURIComponent(id)}/price-photos`);if(request!==svcState.pricePhotoRequest||Number(svcState.priceCategoryId)!==Number(id)||!svcEl('svcPricePhotos'))return;svcEl('svcPricePhotos').outerHTML=`<div id="svcPricePhotos">${svcPricePhotosMarkup({...data,categoryId:id})}</div>`;svcBindPricePhotos(id);}
 catch(e){if(request!==svcState.pricePhotoRequest||Number(svcState.priceCategoryId)!==Number(id))return;section.innerHTML=svcPricePhotosMarkup({categoryId:id});const error=section.querySelector('[data-price-error]');if(error)error.textContent=e.message;}
}
function svcBindPricePhotos(id){
 const root=svcEl('svcPricePhotos');if(!root)return;
 const upload=root.querySelector('[data-price-upload]');
 if(upload)upload.onchange=async()=>{if(svcState.priceBusy)return;const files=Array.from(upload.files||[]);if(!files.length)return;const error=root.querySelector('[data-price-error]');error.textContent='';const allowed=new Set(['image/jpeg','image/png','image/webp']);const invalid=files.find(file=>!allowed.has(String(file.type).toLowerCase())||file.size>5*1024*1024);if(invalid){error.textContent=invalid.size>5*1024*1024?'Файл больше 5 МБ.':'Разрешены только JPEG, PNG и WEBP.';upload.value='';return;}svcState.priceBusy=true;upload.disabled=true;let uploaded=false;try{for(const file of files){const fd=new FormData();fd.append('file',file);const r=await fetch(`/api/service-catalog/categories/${encodeURIComponent(id)}/price-photos`,{method:'POST',headers:{Authorization:'Bearer '+(typeof TOKEN!=='undefined'&&TOKEN?TOKEN:localStorage.getItem('lp_tk'))},body:fd});const j=await r.json();if(!r.ok)throw new Error(j.error||'Не удалось загрузить картинку');uploaded=true;}}catch(e){error.textContent=e.message;}finally{upload.value='';svcState.priceBusy=false;upload.disabled=false;}if(uploaded)await svcLoadPricePhotos(id);if(uploaded)svcState.formDirty=true;};
 root.querySelectorAll('[data-price-move]').forEach(button=>button.onclick=async()=>{if(svcState.priceBusy)return;svcState.priceBusy=true;root.querySelectorAll('button').forEach(b=>{b.disabled=true;});try{const photos=await svcApi(`/categories/${encodeURIComponent(id)}/price-photos`);const list=(photos.photos||[]).slice().sort((a,b)=>(a.displayOrder-b.displayOrder)||(a.id-b.id));const i=list.findIndex(p=>Number(p.id)===Number(button.dataset.photoId)),j=i+Number(button.dataset.priceMove);if(i<0||j<0||j>=list.length)return;[list[i],list[j]]=[list[j],list[i]];await svcApi(`/categories/${encodeURIComponent(id)}/price-photos/reorder`,{items:list.map((p,k)=>({id:p.id,displayOrder:k+1}))},'PUT');svcState.formDirty=true;await svcLoadPricePhotos(id);}catch(e){const error=svcEl('svcPricePhotos')?.querySelector('[data-price-error]');if(error)error.textContent=e.message;}finally{svcState.priceBusy=false;if(svcEl('svcPricePhotos')===root)root.querySelectorAll('button').forEach(b=>{b.disabled=false;});}});
 root.querySelectorAll('[data-price-delete]').forEach(button=>button.onclick=async()=>{if(svcState.priceBusy||!confirm('Удалить картинку прайса?'))return;svcState.priceBusy=true;root.querySelectorAll('button').forEach(b=>{b.disabled=true;});try{await svcApi(`/categories/${encodeURIComponent(id)}/price-photos/${encodeURIComponent(button.dataset.priceDelete)}`,undefined,'DELETE');svcState.formDirty=true;await svcLoadPricePhotos(id);}catch(e){const error=svcEl('svcPricePhotos')?.querySelector('[data-price-error]');if(error)error.textContent=e.message;}finally{svcState.priceBusy=false;if(svcEl('svcPricePhotos')===root)root.querySelectorAll('button').forEach(b=>{b.disabled=false;});}});
}
function svcEditCategory(id) {
 const category=svcState.data.categories.find(c=>Number(c.id)===id);
 svcState.priceCategoryId=id?Number(id):null;
 const photoBlock=id?'<div id="svcPricePhotos">'+svcPricePhotosMarkup({categoryId:id},true)+'</div>':'';
 svcModal(id?'Изменить категорию':'Новая категория',`<label>Название<input id="svcTitle" required maxlength="200" value="${svcEscape(category?.title||'')}"></label><label>Родительская категория<select id="svcParent">${svcOptions(category?.parent_id??svcState.category,id?svcDescendants(id):new Set())}</select></label>${photoBlock}`,()=>svcApi('/categories'+(id?'/'+id:''),{title:svcEl('svcTitle').value,parentId:svcEl('svcParent').value||null},id?'PUT':'POST'));
 if(id)svcLoadPricePhotos(id);
}
function svcEditService(id) {
 const s=svcState.data.services.find(s=>Number(s.id)===id);
 const assignmentHtml=svcAssignmentHtml(s||{});
 svcModal(id?'Изменить услугу':'Новая услуга',`<label>Название<input id="svcTitle" required maxlength="200" value="${svcEscape(s?.title||'')}"></label><label>Категория<select id="svcParent">${svcOptions(s?.category_id??svcState.category)}</select></label><div class="svc-form-row"><label>Базовая длительность, мин<input id="svcDuration" type="number" min="1" max="1440" required value="${s?(Number(s.duration)>0?Number(s.duration):''):30}"></label><label>Базовая цена от, ₽<input id="svcMin" type="number" min="0" step="0.01" value="${s?.price_min==null?'':Number(s.price_min)}"></label><label>Базовая цена до, ₽<input id="svcMax" type="number" min="0" step="0.01" value="${s?.price_max==null?'':Number(s.price_max)}"></label></div><p class="svc-note">После изменения цены проверьте картинки прайса в настройках соответствующей категории.</p><label>Связь с экономикой<select id="svcEconomics"><option value="">Не связана</option>${svcState.data.services.filter(x=>x.linked).map(x=>`<option value="${Number(x.yclients_id)}" ${Number(s?.economics_yc_id)===Number(x.yclients_id)?'selected':''}>${svcEscape(x.title)}</option>`).join('')}</select></label><label class="svc-check"><input id="svcActive" type="checkbox" ${s?.active===false?'':'checked'}> Услуга активна</label><p class="svc-note">Для записи назначьте услугу специалисту.</p>${assignmentHtml}`,()=>{const assignments=svcCollectAssignments();for(const a of assignments){if(a.priceMax!==null&&a.priceMax<a.priceMin)throw new Error('Цена «до» не может быть меньше цены «от».');if(a.duration!==null&&(!Number.isInteger(a.duration)||a.duration<1||a.duration>1440))throw new Error('Длительность специалиста — от 1 до 1440 минут.');const member=(svcState.data.staffMembers||[]).find(x=>Number(x.id)===a.staffMemberId);if(member?.is_active===false)throw new Error('Удалите неактивного специалиста из назначений.');}return svcApi('/services'+(id?'/'+id:''),{title:svcEl('svcTitle').value,categoryId:svcEl('svcParent').value||null,duration:Number(svcEl('svcDuration').value),priceMin:svcEl('svcMin').value,priceMax:svcEl('svcMax').value,active:svcEl('svcActive').checked,economicsId:svcEl('svcEconomics').value||null,assignments,version:id?s.version:undefined,replaceUnresolvedAssignments:!!svcEl('svcReplaceUnresolved')?.checked},id?'PUT':'POST')});
 svcBindAssignments(s||{});
}
async function svcEconomics(id) {
 const service=svcState.data.services.find(s=>Number(s.id)===id);if(!service?.economics_yc_id)return;
 // Wait for the report before opening the detail: its loader clears the detail.
 navTo('economics');await ecoLoadServices();if(location.hash.split('?')[0]!=='#economics'||!_eco.report)return;
 if (!_eco.report.services.some(s=>Number(s.key)===Number(service.economics_yc_id))) {
  svcEl('ecoDetail').innerHTML='<div class="card"><h3>'+svcEscape(service.title)+'</h3><p>В выбранном периоде нет состоявшихся визитов по связанной услуге. Выберите другой период в разделе «Экономика».</p></div>';
 } else await ecoOpenService(Number(service.economics_yc_id));
 svcEl('ecoDetail').scrollIntoView({behavior:'smooth',block:'start'});
}
svcEl('svcModal').addEventListener('cancel',e=>{e.preventDefault();svcClose();});
