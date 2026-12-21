// ── AUTH ───────────────────────────────────────────────────────

let ME = null;

// ── AUTH TAB SWITCH ──
function switchAuthTab(tab) {
  document.getElementById('formLogin').style.display    = tab === 'login'    ? 'block' : 'none';
  document.getElementById('formRegister').style.display = tab === 'register' ? 'block' : 'none';
  document.getElementById('tabLoginBtn').classList.toggle('active', tab === 'login');
  document.getElementById('tabRegBtn').classList.toggle('active',   tab === 'register');
}

// ── LOGIN ──
async function doLogin() {
  const email = document.getElementById('lEmail').value.trim();
  const password = document.getElementById('lPass').value;
  const errEl = document.getElementById('loginErr');
  const btn = document.getElementById('loginBtn');
  errEl.style.display = 'none';
  btn.disabled = true; btn.innerHTML = '<span class="spinner"></span> Входим...';
  try {
    const d = await api('POST', '/api/auth/login', { email, password });
    TOKEN = d.token; ME = d.user;
    localStorage.setItem('lp_tk', TOKEN);
    launchApp();
  } catch(e) {
    errEl.textContent = e.message; errEl.style.display = 'block';
  } finally { btn.disabled = false; btn.textContent = 'Войти в личный кабинет'; }
}

// ── REGISTER ──
async function doRegister() {
  const salonName = document.getElementById('rSalon').value.trim();
  const city      = document.getElementById('rCity').value.trim();
  const email     = document.getElementById('rEmail').value.trim();
  const password  = document.getElementById('rPass').value;
  const invitation = document.getElementById('rInvitation').value.trim();
  const errEl = document.getElementById('regErr');
  const btn = document.getElementById('regBtn');
  errEl.style.display = 'none';
  if (!salonName || !email || !password) { errEl.textContent = 'Заполните все обязательные поля'; errEl.style.display = 'block'; return; }
  if (password.length < 8) { errEl.textContent = 'Пароль минимум 8 символов'; errEl.style.display = 'block'; return; }
  btn.disabled = true; btn.innerHTML = '<span class="spinner"></span>';
  try {
    const d = await api('POST', '/api/auth/register', { salonName, city, email, password, invitation });
    TOKEN = d.token; ME = d.user;
    localStorage.setItem('lp_tk', TOKEN);
    launchApp();
  } catch(e) {
    errEl.textContent = e.message; errEl.style.display = 'block';
  } finally { btn.disabled = false; btn.textContent = 'Создать аккаунт'; }
}

// ── LOGOUT ──
async function doLogout() {
  if (typeof finPaymentBeforeNavigate === 'function' && !finPaymentBeforeNavigate('logout')) return;
  try { await api('POST', '/api/auth/logout'); } catch {}
  localStorage.removeItem('lp_tk');
  location.reload();
}

// ── CHANGE PASSWORD ──
async function doChangePw() {
  const cur = document.getElementById('cpCur').value;
  const np = document.getElementById('cpNew').value;
  const np2 = document.getElementById('cpNew2').value;
  const err = document.getElementById('cpErr');
  const btn = document.getElementById('cpBtn');
  err.style.display = 'none';
  if (!cur) { err.textContent = 'Укажите текущий пароль'; err.style.display = 'block'; return; }
  if (np !== np2) { err.textContent = 'Пароли не совпадают'; err.style.display = 'block'; return; }
  if (np.length < 6) { err.textContent = 'Пароль минимум 6 символов'; err.style.display = 'block'; return; }
  btn.disabled = true; btn.innerHTML = '<span class="spinner"></span>';
  try {
    await api('POST', '/api/auth/change-password', { current_password: cur, new_password: np });
    document.getElementById('changePwScreen').style.display = 'none';
    document.getElementById('app').style.display = 'flex';
    // Диспатч по роли — для specialist главного дашборда нет (403),
    // ему нужен loadStaffDashboard(). Та же логика, что в launchApp.
    if (typeof refreshFinanceAccess === 'function') await refreshFinanceAccess();
    const startPage = applyRoleNav(ME.role);
    document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
    document.getElementById('page-' + startPage)?.classList.add('active');
    if (startPage === 'dashboard') { loadDashboard(); loadLs(); }
    else if (startPage === 'staff-dashboard') { loadStaffDashboard(); }
    else if (startPage === 'home-care') { loadHomeCare(); }
    else if (startPage === 'workday') { loadWorkday(); }
    else { loadDashboard(); loadLs(); }
  } catch(e) {
    err.textContent = e.message; err.style.display = 'block';
  } finally { btn.disabled = false; btn.textContent = 'Сохранить пароль и войти'; }
}
