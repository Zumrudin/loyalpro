// ── PAGE-LEVEL STATE ──
// dashRange, rCh, bfCh, lvlCh → js/pages/dashboard.js
// cPage_, cSortCol, cSortDir, bonusTarget → js/pages/clients.js
let lsData = {}, ycSvcs = [];
const LVL_L = {bronze:'🥉 Бронза',silver:'🥈 Серебро',gold:'🥇 Золото',platinum:'💎 Платина'};
const LVL_B = {bronze:'bgr',silver:'bb',gold:'bo',platinum:'bg'};

async function startXlsImport() {
  const fileInput = document.getElementById('xlsFile');
  const btn       = document.getElementById('xlsImportBtn');
  const progress  = document.getElementById('xlsImportProgress');
  const result    = document.getElementById('xlsImportResult');

  if (!fileInput.files.length) { notify('Выберите XLS файл', 'err'); return; }

  const file = fileInput.files[0];
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner"></span> Обработка...';
  progress.textContent = `Загружаем ${file.name}...`;
  result.style.display = 'none';

  try {
    // Читаем файл как бинарные данные и отправляем напрямую
    const arrayBuffer = await file.arrayBuffer();

    const resp = await fetch('/api/import/csv-transactions', {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + localStorage.getItem('lp_tk'),
        'Content-Type': 'application/octet-stream',
        'X-Filename': encodeURIComponent(file.name),
      },
      body: arrayBuffer,
    });
    const data = await resp.json();

    if (data.ok) {
      result.style.display = 'block';
      result.style.background = '#f0fdf4';
      result.style.color = '#166534';
      result.innerHTML = `
        ✅ <strong>Файл импортирован!</strong><br>
        Строк в файле: <strong>${data.totalRows}</strong> ·
        Загружено: <strong>${data.imported}</strong> ·
        Пропущено (дубли/не найден клиент): <strong>${data.skipped}</strong> ·
        Ошибок: <strong>${data.errors}</strong>
      `;
      notify(`Импортировано ${data.imported} транзакций из ${file.name}`, 'ok');
      fileInput.value = '';
    } else {
      throw new Error(data.error || 'Ошибка импорта');
    }
  } catch(e) {
    result.style.display = 'block';
    result.style.background = '#fef2f2';
    result.style.color = 'var(--danger)';
    result.innerHTML = `❌ Ошибка: ${e.message}`;
    notify('Ошибка импорта: ' + e.message, 'err');
  } finally {
    btn.disabled = false;
    btn.innerHTML = '📊 Импортировать CSV';
    progress.textContent = '';
  }
}

// doLogout, launchApp, showLogin, navStg → js/core/nav.js + js/core/auth.js

// setPeriod, buildRevChart, buildRecentTx, buildTopSvc → js/pages/dashboard.js

// cPage…quickB, openCD, doSyncCard, loadCardTxns → js/pages/clients.js

// loadSegments…segExport → js/pages/segments.js
// loadRecords, renderRecordsPager, setDefDates, formatVisitDate → js/pages/records.js
// loadLs…previewTemplateSettings → js/pages/settings.js

// ── SETTINGS ──
async function loadSettings() {
  try {
    const salon=await api('GET','/api/salon');
    const s=(id,v)=>{const e=document.getElementById(id);if(e)e.value=v||'';};
    s('st-name',salon.name); s('st-city',salon.city);
    const tz=document.getElementById('st-tz'); if(tz)tz.value=salon.timezone||'Europe/Moscow';
    loadLs();
    loadTemplateSettings();
  } catch(e){notify(e.message,'err');}
}
async function saveSalon() {
  try {
    await api('PUT','/api/salon',{
      name:                 document.getElementById('st-name')?.value,
      city:                 document.getElementById('st-city')?.value,
      timezone:             document.getElementById('st-tz')?.value,
    });
    notify('Сохранено!','ok');
  } catch(e){notify(e.message,'err');}
}
function openModal(id){document.getElementById(id).classList.add('open');}
function closeModal(id){document.getElementById(id).classList.remove('open');}
// notify, showLbar → js/core/utils.js
function avc(n=''){const c=['#3b82f6','#8b5cf6','#ec4899','#f59e0b','#10b981','#06b6d4','#ef4444','#84cc16'];return c[(n||'').charCodeAt(0)%c.length];}
function avi(n='?'){return(n||'?').split(' ').slice(0,2).map(w=>w[0]||'').join('').toUpperCase();}
function timeSince(d){const s=Math.floor((Date.now()-new Date(d))/1000);if(s<60)return s+'с';if(s<3600)return Math.floor(s/60)+'м';if(s<86400)return Math.floor(s/3600)+'ч';return Math.floor(s/86400)+'д';}
const _dbc={};
function dbc(fn,ms){return function(...a){clearTimeout(_dbc[fn]);_dbc[fn]=setTimeout(()=>fn(...a),ms);};}

// loadStaffAnalytics…saExportPDF → js/pages/staff.js

// loadHomeCare…hcOpenPrintWindow → js/pages/home-care.js

// loadUsers, renderUsers, usersShowModal, etc. → js/pages/users.js

// ══════════════════════════════════════════════════════════════
// ── VISUAL ENHANCEMENTS ──────────────────────────────────────
// ══════════════════════════════════════════════════════════════

// initDarkMode, toggleDarkMode, updateDmLabel → js/core/theme.js
// animateCount, cascadeCards → js/core/utils.js

// buildLvlDash, showDashSkeleton → js/pages/dashboard.js

// nav → js/core/nav.js

// ── Confetti ──────────────────────────────────────────────────
function fireConfetti() {
  if (typeof confetti !== 'function') return;
  confetti({
    particleCount: 90,
    spread: 75,
    origin: { y: 0.55 },
    colors: ['#00c896','#0080ff','#f59e0b','#ec4899','#8b5cf6'],
    startVelocity: 30,
    gravity: 0.9,
    ticks: 200,
    scalar: 0.9,
  });
}

// ── 3D Hover on stat cards ────────────────────────────────────
(function setup3DHover(){
  let currentCard = null;

  function attachTilt(card) {
    if (card._tiltBound) return;
    card._tiltBound = true;

    card.addEventListener('mousemove', function(e) {
      const r = card.getBoundingClientRect();
      const x = ((e.clientX - r.left) / r.width  - 0.5) * 14;
      const y = ((e.clientY - r.top)  / r.height - 0.5) * 14;
      card.style.transition = 'transform .08s ease, box-shadow .15s';
      card.style.transform = `perspective(600px) rotateY(${x}deg) rotateX(${-y}deg) translateY(-4px) scale(1.02)`;
      card.style.boxShadow = '0 12px 32px rgba(0,0,0,.14)';
    });

    card.addEventListener('mouseleave', function() {
      card.style.transition = 'transform .35s cubic-bezier(.22,.68,0,1.2), box-shadow .25s';
      card.style.transform = '';
      card.style.boxShadow = '';
    });
  }

  // Attach to all current .sc cards and observe new ones
  function attachAll() {
    document.querySelectorAll('.sc').forEach(attachTilt);
  }

  attachAll();

  // Re-attach when dashboard re-renders cards
  const obs = new MutationObserver(attachAll);
  obs.observe(document.body, { childList: true, subtree: true });
})();

// loadDashboard → js/pages/dashboard.js

// submitBonus → js/pages/clients.js
