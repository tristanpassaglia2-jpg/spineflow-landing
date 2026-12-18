(() => {
  'use strict';
  const $ = (s, root = document) => root.querySelector(s);
  const app = $('#app');

  /* ── Supabase ── */
  const SB_URL = 'https://atefklvwshuwrmeasrnq.supabase.co';
  const SB_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImF0ZWZrbHZ3c2h1d3JtZWFzcm5xIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODU0MjgxMTQsImV4cCI6MjEwMTAwNDExNH0.R7r_tagPkqAmdxI2JYhkQ_s4Gzt7ZA1Q2QbzvtOi2kI';
  const sb = supabase.createClient(SB_URL, SB_KEY);
  // Llegó desde el mail de "¿Olvidaste tu contraseña?": se elige la nueva adentro de la app
  let RECOVERY_LINK = /type=recovery/.test(location.hash) || /type=recovery/.test(location.search);

  /* ── Local cache (dark mode + offline fallback) ── */
  const store = {
    get(key, fallback) { try { const v = localStorage.getItem(`sf9_${key}`); return v === null ? fallback : JSON.parse(v); } catch { return fallback; } },
    set(key, value) { localStorage.setItem(`sf9_${key}`, JSON.stringify(value)); }
  };

  /* ── Dispositivo: máx 2 por cuenta ── */
  const MAX_DEVICES = 2;
  function getDeviceId() {
    let id = store.get('device_id', null);
    if (!id) { id = crypto.randomUUID(); store.set('device_id', id); }
    return id;
  }
  function getDeviceName() {
    const ua = navigator.userAgent;
    if (/iPhone|iPad/.test(ua)) return 'iPhone/iPad';
    if (/Android/.test(ua)) return 'Android';
    if (/Windows/.test(ua)) return 'PC Windows';
    if (/Mac/.test(ua)) return 'Mac';
    return 'Navegador';
  }
  async function checkDeviceLimit(userId) {
    const deviceId = getDeviceId();
    // Registrar/actualizar este dispositivo
    await sb.from('user_devices').upsert({
      user_id: userId, device_id: deviceId,
      device_name: getDeviceName(), last_seen_at: new Date().toISOString()
    }, { onConflict: 'user_id,device_id' });
    // Contar dispositivos activos (vistos en los últimos 30 días)
    const since = new Date(Date.now() - 30*24*60*60*1000).toISOString();
    const { data } = await sb.from('user_devices')
      .select('device_id, device_name, last_seen_at')
      .eq('user_id', userId)
      .gte('last_seen_at', since)
      .order('last_seen_at', { ascending: false });
    if (data && data.length > MAX_DEVICES) {
      const mine = data.find(d => d.device_id === deviceId);
      const isAllowed = data.slice(0, MAX_DEVICES).some(d => d.device_id === deviceId);
      if (!isAllowed) return false; // este dispositivo es el 3°+
    }
    return true;
  }

  /* ── State ── */
  const state = {
    user: null, displayName: '', exercises: {}, regions: [], sequences: {}, programs: {}, view: 'landing',
    currentRegion: null, currentPath: null, currentZone: null, painLog: {}, currentExercise: null, currentWeek: null, currentSession: null, sessionQueue: [], sessionIndex: 0, phase: 0,
    premium: false, trialPathologies: [], dark: store.get('dark', false),
    favorites: [], history: [], completedSessions: [],
    scores: { eva: 3, odi: 18, ndi: 14 },
    player: null, seconds: 30, authView: 'login', scoreTimer: null, voiceOn: true, loopTimer: null
  };
  /* ── Onboarding: patología default por zona ── */
  const ONBOARDING_DEFAULTS = {
    cervical: 'cervicalgia_espasmo',
    dorsal: 'dorsalgia',
    lumbar: 'lumbalgia',
    '+60': 'plus60_fuerza'
  };
  // Si el usuario activó una patología por QR médico, llevarlo directo a ella
  // Patología que llega en la dirección desde activar.html (/app?path=pubalgia)
  function prescribedFromUrl() {
    try { return new URLSearchParams(location.search).get('path') || null; } catch { return null; }
  }
  function trialRedirect() {
    const fromUrl = prescribedFromUrl();
    let pathId = null;
    if (fromUrl && (state.premium || (state.trialPathologies || []).includes(fromUrl))) pathId = fromUrl;
    // Sin ?path en la dirección: solo la abre si todavía no empezó nada (si ya empezó, entra a Mi última sesión)
    if (!pathId && state.trialPathologies && state.trialPathologies.length > 0 && !store.get('lastPath', null) && !state.completedSessions.length) pathId = state.trialPathologies[0];
    if (!pathId) return false;
    // Encontrar la región de esta patología
    for (const region of (state.regions || [])) {
      if ((region.pathologies || []).some(p => p.id === pathId)) {
        state.currentRegion = region.id;
        state.currentPath = pathId;
        state.view = 'pathology';
        store.set('onboardingDone', true);
        if (fromUrl) { try { history.replaceState(null, '', location.pathname); } catch {} }
        return true;
      }
    }
    return false;
  }
  // Si quedó un código del QR sin canjear (el paciente entró por la app en vez de por /login), mandarlo a canjearlo
  // El QR llega como /app?code=SF-XXXX (o /activar?code=… que reenvía acá). Se guarda hasta que la persona entre.
  function captureQrCode() {
    try {
      const q = new URLSearchParams(location.search);
      const c = (q.get('code') || '').trim().toUpperCase();
      if (!/^SF-[A-Z0-9]{4}$/.test(c)) return;
      localStorage.setItem('sf_pending_code', c);
      q.delete('code');
      const rest = q.toString();
      history.replaceState(null, '', location.pathname + (rest ? '?' + rest : '') + location.hash);
    } catch {}
  }
  function pendingCode() { try { return localStorage.getItem('sf_pending_code') || null; } catch { return null; } }
  // Ya con la cuenta abierta: canjea el código y abre el programa que regaló el médico. Devuelve true si lo abrió.
  // Un solo canje a la vez (al crear la cuenta se disparan dos avisos de "entró" casi juntos)
  let redeemInFlight = null;
  function redeemPending() {
    if (!redeemInFlight) redeemInFlight = redeemPendingNow().finally(() => { redeemInFlight = null; });
    return redeemInFlight;
  }
  async function redeemPendingNow() {
    const code = pendingCode();
    if (!code || !state.user) return false;
    const { data, error } = await sb.rpc('redeem_invite_code', { p_code: code });
    if (error) {
      const m = error.message || '';
      if (/fetch|network/i.test(m)) return false; // sin internet: se reintenta la próxima vez
      try { localStorage.removeItem('sf_pending_code'); } catch {}
      if (/usado/i.test(m)) toast('Ese QR ya se usó. Si es tuyo, tu programa ya está en tu cuenta.');
      else if (/expir/i.test(m)) toast('El QR venció (dura 7 días). Pedile uno nuevo a tu médico.');
      else toast('No pudimos activar el QR: ' + m);
      return false;
    }
    try { localStorage.removeItem('sf_pending_code'); } catch {}
    await loadUserData();
    const pid = data && data.pathology;
    if (pid && pathById(pid)) {
      store.set('onboardingDone', true);
      store.set('openedPath', pid);
      Object.assign(state, { currentPath: pid, currentRegion: regionOfPath(pid), currentZone: zoneOfPath(pid), view: 'pathology' });
      toast(`🎁 Programa activado: ${data.duration_days || 28} días gratis`);
      return true;
    }
    return false;
  }

  /* ══════════════════════════════════════
     COMPARTÍ SPINEFLOW (boca a boca por WhatsApp)
     El paciente manda un mensaje listo con un link a spineflow.org
     con su zona ya marcada: https://spineflow.org/?zona=lumbar&p=lumbalgia
     El amigo entra, crea su cuenta y cae directo en ese programa,
     donde lo gratis es lo mismo que para cualquiera (nada Premium se regala).
     El mensaje NO nombra a ningún médico.
  ══════════════════════════════════════ */
  const SHARE_BASE = 'https://spineflow.org/';
  const ZONE_PARAM = { cervical: 'cervical', dorsal: 'dorsal', lumbar: 'lumbar', '+60': '60' };
  const ZONE_FROM_PARAM = { cervical: 'cervical', dorsal: 'dorsal', lumbar: 'lumbar', '60': '+60', '+60': '+60' };
  // Cómo se nombra cada patología en el mensaje, en palabras simples ("Estoy haciendo ejercicios para ...")
  const SHARE_NAMES = {
    hernia_cervical: 'una hernia de disco en el cuello',
    occipital: 'el dolor de nuca que sube a la cabeza',
    cervicalgia_espasmo: 'el dolor y la contractura de cuello',
    desfiladero: 'las molestias de cuello que bajan al brazo',
    espasmo_dorsal: 'la contractura de la espalda media',
    escoliosis: 'la escoliosis',
    dorsalgia: 'el dolor de espalda media',
    hernia_lumbar: 'una hernia lumbar con dolor que baja a la pierna',
    lumbalgia: 'el dolor de cintura',
    piramidal: 'el dolor de glúteo que baja a la pierna',
    facetario: 'el dolor de cintura',
    sacroileitis: 'el dolor en la parte baja de la espalda',
    pubalgia: 'la pubalgia',
    postcirugia: 'recuperarme de una cirugía de columna',
    plus60_fuerza: 'ganar fuerza',
    plus60_equilibrio: 'mejorar el equilibrio',
    plus60_core: 'fortalecer la zona media',
    plus60_postura: 'mejorar la postura'
  };
  const SHARE_ZONE_NAMES = { cervical: 'el cuello', dorsal: 'la espalda', lumbar: 'la cintura', '+60': 'mantenerme fuerte y activo' };

  // Lee el link compartido (?p=lumbalgia o ?zona=lumbar) y lo guarda hasta que la persona entre a su cuenta
  // Botones de la portada (spineflow.org): ?crear=1 → crear cuenta, ?entrar=1 → ingresar
  function landingEntry() {
    try {
      const q = new URLSearchParams(location.search);
      const v = q.has('crear') ? 'register' : (q.has('entrar') ? 'login' : '');
      if (!v) return '';
      q.delete('crear'); q.delete('entrar');
      const rest = q.toString();
      history.replaceState(null, '', location.pathname + (rest ? '?' + rest : '') + location.hash);
      return v;
    } catch { return ''; }
  }
  function captureSharedLink() {
    try {
      const q = new URLSearchParams(location.search);
      const p = (q.get('p') || '').trim();
      const z = (q.get('zona') || '').trim();
      if (!p && !z) return;
      const clean = v => /^[a-z0-9_+]{2,40}$/i.test(v) ? v : '';
      localStorage.setItem('sf_shared_link', JSON.stringify({ p: clean(p), z: clean(z), at: Date.now() }));
      q.delete('p'); q.delete('zona');
      const rest = q.toString();
      history.replaceState(null, '', location.pathname + (rest ? '?' + rest : '') + location.hash);
    } catch {}
  }
  // Devuelve { region, path } del link guardado, o null (vence a los 30 días)
  function pendingShared() {
    let data = null;
    try { data = JSON.parse(localStorage.getItem('sf_shared_link') || 'null'); } catch {}
    if (!data || !state.regions.length) return null;
    if (data.at && Date.now() - data.at > 30 * 864e5) { try { localStorage.removeItem('sf_shared_link'); } catch {} return null; }
    let pathId = data.p && pathById(data.p) ? data.p : null;
    if (!pathId) { const zone = ZONE_FROM_PARAM[data.z]; if (zone) pathId = ONBOARDING_DEFAULTS[zone]; }
    if (!pathId) return null;
    const region = state.regions.find(r => (r.pathologies || []).some(p => p.id === pathId));
    return region ? { region, path: pathById(pathId) } : null;
  }
  // Ya con la cuenta abierta: llevarlo al programa del link
  function sharedRedirect() {
    const shared = pendingShared();
    if (!shared) return false;
    try { localStorage.removeItem('sf_shared_link'); } catch {}
    state.currentRegion = shared.region.id;
    state.currentPath = shared.path.id;
    state.view = 'pathology';
    store.set('onboardingDone', true);
    store.set('onboardingZone', shared.region.id);
    return true;
  }
  // Qué patología comparte: la que tiene abierta, la que le indicaron o la de su zona
  function sharePathId() {
    if (state.currentPath && pathById(state.currentPath)) return state.currentPath;
    if (state.trialPathologies && state.trialPathologies.length && pathById(state.trialPathologies[0])) return state.trialPathologies[0];
    return lastProgramId();
  }
  function shareMessage() {
    const pathId = sharePathId();
    let region = null;
    if (pathId) region = state.regions.find(r => (r.pathologies || []).some(p => p.id === pathId)) || null;
    let link = SHARE_BASE, what = 'la columna';
    if (pathId && region) {
      link = SHARE_BASE + '?zona=' + encodeURIComponent(ZONE_PARAM[region.id] || region.id) + '&p=' + encodeURIComponent(pathId);
      what = SHARE_NAMES[pathId] || SHARE_ZONE_NAMES[region.id] || 'la columna';
    }
    return `Estoy haciendo ejercicios con esta app para ${what} y me vienen bien. Probala gratis: ${link}`;
  }
  function openWhatsApp(text) {
    const url = 'https://wa.me/?text=' + encodeURIComponent(text);
    let w = null;
    try { w = window.open(url, '_blank'); } catch {}
    if (w) { try { w.opener = null; } catch {} } else { window.location.href = url; }
  }
  async function copyText(text, textarea) {
    try { await navigator.clipboard.writeText(text); return true; } catch {}
    try { textarea.focus(); textarea.select(); return document.execCommand('copy'); } catch { return false; }
  }
  function openShare() {
    document.querySelector('.share-layer')?.remove();
    const msg = shareMessage();
    const canShare = typeof navigator.share === 'function';
    const layer = document.createElement('div'); layer.className = 'modal-layer share-layer';
    layer.innerHTML = `<div class="modal share-modal" role="dialog" aria-modal="true" aria-labelledby="shareTitle">
      <span class="pill">💬 Compartí SpineFlow</span>
      <h2 id="shareTitle">¿Conocés a alguien con el mismo problema?</h2>
      <p class="muted">Mandale este mensaje. Lo podés cambiar antes de enviarlo.</p>
      <textarea class="share-text" id="shareText" rows="4" aria-label="Mensaje para compartir">${msg.replace(/&/g,'&amp;').replace(/</g,'&lt;')}</textarea>
      <div class="modal-actions">
        <button class="btn btn-whatsapp" data-share-wa>Enviar por WhatsApp</button>
        <div class="share-row">
          <button class="btn btn-light" data-share-copy>Copiar mensaje</button>
          ${canShare ? '<button class="btn btn-light" data-share-other>Otra app</button>' : ''}
        </div>
        <button class="btn btn-ghost" data-share-close>Cerrar</button>
      </div></div>`;
    document.body.append(layer);
    const ta = layer.querySelector('#shareText');
    const current = () => (ta.value || '').trim() || msg;
    layer.querySelector('[data-share-wa]').onclick = () => { openWhatsApp(current()); layer.remove(); };
    layer.querySelector('[data-share-copy]').onclick = async () => { const ok = await copyText(current(), ta); toast(ok ? 'Mensaje copiado. Pegalo donde quieras.' : 'No se pudo copiar. Seleccioná el texto y copialo.'); };
    layer.querySelector('[data-share-other]')?.addEventListener('click', async () => { try { await navigator.share({ text: current() }); layer.remove(); } catch {} });
    layer.querySelector('[data-share-close]').onclick = () => layer.remove();
    layer.addEventListener('click', e => { if (e.target === layer) layer.remove(); });
  }

  const phases = ['Posición inicial', 'Movimiento', 'Pausa', 'Retorno', 'Repetición'];
  // Navegación simple: 3 pestañas (16/12/2026)
  const icons = { dashboard:'⌂', last:'▶', assistant:'💬', account:'☺' };
  const labels = { dashboard:'Inicio', last:'Mi última sesión', assistant:'Tu asistente personal', account:'Mi cuenta' };
  const NAV_OF = { zone:'dashboard', pathology:'dashboard', exercise:'dashboard' };

  /* ══════════════════════════════════════
     INIT
  ══════════════════════════════════════ */
  async function init() {
    document.body.classList.toggle('dark', state.dark);
    captureSharedLink();
    captureQrCode();
    const entrada = landingEntry();
    try {
      const { data: { session } } = await sb.auth.getSession();
      if (session?.user) {
        state.user = session.user;
        await loadUserData();
        await loadPainLog();
        state.view = 'dashboard';
      }
      const [e, r, seq, prg] = await Promise.all([
        fetch('data/exercises.json'),
        fetch('data/regions.json'),
        fetch('data/v11-static-sequences.json').catch(() => null),
        fetch('data/programs.json').catch(() => null)
      ]);
      if (!e.ok || !r.ok) throw new Error('No se pudieron cargar los datos clínicos');
      state.exercises = await e.json(); state.regions = await r.json();
      try { if (seq && seq.ok) state.sequences = await seq.json(); } catch { state.sequences = {}; }
      try { if (prg && prg.ok) { const p = await prg.json(); state.programs = p.programs || {}; } } catch { state.programs = {}; }
      // Programas por fases (post cirugía): cada "semana" es una fase y se muestra así
      for (const pr of Object.values(state.programs)) for (const w of (pr.weeks || [])) w._phase = !!pr.phase_based;
      // Llegó por un link compartido y no tiene cuenta: directo a crear cuenta
      if (!state.user && pendingCode()) { state.view = 'login'; state.authView = entrada || 'register'; }
      else if (!state.user && pendingShared()) { state.view = 'login'; state.authView = 'register'; }
      else if (!state.user && entrada) { state.view = 'login'; state.authView = entrada; }
      // Con cuenta abierta: link compartido o QR primero; si no, Mi última sesión (o Inicio si es nuevo)
      const recovering = !!(RECOVERY_LINK && state.user);
      if (recovering) { state.view = 'login'; state.authView = 'newpass'; }
      const fromQr = (state.user && !recovering) ? await redeemPending() : false;
      if (state.user && !recovering && !fromQr && !(sharedRedirect() || trialRedirect())) state.view = homeView();
      render();
      if ('serviceWorker' in navigator && location.protocol.startsWith('http')) navigator.serviceWorker.register('sw.js').catch(() => {});
    } catch (error) {
      app.innerHTML = `<div class="boot"><span class="boot-mark">!</span><h2>No pudimos iniciar SpineFlow</h2><p>${error.message}. Usá un servidor local o Vercel, no abras el HTML con doble clic.</p></div>`;
    }
    sb.auth.onAuthStateChange((event, session) => {
      if (event === 'PASSWORD_RECOVERY' || (RECOVERY_LINK && event === 'SIGNED_IN' && session?.user)) {
        RECOVERY_LINK = true;
        if (session?.user) state.user = session.user;
        state.view = 'login'; state.authView = 'newpass';
        renderLogin();
        return;
      }
      if (event === 'SIGNED_IN' && session?.user && !state.user) {
        state.user = session.user;
        loadUserData().then(() => loadPainLog()).then(async () => {
          if (await redeemPending()) { render(); return; }
          state.view = 'dashboard';
          if (sharedRedirect() || trialRedirect()) { render(); return; }
          state.view = homeView();
          render();
          toast('¡Bienvenido/a!');
        });
      }
    });
  }

  /* ══════════════════════════════════════
     USER DATA — SYNC CON SUPABASE
  ══════════════════════════════════════ */
  async function loadUserData() {
    try {
      /* ── Chequeo de dispositivos (máx 2) ── */
      const deviceOk = await checkDeviceLimit(state.user.id);
      if (!deviceOk) {
        state.deviceBlocked = true;
        return;
      }
      state.deviceBlocked = false;

      const { data: profile } = await sb.from('profiles').select('favorites, scores, is_premium, display_name, completed_sessions').eq('id', state.user.id).single();
      if (profile) {
        state.favorites = profile.favorites || [];
        state.scores = profile.scores || { eva: 3, odi: 18, ndi: 14 };
        state.premium = profile.is_premium || false;
        state.displayName = profile.display_name || state.user.user_metadata?.display_name || '';
        state.completedSessions = profile.completed_sessions || [];
      }
      /* ── Verificar suscripción MP activa ── */
      if (!state.premium) {
        const { data: sub } = await sb.from('subscriptions').select('status').eq('user_id', state.user.id).order('updated_at', { ascending: false }).limit(1).maybeSingle();
        if (sub && sub.status === 'authorized') state.premium = true;
      }
      /* ── Verificar acceso por QR médico (trial_access): desbloquea SOLO las patologías del código, no toda la app ── */
      /* Se consulta SIEMPRE (también con Premium), para llevar al paciente a la patología que indicó el médico.
         Orden: el código canjeado más reciente primero (antes el orden era al azar). */
      state.isDoctor = false;
      try {
        const { data: doc } = await sb.from('authorized_doctors').select('user_id').eq('user_id', state.user.id).maybeSingle();
        state.isDoctor = !!doc;
      } catch { state.isDoctor = false; }
      state.trialPathologies = [];
      const { data: trial } = await sb.from('trial_access').select('pathology, granted_at').eq('user_id', state.user.id).gt('expires_at', new Date().toISOString()).order('granted_at', { ascending: false });
      if (trial && trial.length > 0) {
        state.trialPathologies = [...new Set(trial.map(t => t.pathology).filter(Boolean))];
      }

      const { data: progress } = await sb.from('exercise_progress').select('exercise_id, completed_at').eq('user_id', state.user.id).order('completed_at', { ascending: false }).limit(500);
      if (progress) {
        state.history = progress.map(p => ({ id: p.exercise_id, at: new Date(p.completed_at).getTime() }));
      }
      store.set('favorites', state.favorites);
      store.set('history', state.history);
      store.set('scores', state.scores);
      store.set('premium', state.premium);
      store.set('completedSessions', state.completedSessions);
    } catch {
      state.favorites = store.get('favorites', []);
      state.history = store.get('history', []);
      state.scores = store.get('scores', { eva: 3, odi: 18, ndi: 14 });
      state.premium = store.get('premium', false);
      state.completedSessions = store.get('completedSessions', []);
      state.displayName = '';
    }
  }
  async function saveProfile(fields) {
    if (!state.user) return;
    try { await sb.from('profiles').update(fields).eq('id', state.user.id); } catch {}
  }

  /* ══════════════════════════════════════
     AUTH — LOGIN / REGISTRO / RECUPERAR
  ══════════════════════════════════════ */
  function translateError(msg) {
    if (!msg) return 'Ocurrió un error. Intentá de nuevo.';
    const m = msg.toLowerCase();
    if (m.includes('invalid login')) return 'Email o contraseña incorrectos.';
    if (m.includes('email not confirmed')) return 'Revisá tu email y confirmá tu cuenta antes de entrar.';
    if (m.includes('user already registered')) return 'Ya existe una cuenta con ese email. ¿Querés entrar?';
    if (m.includes('password') && m.includes('6')) return 'La contraseña tiene que tener al menos 6 caracteres.';
    if (m.includes('rate limit')) return 'Demasiados intentos. Esperá un momento.';
    if (m.includes('email')) return 'Revisá que el email esté bien escrito.';
    return msg;
  }
  function showAuthMsg(text, type) {
    const el = $('#authMsg');
    if (!el) return;
    el.innerHTML = `<div style="padding:10px 14px;border-radius:8px;font-size:.85rem;margin:0 0 16px;background:${type === 'error' ? '#fff5f5' : '#f0fff4'};color:${type === 'error' ? '#c53030' : '#276749'};border:1px solid ${type === 'error' ? '#feb2b2' : '#9ae6b4'}">${text}</div>`;
  }
  function setAuthLoading(on) {
    const btn = $('#authBtn');
    if (!btn) return;
    btn.disabled = on;
    if (on) { btn.dataset.text = btn.textContent; btn.textContent = 'Cargando…'; }
    else btn.textContent = btn.dataset.text || 'OK';
  }

  async function doLogin() {
    const email = $('#authEmail')?.value.trim();
    const pass = $('#authPass')?.value;
    if (!email || !pass) return showAuthMsg('Completá email y contraseña.', 'error');
    setAuthLoading(true);
    const { data, error } = await sb.auth.signInWithPassword({ email, password: pass });
    setAuthLoading(false);
    if (error) return showAuthMsg(translateError(error.message), 'error');
    state.user = data.user;
    await loadUserData();
    if (await redeemPending()) { clearPlayer(); render(); return; }
    if (sharedRedirect() || trialRedirect()) { clearPlayer(); render(); toast('¡Bienvenido/a!'); return; }
    go('dashboard');
    toast('¡Bienvenido/a!');
  }
  async function doRegister() {
    const name = $('#authName')?.value.trim();
    const email = $('#authEmail')?.value.trim();
    const pass = $('#authPass')?.value;
    if (!email || !pass) return showAuthMsg('Completá email y contraseña.', 'error');
    if (pass.length < 6) return showAuthMsg('La contraseña tiene que tener al menos 6 caracteres.', 'error');
    setAuthLoading(true);
    const { data, error } = await sb.auth.signUp({ email, password: pass, options: { data: { display_name: name || email.split('@')[0] } } });
    setAuthLoading(false);
    if (error) return showAuthMsg(translateError(error.message), 'error');
    if (data.user && !data.user.email_confirmed_at && !data.session) {
      showAuthMsg('✅ ¡Cuenta creada! Revisá tu email y hacé clic en el enlace de confirmación para entrar.', 'success');
    } else {
      state.user = data.user;
      if (name) await saveProfile({ display_name: name });
      await loadUserData();
      if (await redeemPending()) { clearPlayer(); render(); return; }
      if (sharedRedirect() || trialRedirect()) { clearPlayer(); render(); toast('¡Cuenta creada! Bienvenido/a'); return; }
      go('dashboard');
      toast('¡Cuenta creada! Bienvenido/a');
    }
  }
  async function doNewPass() {
    const pass = $('#authPass')?.value || '';
    const pass2 = $('#authPass2')?.value || '';
    if (pass.length < 6) return showAuthMsg('La contraseña tiene que tener al menos 6 caracteres.', 'error');
    if (pass !== pass2) return showAuthMsg('Las dos contraseñas no coinciden.', 'error');
    setAuthLoading(true);
    const { error } = await sb.auth.updateUser({ password: pass });
    setAuthLoading(false);
    if (error) return showAuthMsg(translateError(error.message), 'error');
    RECOVERY_LINK = false;
    try { history.replaceState(null, '', location.pathname); } catch {}
    state.authView = 'login';
    if (!state.user) { const { data: { session } } = await sb.auth.getSession(); state.user = session?.user || null; }
    if (state.user) { await loadUserData(); go(homeView()); } else { go('login'); }
    toast('✅ Listo, tu contraseña quedó cambiada');
  }
  // "Continuar con Google": el botón aparece solo cuando Google está activado en Supabase
  let googleEnabled = null;
  function checkGoogle() {
    if (googleEnabled !== null) return;
    googleEnabled = false;
    fetch(SB_URL + '/auth/v1/settings', { headers: { apikey: SB_KEY } })
      .then(r => r.json())
      .then(j => {
        googleEnabled = !!(j && j.external && j.external.google);
        document.querySelectorAll('[data-google-wrap]').forEach(el => { el.style.display = googleEnabled ? '' : 'none'; });
      })
      .catch(() => {});
  }
  async function doGoogle() {
    const { error } = await sb.auth.signInWithOAuth({ provider: 'google', options: { redirectTo: window.location.origin + '/app' } });
    if (error) showAuthMsg('No pudimos abrir Google. Probá con tu email y contraseña.', 'error');
  }
  async function doForgot() {
    const email = $('#authEmail')?.value.trim();
    if (!email) return showAuthMsg('Poné tu email.', 'error');
    setAuthLoading(true);
    const { error } = await sb.auth.resetPasswordForEmail(email, { redirectTo: window.location.origin + '/app' });
    setAuthLoading(false);
    if (error) return showAuthMsg(translateError(error.message), 'error');
    showAuthMsg('✅ Si esa cuenta existe, te mandamos un email para resetear tu contraseña.', 'success');
  }
  async function logout(keepChat) {
    if (keepChat !== true) aiReset();
    await sb.auth.signOut();
    state.user = null; state.displayName = '';
    state.favorites = []; state.history = [];
    state.scores = { eva: 3, odi: 18, ndi: 14 }; state.premium = false; state.trialPathologies = []; state.isDoctor = false;
    go('landing');
    toast('Sesión cerrada');
  }

  /* ══════════════════════════════════════
     NAVIGATION & RENDER
  ══════════════════════════════════════ */
  function go(view, params = {}) {
    clearPlayer(); Object.assign(state, params); state.view = view; window.scrollTo({ top: 0, behavior: 'smooth' }); render();
  }
  function render() {
    if (state.view === 'landing') return renderLanding();
    if (state.view === 'login') return renderLogin();
    if (!state.user) { state.view = 'login'; return renderLogin(); }
    if (state.deviceBlocked) return renderDeviceBlocked();
    app.innerHTML = shell(page()); bindShell(); bindPage(); bindInstall();
    if (state.view === 'assistant') bindAssistant(); else { if (chat.listening) aiMicStop(); aiSpeakStop(); }
  }
  function renderDeviceBlocked() {
    app.innerHTML = `<div style="min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;background:#f0fafa"><div style="background:#fff;border-radius:20px;box-shadow:0 8px 32px rgba(0,128,128,0.10);max-width:480px;width:100%;text-align:center;padding:48px 32px"><div style="width:64px;height:64px;background:#fef3c7;border-radius:50%;display:flex;align-items:center;justify-content:center;margin:0 auto 20px;font-size:1.8rem">⚠️</div><h1 style="font-size:1.4rem;color:#92400e;margin-bottom:12px">Límite de dispositivos</h1><p style="color:#475569;line-height:1.6;margin-bottom:24px">Ya tenés <strong>2 dispositivos</strong> conectados a tu cuenta.<br>Para usar SpineFlow acá, cerrá sesión en otro dispositivo.</p><button class="btn btn-primary" style="padding:14px 32px;border-radius:12px;font-size:1rem" onclick="location.reload()">Reintentar</button><br><button class="btn btn-light" style="margin-top:12px;padding:10px 24px;font-size:.9rem" id="btnLogoutDevice">Cerrar sesión acá</button></div></div>`;
    document.getElementById('btnLogoutDevice')?.addEventListener('click', logout);
  }

  /* ── Landing ── */
  // La única portada es spineflow.org (dos puertas: médico / paciente). Acá, sin sesión, va directo a Entrar.
  function renderLanding() {
    state.view = 'login';
    if (!state.authView) state.authView = 'login';
    return renderLogin();
  }
  function landingClick(e) {
    const action = e.target.closest('[data-action]')?.dataset.action;
    if (action === 'login') { state.authView = 'login'; go('login'); }
    else if (action === 'register') { state.authView = 'register'; go('login'); }
    else if (state.view === 'landing') app.addEventListener('click', landingClick, { once: true });
  }

  /* ── Login / Registro / Recuperar ── */
  function renderLogin() {
    const v = state.authView || 'login';
    const shared = pendingShared();
    const fromQr = !!pendingCode();
    const registerSub = fromQr ? '🎁 Tu médico te regaló un programa. Creá tu cuenta y se abre solo, con 28 días gratis.' : (shared ? `Creá tu cuenta gratis y empezá tu programa de <strong>${shared.path.title}</strong>.` : 'La Semana 1 de cada programa es gratis.');
    let inner;
    if (v === 'register') {
      inner = `<button type="button" class="btn btn-ghost" data-auth-back>← Volver</button>
        <div class="brand"><span class="brand-mark">SF</span>SpineFlow</div>
        <h1>Crear cuenta</h1><p class="muted">${registerSub}</p>
        <div id="authMsg"></div>
        <div data-google-wrap style="display:${googleEnabled ? '' : 'none'}"><button type="button" class="btn btn-wide" data-google style="background:#fff;color:#1f1f1f;border:1.5px solid #ccd9d7;font-size:16px;margin:6px 0 4px">Continuar con Google</button><p class="muted" style="text-align:center;font-size:13px;margin:8px 0 2px">o con tu email</p></div>
        <div class="field"><label>Nombre</label><input type="text" id="authName" placeholder="Tu nombre" autocomplete="name"></div>
        <div class="field"><label>Email</label><input type="email" id="authEmail" required placeholder="tu@email.com" autocomplete="email"></div>
        <div class="field"><label>Contraseña</label><input type="password" id="authPass" required minlength="6" placeholder="Mínimo 6 caracteres" autocomplete="new-password"></div>
        <button class="btn btn-primary btn-wide" id="authBtn">Crear mi cuenta</button>
        <p class="muted" style="text-align:center;margin-top:16px">¿Ya tenés cuenta? <a href="#" class="auth-link" data-to="login">Entrar</a></p>`;
    } else if (v === 'newpass') {
      inner = `<div class="brand"><span class="brand-mark">SF</span>SpineFlow</div>
        <h1>Elegí tu nueva contraseña</h1><p class="muted">Escribila dos veces y guardala.</p>
        <div id="authMsg"></div>
        <div class="field"><label>Nueva contraseña</label><input type="password" id="authPass" required minlength="6" placeholder="Mínimo 6 caracteres" autocomplete="new-password"></div>
        <div class="field"><label>Repetila</label><input type="password" id="authPass2" required minlength="6" placeholder="La misma de arriba" autocomplete="new-password"></div>
        <button class="btn btn-primary btn-wide" id="authBtn">Guardar contraseña</button>`;
    } else if (v === 'forgot') {
      inner = `<button type="button" class="btn btn-ghost" data-auth-back>← Volver</button>
        <div class="brand"><span class="brand-mark">SF</span>SpineFlow</div>
        <h1>Recuperar contraseña</h1><p class="muted">Te mandamos un email para resetearla.</p>
        <div id="authMsg"></div>
        <div class="field"><label>Email de tu cuenta</label><input type="email" id="authEmail" required placeholder="tu@email.com" autocomplete="email"></div>
        <button class="btn btn-primary btn-wide" id="authBtn">Enviar enlace</button>
        <p class="muted" style="text-align:center;margin-top:16px"><a href="#" class="auth-link" data-to="login">← Volver al login</a></p>`;
    } else {
      inner = `<button type="button" class="btn btn-ghost" data-auth-back>← Volver</button>
        <div class="brand"><span class="brand-mark">SF</span>SpineFlow</div>
        <h1>Bienvenido/a</h1><p class="muted">${fromQr ? '🎁 Entrá y se abre el programa que te regaló tu médico.' : 'Ingresá para continuar con tu programa.'}</p>
        <div id="authMsg"></div>
        <div data-google-wrap style="display:${googleEnabled ? '' : 'none'}"><button type="button" class="btn btn-wide" data-google style="background:#fff;color:#1f1f1f;border:1.5px solid #ccd9d7;font-size:16px;margin:6px 0 4px">Continuar con Google</button><p class="muted" style="text-align:center;font-size:13px;margin:8px 0 2px">o con tu email</p></div>
        <div class="field"><label>Correo electrónico</label><input type="email" id="authEmail" required placeholder="tu@email.com" autocomplete="email"></div>
        <div class="field"><label>Contraseña</label><input type="password" id="authPass" required minlength="4" placeholder="••••••••" autocomplete="current-password"></div>
        <p style="text-align:right;margin:-8px 0 12px"><a href="#" class="auth-link" data-to="forgot" style="font-size:.85rem">¿Olvidaste tu contraseña?</a></p>
        <button class="btn btn-primary btn-wide" id="authBtn">Ingresar</button>
        <p class="muted" style="text-align:center;margin-top:16px">¿No tenés cuenta? <a href="#" class="auth-link" data-to="register">Registrate gratis</a></p>`;
    }
    app.innerHTML = `<div class="login-wrap"><div class="login-visual"><h2>Tu recuperación merece claridad, constancia y acompañamiento.</h2></div><div class="login-form"><div class="login-box">${inner}</div></div></div>`;
    $('[data-auth-back]')?.addEventListener('click', () => { window.location.href = '/'; });
    document.querySelectorAll('.auth-link').forEach(a => a.addEventListener('click', e => { e.preventDefault(); state.authView = a.dataset.to; renderLogin(); }));
    const btn = $('#authBtn');
    if (v === 'login') btn.onclick = doLogin;
    else if (v === 'register') btn.onclick = doRegister;
    else if (v === 'forgot') btn.onclick = doForgot;
    else if (v === 'newpass') btn.onclick = doNewPass;
    $('[data-google]')?.addEventListener('click', doGoogle);
    checkGoogle();
    document.querySelectorAll('#authEmail,#authPass,#authPass2,#authName').forEach(input => {
      input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); btn.click(); } });
    });
  }

  /* ══════════════════════════════════════
     SHELL & PAGES
  ══════════════════════════════════════ */
  function shell(content) {
    const active = NAV_OF[state.view] || state.view;
    // La asistente lleva la cara de la profe y un color propio para que se vea bien
    const iconOf = v => v === 'assistant' ? '<span class="ai-face tab-face"></span>' : icons[v];
    const nav = Object.keys(labels).map(v => `<button class="nav-item ${active===v?'active':''}${v==='assistant'?' nav-ai':''}" data-view="${v}"><span class="nav-icon">${iconOf(v)}</span>${labels[v]}</button>`).join('');
    const tabs = Object.keys(labels).map(v => `<button class="tab-item ${active===v?'active':''}${v==='assistant'?' tab-ai':''}" data-view="${v}" ${active===v?'aria-current="page"':''}><span class="tab-icon" aria-hidden="true">${iconOf(v)}</span><span class="tab-label">${labels[v]}</span></button>`).join('');
    const name = state.displayName || state.user?.email?.split('@')[0] || '';
    const initial = name.charAt(0).toUpperCase() || 'U';
    return `<div class="shell view-${state.view}"><aside class="sidebar" id="sidebar"><div class="brand"><span class="brand-mark">SF</span>SpineFlow</div><nav class="nav-list">${nav}</nav></aside><main class="main"><header class="topbar"><div class="topbar-brand"><span class="brand-mark">SF</span><strong>${labels[state.view] || 'SpineFlow'}</strong></div><div class="top-actions"><button class="btn btn-light top-share" data-share title="Compartí SpineFlow" aria-label="Compartí SpineFlow">💬<span class="top-share-label"> Compartir</span></button><button class="btn btn-light" data-dark title="Cambiar tema">${state.dark?'☀':'☾'}</button><button class="profile-dot" data-view="account" aria-label="Mi cuenta" title="${name}">${initial}</button></div></header><div class="content">${content}</div></main><nav class="tabbar" aria-label="Menú principal">${tabs}</nav></div>`;
  }
  function bindShell() {
    document.querySelectorAll('[data-view]').forEach(b => b.onclick = () => go(b.dataset.view));
    $('[data-dark]')?.addEventListener('click', () => { state.dark=!state.dark; store.set('dark',state.dark); document.body.classList.toggle('dark',state.dark); render(); });
    document.querySelectorAll('[data-premium]').forEach(b => b.onclick = premiumModal);
    document.querySelectorAll('[data-logout]').forEach(b => b.onclick = logout);
    document.querySelectorAll('[data-share]').forEach(b => b.onclick = openShare);
  }
  /* ── Instalar en el celular (es una app web: se instala desde el navegador) ── */
  let installPrompt = null;
  window.addEventListener('beforeinstallprompt', e => {
    e.preventDefault(); installPrompt = e;
    if (['dashboard', 'pathology', 'last'].includes(state.view) && state.user) render();
  });
  window.addEventListener('appinstalled', () => { installPrompt = null; toast('¡Listo! SpineFlow quedó en tu pantalla de inicio'); if (state.user) render(); });
  function isStandaloneApp() { return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true; }
  function isIOSDevice() { return /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1); }
  function isPhone() { return isIOSDevice() || /android/i.test(navigator.userAgent); }
  function installCard() {
    if (isStandaloneApp() || !isPhone()) return '';
    const hiddenAt = store.get('installHiddenAt', 0);
    if (hiddenAt && Date.now() - hiddenAt < 3 * 864e5) return '';
    let how;
    if (isIOSDevice()) {
      how = `<ol class="inst-steps"><li>Tocá <b>Compartir</b> <span class="inst-share" aria-hidden="true">⬆︎</span> (abajo en Safari, o arriba a la derecha en Chrome).</li><li>Tocá <b>"Agregar a inicio"</b>.</li><li>Tocá <b>"Agregar"</b>.</li></ol>`;
    } else if (installPrompt) {
      how = `<button class="btn btn-primary inst-btn" data-install-app>Instalar ahora</button>`;
    } else {
      how = `<ol class="inst-steps"><li>Tocá los <b>tres puntitos ⋮</b> arriba a la derecha.</li><li>Tocá <b>"Instalar app"</b> o <b>"Agregar a pantalla de inicio"</b>.</li></ol>`;
    }
    return `<section class="inst-card"><div class="inst-head"><span class="inst-ico" aria-hidden="true">📲</span><div><strong>Dejá SpineFlow en tu celular</strong><p>Así la abrís desde su ícono, como cualquier app, y no la perdés al cerrar el navegador.</p></div></div>${how}<button class="btn btn-ghost inst-later" data-install-later>Ahora no</button></section>`;
  }
  function bindInstall() {
    $('[data-install-app]')?.addEventListener('click', async () => {
      if (!installPrompt) return;
      installPrompt.prompt();
      try { await installPrompt.userChoice; } catch {}
      installPrompt = null; render();
    });
    $('[data-install-later]')?.addEventListener('click', () => { store.set('installHiddenAt', Date.now()); render(); });
  }
  function page() {
    const inst = ['dashboard', 'pathology', 'last'].includes(state.view) ? installCard() : '';
    return inst + pageContent();
  }
  function pageContent() {
    switch (state.view) {
      case 'dashboard': return dashboard(); case 'zone': return zonePage(); case 'pathology': return pathology();
      case 'exercise': return exercise(); case 'last': return lastPage(); case 'account': return accountPage();
      case 'assistant': return assistantPage();
      // Nombres viejos (por si algún botón o link los usa todavía)
      case 'modules': return dashboard(); case 'progress': case 'calendar': return lastPage(); case 'favorites': return accountPage();
      default: return dashboard();
    }
  }

  /* ══════════════════════════════════════
     NAVEGACIÓN NUEVA (16/12/2026)
     Inicio = ¿Dónde te duele? con cuerpo táctil → Zona → Programa → Sesión.
     Mi última sesión = seguir donde quedó, con Más suave / Más exigente.
     Mi cuenta = plan, compartir, código del médico, guardados, cerrar sesión.
  ══════════════════════════════════════ */
  const ZONES = [
    { id: 'cuello', label: 'Cuello', color: '#2f7fd0', region: 'cervical', paths: ['cervicalgia_espasmo', 'hernia_cervical', 'occipital', 'desfiladero'] },
    { id: 'espalda', label: 'Espalda media', color: '#1aa36f', region: 'dorsal', paths: ['dorsalgia', 'espasmo_dorsal', 'escoliosis'] },
    { id: 'cintura', label: 'Cintura', color: '#d9771a', region: 'lumbar', paths: ['lumbalgia', 'hernia_lumbar', 'facetario'] },
    { id: 'gluteo', label: 'Glúteo e ingle', color: '#b4579c', region: null, paths: ['piramidal', 'sacroileitis', 'pubalgia'] },
    { id: 'mayores', label: 'Más de 65 años', color: '#0f8b84', region: '+60', paths: ['plus60_fuerza', 'plus60_equilibrio', 'plus60_core', 'plus60_postura'] }
  ];
  // Frase simple que ve el paciente (el nombre médico va abajo, más chico)
  const PLAIN = {
    cervicalgia_espasmo: 'Tengo el cuello duro o contracturado',
    hernia_cervical: 'Me duele el cuello y baja al brazo',
    occipital: 'Me duele la nuca y sube a la cabeza',
    desfiladero: 'Se me duermen o me pesan los brazos o las manos',
    dorsalgia: 'Me duele la espalda media',
    espasmo_dorsal: 'Tengo una contractura entre los omóplatos',
    escoliosis: 'Tengo escoliosis',
    lumbalgia: 'Me duele la cintura, sin bajar a la pierna',
    hernia_lumbar: 'Me baja el dolor por la pierna',
    facetario: 'Me duele la cintura al echarme para atrás o al estar mucho parado',
    core_deportistas: 'Hago deporte y quiero fortalecer el core',
    postcirugia: 'Me operaron de la columna',
    piramidal: 'Me duele el glúteo y a veces baja por atrás del muslo',
    sacroileitis: 'Me duele abajo de la cintura, a un costado, sobre el glúteo',
    pubalgia: 'Me duele la ingle o el pubis al correr o patear',
    plus60_fuerza: 'Quiero ganar fuerza para el día a día',
    plus60_equilibrio: 'Quiero mejorar el equilibrio y caminar seguro',
    plus60_core: 'Quiero fortalecer la zona media',
    plus60_postura: 'Quiero mejorar la postura'
  };
  const REGION_TO_ZONE = { cervical: 'cuello', dorsal: 'espalda', lumbar: 'cintura', '+60': 'mayores' };
  // Programas por perfil (no por zona): van en su propio bloque del Inicio, nunca dentro de una zona
  const PROFILE_PATHS = ['core_deportistas', 'postcirugia'];
  function zoneList() {
    const used = new Set();
    const zones = ZONES.map(z => {
      const paths = z.paths.filter(id => pathById(id));
      paths.forEach(id => used.add(id));
      return Object.assign({}, z, { paths });
    });
    PROFILE_PATHS.forEach(id => used.add(id));
    // Cualquier programa nuevo que no esté en la lista entra en la zona de su módulo
    for (const r of state.regions) {
      for (const p of (r.pathologies || [])) {
        if (used.has(p.id)) continue;
        const z = zones.find(x => x.id === REGION_TO_ZONE[r.id]);
        if (z) { z.paths.push(p.id); used.add(p.id); }
      }
    }
    return zones;
  }
  function zoneById(id) { return zoneList().find(z => z.id === id) || null; }
  function zoneOfPath(pathId) { const z = zoneList().find(x => x.paths.includes(pathId)); return z ? z.id : null; }
  function regionOfPath(pathId) { const r = state.regions.find(x => (x.pathologies || []).some(p => p.id === pathId)); return r ? r.id : null; }
  function plainName(pathId) { return PLAIN[pathId] || pathById(pathId)?.title || ''; }

  /* ── Cuál fue su último programa ── */
  function programOfSession(sessionId) {
    for (const [pid, prog] of Object.entries(state.programs || {})) {
      for (const w of (prog.weeks || [])) if ((w.sessions || []).some(s => s.id === sessionId)) return pid;
    }
    return null;
  }
  function lastProgramId() {
    const ok = id => id && pathById(id) && state.programs[id];
    const last = store.get('lastPath', null);
    if (ok(last)) return last;
    for (let i = state.completedSessions.length - 1; i >= 0; i--) {
      const pid = programOfSession(state.completedSessions[i]);
      if (ok(pid)) return pid;
    }
    const trial = (state.trialPathologies || []).find(ok);
    if (trial) return trial;
    const opened = store.get('openedPath', null);
    if (ok(opened)) return opened;
    return null;
  }
  // Al entrar: si ya empezó un programa, va directo a Mi última sesión
  function homeView() {
    const started = store.get('lastPath', null) || state.completedSessions.length > 0;
    return (started && lastProgramId()) ? 'last' : 'dashboard';
  }
  // Próxima sesión del programa: la primera sin completar (o la última si terminó)
  function nextSessionInfo(program) {
    const weeks = program.weeks || [];
    for (let wi = 0; wi < weeks.length; wi++) {
      const ss = weeks[wi].sessions || [];
      for (let si = 0; si < ss.length; si++) if (!isSessionCompleted(ss[si].id)) return { wi, si, finished: false };
    }
    const wi = Math.max(0, weeks.length - 1);
    return { wi, si: Math.max(0, (weeks[wi]?.sessions || []).length - 1), finished: true };
  }
  function sessionAt(program, wi, si) {
    const w = (program.weeks || [])[wi];
    if (!w) return null;
    const s = w.sessions[Math.min(si, w.sessions.length - 1)];
    return s ? { week: w, session: s } : null;
  }
  // Número de sesión dentro de su semana ("Sesión 1 de 3"), más claro que el número corrido
  function stageLabel(w) { return `${w._phase ? 'Fase' : 'Semana'} ${w.number}`; }
  function sesLabel(x) { return `${stageLabel(x.week)} · Sesión ${x.week.sessions.indexOf(x.session) + 1} de ${x.week.sessions.length}`; }
  /* Tarjeta de arranque: Seguir / Más suave / Más exigente ANTES de empezar.
     Así el que está entrenado saltea lo básico y el que viene costando baja un escalón.
     Más exigente se apaga si el último dolor (marcado al terminar una sesión) fue 7 o más. */
  function levelCard(pid, program, context) {
    const pos = nextSessionInfo(program);
    const next = sessionAt(program, pos.wi, pos.si);
    if (!next) return '';
    const first = !program.weeks.some(w => w.sessions.some(s => isSessionCompleted(s.id)));
    const easierS = pos.wi > 0 ? sessionAt(program, pos.wi - 1, pos.si) : null;
    const harderS = pos.wi < program.weeks.length - 1 ? sessionAt(program, pos.wi + 1, pos.si) : null;
    const lp = lastPain(pid);
    const brakeOn = lp !== null && lp >= 7;
    const kicker = pos.finished ? 'Terminaste el programa. Podés repetir' : (first ? 'Tu primera sesión' : (context === 'last' ? 'Seguí con lo que venías' : 'Hoy te toca'));
    const mainLabel = pos.finished ? 'Repetir' : (first ? 'Empezar' : 'Continuar');
    const question = first ? '¿Ya entrenás y esto te va a quedar fácil? Podés arrancar más arriba.' : '¿Cómo venís? Elegí antes de empezar.';
    const side = [];
    if (easierS) side.push(sessionButton(pid, easierS.week, easierS.session, `◀ Más suave · ${stageLabel(easierS.week)}`, 'level-btn'));
    if (harderS && !brakeOn) side.push(sessionButton(pid, harderS.week, harderS.session, `Más exigente · ${stageLabel(harderS.week)} ▶`, 'level-btn'));
    const brake = harderS && brakeOn ? `<p class="level-brake">Más exigente está apagado: tu último dolor fue ${lp}. Con 7 o más, mejor no subir hasta que baje.</p>` : '';
    const levels = (side.length || brake) ? `<div class="level-pick"><span class="level-q2">${question}</span>${side.length ? `<div class="level-row">${side.join('')}</div>` : ''}${brake}</div>` : '';
    return `<section class="card today-card"><span class="today-kicker">${kicker}</span><strong class="today-title">${sesLabel(next)} · ${next.session.duration_min} min</strong><span class="today-sub">${next.session.title}</span>${sessionButton(pid, next.week, next.session, mainLabel, 'btn-light today-btn')}${levels}</section>`;
  }
  function lastPain(pathId) { const e = (state.painLog || {})[pathId]; return e && e.length ? e[e.length - 1].score : null; }
  function streakDays() {
    const daySet = new Set(state.history.map(h => { const d = new Date(h.at); return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`; }));
    let streak = 0; const today = new Date();
    for (let i = 0; i < 365; i++) {
      const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() - i);
      if (daySet.has(`${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`)) streak++;
      else if (i > 0) break;
    }
    return streak;
  }
  function whenText(ts) {
    if (!ts) return '';
    const d = new Date(ts), now = new Date();
    const days = Math.round((new Date(now.getFullYear(), now.getMonth(), now.getDate()) - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 864e5);
    if (days <= 0) return 'hoy'; if (days === 1) return 'ayer';
    return days < 7 ? `hace ${days} días` : d.toLocaleDateString('es-AR', { day: 'numeric', month: 'short' });
  }
  function sessionButton(pathId, week, session, label, cls, extra) {
    const unlocked = isSessionUnlocked(session, week, pathId);
    return `<button class="btn ${cls}" data-session="${session.id}" data-week="${week.number}" data-path="${pathId}" data-unlocked="${unlocked}"${extra || ''}>${label}${unlocked ? '' : ' 🔒'}</button>`;
  }

  /* ── Inicio: ¿Dónde te duele? ── */
  function bodySVG() {
    const z = id => ZONES.find(x => x.id === id).color;
    // Cada zona: forma sobre el cuerpo + línea + nombre al costado (todo se puede tocar)
    const zone = (id, label, shapes, lineY, fromX, textLines) => {
      const c = z(id);
      const text = textLines.map((t, i) => `<tspan x="236" dy="${i ? 19 : 0}">${t}</tspan>`).join('');
      const textY = lineY + 6 - (textLines.length - 1) * 9;
      return `<g class="body-zone" data-zone="${id}" role="button" tabindex="0" aria-label="${label}">
        ${shapes.map(sh => sh.replace('/>', ` class="zf" fill="${c}"/>`)).join('')}
        <line class="zline" x1="${fromX}" y1="${lineY}" x2="228" y2="${lineY}" stroke="${c}"/>
        <circle cx="228" cy="${lineY}" r="4" fill="${c}"/>
        <text class="zl" x="236" y="${textY}" fill="${c}">${text}</text>
      </g>`;
    };
    return `<svg class="body-map" viewBox="0 0 330 400" role="group" aria-label="Cuerpo visto de espalda: tocá la zona que te duele">
      <g class="body-figure" aria-hidden="true">
        <ellipse cx="120" cy="40" rx="25" ry="30"/>
        <ellipse cx="95" cy="43" rx="4" ry="8"/><ellipse cx="145" cy="43" rx="4" ry="8"/>
        <path d="M107 62 L133 62 L136 90 L104 90 Z"/>
        <path d="M104 86 C90 92 70 94 58 102 C48 109 46 124 50 142 C54 168 62 196 68 222 C64 240 60 258 62 284 C82 298 158 298 178 284 C180 258 176 240 172 222 C178 196 186 168 190 142 C194 124 192 109 182 102 C170 94 150 92 136 86 Z"/>
        <path d="M58 102 C44 106 36 120 36 140 C34 172 32 204 30 236 C29 252 28 262 30 270 C32 280 44 280 46 270 C48 258 48 248 50 236 C54 206 58 176 60 150 Z"/>
        <path d="M182 102 C196 106 204 120 204 140 C206 172 208 204 210 236 C211 252 212 262 210 270 C208 280 196 280 194 270 C192 258 192 248 190 236 C186 206 182 176 180 150 Z"/>
        <ellipse cx="38" cy="284" rx="9" ry="13"/><ellipse cx="202" cy="284" rx="9" ry="13"/>
        <path d="M64 280 C62 320 64 356 70 392 L104 392 C106 356 112 322 118 296 Z"/>
        <path d="M176 280 C178 320 176 356 170 392 L136 392 C134 356 128 322 122 296 Z"/>
      </g>
      <g class="body-lines" aria-hidden="true">
        <line x1="120" y1="94" x2="120" y2="272"/>
        <path d="M86 114 C96 110 104 118 103 132 C101 146 92 151 84 147"/>
        <path d="M154 114 C144 110 136 118 137 132 C139 146 148 151 156 147"/>
      </g>
      ${zone('cuello', 'Cuello', ['<rect x="104" y="62" width="32" height="28" rx="10"/>'], 76, 136, ['Cuello'])}
      ${zone('espalda', 'Espalda media', ['<path d="M76 104 C92 98 148 98 164 104 C170 130 168 160 164 186 L76 186 C72 160 70 130 76 104 Z"/>'], 145, 166, ['Espalda', 'media'])}
      ${zone('cintura', 'Cintura', ['<rect x="72" y="192" width="96" height="40" rx="16"/>'], 212, 168, ['Cintura'])}
      ${zone('gluteo', 'Glúteo', ['<ellipse cx="96" cy="262" rx="28" ry="24"/>', '<ellipse cx="144" cy="262" rx="28" ry="24"/>'], 262, 172, ['Glúteo'])}
    </svg>`;
  }
  function dashboard() {
    const name = state.displayName || state.user?.email?.split('@')[0] || '';
    const zones = zoneList().filter(z => z.id !== 'mayores' && z.paths.length);
    const trialId = (state.trialPathologies || []).find(id => pathById(id));
    // Bloque 1: lo que indicó el médico (si escaneó el QR) o cómo usar el QR
    const doctorBlock = trialId
      ? `<section class="card home-trial"><div><span class="pill free">Indicado por tu médico</span><h3>${plainName(trialId)}</h3><p class="muted">${pathById(trialId).title}</p></div><button class="btn btn-primary" data-open-path="${trialId}">Abrir mi programa</button></section>`
      : `<section class="home-qr"><span class="home-qr-ico" aria-hidden="true">📷</span><div><strong>¿Tu médico te mostró un QR?</strong><p>Abrí la <b>cámara de tu celular</b> (no esta app) y apuntá al QR que está en la pantalla de tu médico. Tu programa se abre solo. <a href="/activar">¿No te anda la cámara?</a></p></div></section>`;
    // Solo para médicos habilitados: generar el QR para un paciente
    const doctorTool = state.isDoctor ? `<a class="home-doctor" href="/medico"><span class="home-doctor-ico" aria-hidden="true">🩺</span><span><strong>Generar QR para un paciente</strong><small>Elegís la patología y tu paciente lo escanea desde tu pantalla</small></span><span class="home-doctor-go" aria-hidden="true">›</span></a>` : '';
    // Bloque 3: programas por perfil, separados de las zonas
    const profCard = (attr, ico, title, sub) => `<button class="profile-card" ${attr}><span class="profile-ico" aria-hidden="true">${ico}</span><strong>${title}</strong><span>${sub}</span></button>`;
    const profiles = [
      zoneById('mayores')?.paths.length ? profCard('data-zone="mayores"', '🧓', 'Más de 65 años', 'Tonificación general: fuerza, equilibrio, postura y zona media') : '',
      pathById('core_deportistas') ? profCard('data-open-path="core_deportistas"', '🏃', 'Jóvenes y deportistas con dolor lumbar', 'Fortalecé la zona media para volver a entrenar') : '',
      pathById('postcirugia') ? profCard('data-open-path="postcirugia"', '🏥', 'Post quirúrgico de columna', 'Recuperación por fases después de la operación') : ''
    ].join('');
    return `<div class="home">
      <p class="eyebrow">Hola${name ? ', ' + name : ''}</p>
      ${doctorTool}
      ${doctorBlock}
      <section class="home-block home-pain">
        <div class="home-head"><h1>¿Dónde te duele?</h1><p class="home-lead">Si tu médico no te dio un diagnóstico, tocá la zona que te duele.</p></div>
        <div class="home-grid">
          <div class="home-body">${bodySVG()}</div>
          <div class="home-side">
            <p class="home-side-title">O elegí la zona acá:</p>
            <div class="home-zones">${zones.map(z => `<button class="home-zone" data-zone="${z.id}" style="--zc:${z.color}">${z.label}</button>`).join('')}</div>
          </div>
        </div>
      </section>
      ${profiles ? `<section class="home-block home-profiles"><h2>Programas según tu situación</h2><p class="muted">No dependen de una zona: elegí el que se parece a vos.</p><div class="profile-grid">${profiles}</div></section>` : ''}
    </div>`;
  }

  /* ── Zona: opciones en palabras simples ── */
  function zonePage() {
    const zone = zoneById(state.currentZone) || zoneList()[0];
    const free = !state.premium;
    const cards = zone.paths.map(id => {
      const p = pathById(id);
      const trial = (state.trialPathologies || []).includes(id);
      const badge = state.premium ? '' : (trial ? '<span class="pill free">Indicado por tu médico</span>' : (free ? `<span class="pill">${state.programs[id]?.phase_based ? 'Fase 1' : 'Semana 1'} gratis</span>` : ''));
      return `<button class="zone-option" data-open-path="${id}"><strong>${plainName(id)}</strong><span class="zone-clinical">${p.title}</span>${badge}</button>`;
    }).join('');
    return `<button class="btn btn-dark back-button" data-view="dashboard">← Volver al cuerpo</button>
      <div class="page-head"><div><p class="eyebrow">${zone.id === 'mayores' ? 'Tonificación general' : 'Zona'}</p><h1>${zone.label}</h1><p>¿Cuál se parece más a lo que sentís?</p></div></div>
      <div class="zone-list">${cards}</div>`;
  }

  /* ── Programa de una patología ── */
  function pathology() {
    if (!state.currentPath || !pathById(state.currentPath)) return zonePage();
    const region = regionById(state.currentRegion) || regionById(regionOfPath(state.currentPath)) || state.regions[0];
    const path = pathById(state.currentPath);
    const program = state.programs[state.currentPath];
    if (program) return renderProgram(region, path, program);
    // Sin programa: modo lista de ejercicios (compatibilidad)
    return `${backToZone()}<div class="page-head"><div><p class="eyebrow">${plainName(path.id)}</p><h1>${path.title}</h1><p>${path.desc}. Los dos primeros ejercicios son de acceso gratuito.</p></div></div><div class="exercise-list">${path.ex.map((id,i)=>exerciseRow(id,i,path)).join('')}</div>`;
  }
  function backToZone() {
    const zone = zoneById(zoneOfPath(state.currentPath));
    return `<button class="btn btn-dark back-button" data-back-zone="${zone ? zone.id : ''}">← ${zone ? zone.label : 'Volver al inicio'}</button>`;
  }
  function isSessionUnlocked(session, week, pathId) {
    // Semana 1 completa gratis, resto Premium (a menos que tenga código del médico o suscripción)
    if (week.number === 1) return true;
    if (state.premium) return true;
    if (state.trialPathologies.includes(pathId || state.currentPath)) return true;
    return false;
  }
  function isSessionCompleted(sessionId) {
    return state.completedSessions.includes(sessionId);
  }
  function weekCompleted(week) {
    return week.sessions.every(s => isSessionCompleted(s.id));
  }
  function renderProgram(region, path, program) {
    const totalSessions = program.weeks.reduce((n,w)=>n+w.sessions.length, 0);
    const doneCount = program.weeks.reduce((n,w)=>n+w.sessions.filter(s=>isSessionCompleted(s.id)).length, 0);
    const pos = nextSessionInfo(program);
    const next = sessionAt(program, pos.wi, pos.si);
    const todayCard = levelCard(path.id, program, 'program') + (next ? `<p class="today-count-line">Llevás ${doneCount} de ${totalSessions} sesiones</p>` : '');
    const weeksHtml = program.weeks.map((w,wi) => {
      const prevDone = wi === 0 || weekCompleted(program.weeks[wi-1]);
      const sessionsHtml = w.sessions.map(s => {
        const unlocked = isSessionUnlocked(s, w);
        const done = isSessionCompleted(s.id);
        const badge = done ? '<span class="pill free">✓ Hecha</span>' : (unlocked ? '' : '<span class="pill pill-premium">Premium</span>');
        const btnClass = unlocked ? 'btn-primary' : 'btn-light';
        const btnText = done ? 'Volver a hacer' : (unlocked ? 'Comenzar' : 'Ver Premium');
        return `<article class="exercise-row"><div class="session-num">${s.number}</div><div style="flex:1"><div class="exercise-tags">${badge}<span class="pill">${s.duration_min} min</span><span class="pill">${s.exercises.length} ejercicios</span></div><h3 style="margin:6px 0 2px">${s.title}</h3></div><div class="exercise-status"><button class="btn ${btnClass}" data-session="${s.id}" data-week="${w.number}" data-unlocked="${unlocked}" data-warn="${!prevDone && wi>0}">${btnText}</button></div></article>`;
      }).join('');
      const doneW = w.sessions.filter(s => isSessionCompleted(s.id)).length;
      const status = weekCompleted(w) ? '✓ Hecha' : (isSessionUnlocked(w.sessions[0], w) ? `${doneW} de ${w.sessions.length}` : 'Premium');
      return `<details class="card week-card"${wi === pos.wi ? ' open' : ''}><summary><span><strong>${w._phase ? w.title : `Semana ${w.number} · ${w.title}`}</strong><span class="muted week-goal">${w.goal}</span></span><span class="week-status">${status}</span></summary>${w.dose ? `<p class="muted" style="margin:10px 0 0">${w.dose}</p>` : ''}${w.note?`<div class="info-box" style="margin-top:12px"><p style="margin:0"><strong>Nota:</strong> ${w.note}</p></div>`:''}<div class="exercise-list" style="margin-top:14px">${sessionsHtml}</div>${w.pacing?`<p class="muted" style="margin-top:14px;font-size:.85rem;font-style:italic">${w.pacing}</p>`:''}</details>`;
    }).join('');
    return `${backToZone()}
      <div class="page-head"><div><p class="eyebrow">${plainName(path.id)}</p><h1>${path.title}</h1><p>${program.intro}</p></div></div>
      ${todayCard}${weeksHtml}`;
  }
  /* Miniatura: usa la 1ª fase del loop si existe; si no, la lámina suelta. */
  function thumbFor(id) {
    const imgs = imagesFor(id);
    if (imgs && imgs.length) return imgs[0];
    return `media/exercises/${id}.webp`;
  }
  /* Voz: lee sólo la 1ª oración del paso (el texto completo queda en el panel). */
  function firstSentence(txt) {
    if (!txt) return '';
    const m = String(txt).match(/^[\s\S]*?[.!?](\s|$)/);
    let out = (m ? m[0] : String(txt)).trim();
    if (out.length > 140) out = out.slice(0, 140).replace(/\s+\S*$/, '') + '.';
    return out;
  }
  function exerciseRow(id,index,path) {
    const ex=state.exercises[id];
    const hasTrialForThisPath = state.trialPathologies.includes(path.id);
    const locked=index>=path.free_count&&!state.premium&&!hasTrialForThisPath;
    return `<article class="exercise-row"><div class="exercise-thumb" style="background-image:url('${thumbFor(id)}')"></div><div><div class="exercise-tags"><span class="pill">${ex.level}</span>${index<path.free_count?'<span class="pill free">Gratis</span>':(hasTrialForThisPath?'<span class="pill free">Prescrito</span>':'<span class="pill pill-premium">Premium</span>')}</div><h3>${ex.name}</h3><p>${ex.position}${ex.reps ? ' · ' + ex.reps : ''}</p></div><div class="exercise-status"><span class="lock ${locked?'':'free'}">${locked?'🔒':'✓'}</span><button class="btn ${locked?'btn-light':'btn-primary'}" data-exercise="${id}" data-locked="${locked}">${locked?'Ver Premium':'Comenzar'}</button></div></article>`;
  }
  /* Resuelve las láminas de secuencia (loop) de un ejercicio.
     Formato del JSON: {"l1":{files:[...]}} o alias {"p2":{type:"alias",alias_of:"k8"}} */
  function imagesFor(id) {
    const seq = state.sequences;
    let node = seq[id];
    if (node && node.type === 'alias' && node.alias_of) node = seq[node.alias_of];
    if (node && Array.isArray(node.files) && node.files.length) return node.files.slice();
    return null; // sin secuencia → fallback lámina vieja
  }

  /* ══════ PANTALLA DEL EJERCICIO (rediseño 16/12/2026) ══════
     El paciente se guía por el TEXTO: pasos grandes, el paso que dice la voz se resalta,
     y las láminas se muestran una al lado de la otra ("empezá así → terminá así") en vez del loop. */
  function isPlus60() { return state.currentRegion === '+60' || String(state.currentExercise || '').startsWith('s60_'); }
  function phaseLabels(n) {
    if (n <= 1) return ['Posición'];
    if (n === 2) return ['Empezá así', 'Terminá así'];
    return ['Empezá así', 'Después', 'Al final'];
  }
  function exercise() {
    const ex=state.exercises[state.currentExercise]; if(!ex) return dashboard();
    const fav=state.favorites.includes(state.currentExercise);
    const seqNode = state.sequences[state.currentExercise];
    const isPendingImage = seqNode && seqNode.status === 'pending_image';
    const imgs = isPendingImage ? [] : (imagesFor(state.currentExercise) || [`media/exercises/${state.currentExercise}.webp`]);
    const labels = phaseLabels(imgs.length);
    const steps = (ex.steps && ex.steps.length) ? ex.steps : [ex.position || ex.name];
    const inSession = state.sessionQueue.length > 0 && state.currentSession;
    const eyebrow = inSession ? `Ejercicio ${state.sessionIndex + 1} de ${state.sessionQueue.length} de tu sesión` : 'Ejercicio guiado';
    const doseChips = [ex.series, ex.reps && !String(ex.series || '').includes(ex.reps) ? ex.reps : ''].filter(Boolean);
    const dose = ex.series || ex.reps || '';
    const photosHTML = isPendingImage
      ? `<div class="ph-empty"><span>📋</span><p><strong>Este ejercicio todavía no tiene foto.</strong><br>Seguí los pasos de abajo, uno por uno.</p></div>`
      : `<div class="ph-strip ph-n${imgs.length}">${imgs.map((src,i)=>`${i?'<div class="ph-arrow" aria-hidden="true">→</div>':''}<figure class="ph"><button class="ph-btn" data-zoom="${i}" aria-label="Ver grande: ${labels[i]}"><img src="${src}" alt="${ex.name}: ${labels[i]}" loading="eager" onerror="this.closest('figure').classList.add('ph-missing')"></button><figcaption><b>${imgs.length>1?(i+1)+' · ':''}</b>${labels[i]}</figcaption></figure>`).join('')}</div><p class="ph-hint">Tocá una foto para verla grande</p>`;
    const stepsHTML = steps.map((s,i)=>`<li class="ex-step" data-step="${i}" tabindex="0"><span class="ex-num">${i+1}</span><span class="ex-txt">${s}</span><span class="ex-count" aria-live="polite"></span></li>`).join('');
    return `<button class="btn btn-dark back-button" data-exercise-back>← Volver al programa</button>
      <div class="exercise-layout ex2 ${isPlus60()?'ex-60':''}">
      <section class="card exercise-main">
        <div class="exercise-title-row"><div><p class="eyebrow">${eyebrow}</p><h1>${ex.name}</h1></div><button class="btn btn-light" data-favorite>${fav?'♥ Guardado':'♡ Favorito'}</button></div>
        <div class="ex-dose">${ex.level?`<span class="pill">${ex.level}</span>`:''}${doseChips.map(d=>`<span class="ex-dose-main">🔁 ${d}</span>`).join('')}</div>
        <details class="ex-safety"><summary>⚠ Frená y pedí ayuda si tenés dolor en el pecho, falta de aire, mareo o debilidad repentina.</summary><p>Frená ante dolor u opresión en el pecho, falta de aire intensa o desproporcionada, mareo, sensación de desmayo, confusión, palpitaciones con malestar, debilidad repentina, pérdida de equilibrio o agotamiento extremo.</p><p>Sentate o recostate en un lugar seguro, no continúes la rutina, avisá a un familiar o persona cercana y solicitá asistencia médica de emergencia si los síntomas son intensos o no mejoran rápidamente.</p></details>
        <div class="ph-card">${photosHTML}</div>
        <h2 class="ex-h2">Cómo se hace</h2>
        <p class="ex-sub">Tocá <b>Empezar</b> y te leo cada paso en voz alta. El paso que estoy diciendo se pinta de verde. También podés tocar cualquier paso para escucharlo.</p>
        <ol class="ex-steps" id="exSteps">${stepsHTML}</ol>
        <div class="ex-done-msg" id="exDoneMsg" hidden>✅ <span>Listo. Ahora repetí el movimiento${dose?` (<b>${dose}</b>)`:''} y cuando termines tocá <b>Terminé este ejercicio</b>.</span></div>
        <div class="ex-extra"><div class="ex-box"><h3>≋ Respiración</h3><p>${ex.breathing||''}</p></div><div class="ex-box warn"><h3>△ Cuidado</h3><p>${ex.warning||''}</p></div></div>
        <button class="btn btn-primary btn-wide ex-finish" data-complete>✓ Terminé este ejercicio</button>
        <div class="guide-bar" role="group" aria-label="Controles de la guía">
          <button class="btn btn-light gb-icon" data-prev aria-label="Paso anterior">◀</button>
          <button class="btn btn-primary gb-play" data-play>▶ Empezar</button>
          <button class="btn btn-light gb-icon" data-next aria-label="Paso siguiente">▶</button>
          <button class="btn btn-light gb-icon" data-voice aria-label="Voz">${state.voiceOn===false?'🔇':'🔊'}</button>
        </div>
      </section>
      <aside class="card clinical-panel"><div class="info-box"><h3>↗ Más fácil / más difícil</h3><p>${ex.variants||''}</p></div><div class="muscle-map"><p class="eyebrow">Qué trabaja</p><h3>Músculos y estructuras</h3>${muscleChips(ex.muscles||'')}</div><div class="info-box"><h3>◎ Objetivo terapéutico</h3><p>Mejorar el control del movimiento y la tolerancia funcional respetando el rango indicado.</p></div></aside></div>`;
  }
  function muscleChips(text) { return text.split(/,|—|\(|\)/).map(x=>x.trim()).filter(Boolean).slice(0,6).map(x=>`<span class="muscle-chip">${x}</span>`).join(''); }

  /* ── Mi última sesión ── */
  function lastPage() {
    const pid = lastProgramId();
    if (!pid) return `<div class="page-head"><div><p class="eyebrow">Mi última sesión</p><h1>Todavía no empezaste</h1><p>Elegí dónde te duele y arrancá con la primera sesión. Después, cada vez que entres, vas a seguir desde acá.</p></div></div><button class="btn btn-primary" data-view="dashboard">Elegir dónde me duele</button>`;
    const path = pathById(pid), program = state.programs[pid];
    const pos = nextSessionInfo(program);
    const next = sessionAt(program, pos.wi, pos.si);
    if (!next) return dashboard();
    const pain = lastPain(pid);
    const lastAt = state.history.length ? Math.max(...state.history.map(h => h.at)) : null;
    const meta = [whenText(lastAt) ? 'Último ejercicio: ' + whenText(lastAt) : '', pain !== null ? `dolor ${pain} al terminar la última vez` : ''].filter(Boolean).join(' · ');
    const entries = (state.painLog || {})[pid] || [];
    const painLine = entries.length >= 2 ? `Tu dolor al terminar: la primera vez marcaste <strong>${entries[0].score}</strong> y la última, <strong>${entries[entries.length - 1].score}</strong>.` : '';
    const streak = streakDays();
    return `<div class="page-head"><div><p class="eyebrow">Mi última sesión</p><h1>${plainName(pid)}</h1><p>${path.title}${meta ? ' · ' + meta : ''}</p></div></div>
      ${levelCard(pid, program, 'last')}
      <section class="card last-summary"><p><strong>${state.completedSessions.length}</strong> sesión${state.completedSessions.length === 1 ? '' : 'es'} hecha${state.completedSessions.length === 1 ? '' : 's'} · <strong>${streak}</strong> día${streak === 1 ? '' : 's'} seguido${streak === 1 ? '' : 's'}</p>${painLine ? `<p>${painLine}</p>` : ''}</section>
      <div class="last-links"><button class="btn btn-ghost" data-open-path="${pid}">Ver todo el programa</button><button class="btn btn-ghost" data-view="dashboard">Elegir otra zona</button></div>`;
  }

  /* ── Mi cuenta ── */
  function accountPage() {
    const name = state.displayName || state.user?.email?.split('@')[0] || '';
    const hasTrial = state.trialPathologies.length > 0;
    const planLabel = state.premium ? 'Premium activo' : (hasTrial ? 'Acceso indicado por tu médico' : 'Plan gratuito');
    const planCta = state.premium ? 'Ver mi plan' : 'Ver Premium';
    const favs = state.favorites.length
      ? `<div class="exercise-list">${state.favorites.map(id=>{const ctx=contextForExercise(id);return exerciseRow(id,ctx.index,ctx.path)}).join('')}</div>`
      : '<p class="muted">Todavía no guardaste ejercicios. Tocá ♡ en un ejercicio para tenerlo acá.</p>';
    return `<div class="page-head"><div><p class="eyebrow">Mi cuenta</p><h1>${name || 'Tu cuenta'}</h1><p>${state.user?.email || ''}</p></div></div>
      <div class="grid grid-2">
        <section class="card account-card"><small class="muted">Plan actual</small><h3>${planLabel}</h3><button class="btn ${state.premium ? 'btn-light' : 'btn-gold'}" data-premium>${planCta}</button></section>
        ${state.isDoctor ? '<section class="card account-card"><h3>🩺 Portal para médicos</h3><p class="muted">Generá el QR con la patología para que tu paciente se lleve su programa.</p><a class="btn btn-primary" href="/medico">Generar QR</a></section>' : ''}
        <section class="card account-card"><h3>¿Tu médico te mostró un QR?</h3><p class="muted">Escanealo con la cámara del celular y tu programa se abre solo. Si la cámara no te anda, podés escribir el código que aparece debajo del QR.</p><a class="btn btn-light" href="/activar">Escribir el código</a></section>
        <section class="card account-card"><h3>¿Conocés a alguien con dolor de columna?</h3><p class="muted">Pasale SpineFlow por WhatsApp. Puede empezar gratis.</p><button class="btn btn-whatsapp" data-share>💬 Compartí SpineFlow</button></section>
        <section class="card account-card"><h3>Sesión</h3><p class="muted">Salir de SpineFlow en este dispositivo.</p><button class="btn btn-light" data-logout>Cerrar sesión</button></section>
      </div>
      <div class="section-title" style="margin-top:24px"><h2>Mis ejercicios guardados</h2></div>${favs}`;
  }

  /* ══════════════════════════════════════
     TU ASISTENTE PERSONAL (no diagnostica ni receta)
     La conversación vive solo en la memoria de esta pantalla:
     no se guarda en el teléfono ni en Supabase. El informe solo viaja para que lo lean.
  ══════════════════════════════════════ */
  const chat = { msgs: [], files: [], sending: false, remaining: null, remainingDay: null, draft: '', repDraft: '', listening: false, speaking: null, speakSeq: 0, autoVoice: !!store.get('ai_voz', false) };
  // Dictado por voz del navegador (sin costo). Si el navegador no lo tiene, el botón 🎤 no aparece.
  const AI_SR = window.SpeechRecognition || window.webkitSpeechRecognition || null;
  // Lectura en voz alta de las respuestas (la voz del celu, sin costo).
  const AI_TTS = ('speechSynthesis' in window) && ('SpeechSynthesisUtterance' in window);
  let aiRec = null;
  const AI_INPUTS = { chat: '#aiInput', report: '#aiRepText' };
  const AI_BIENVENIDA = '¡Hola! Soy **tu asistente personal** de SpineFlow. Preguntame lo que quieras sobre tus ejercicios, el dolor o la postura.' + (AI_SR ? '\n\nPodés escribirme o tocar el 🎤 y hablarme.' : '') + (AI_TTS ? '\n\nSi preferís escuchar mis respuestas, tocá 🔊 Escuchar debajo de cada una.' : '') + '\n\n¿Tenés un informe de un estudio? Usá el recuadro de arriba y te lo explico en palabras simples.';
  const AI_SUGERENCIAS = [
    '¿Es normal que me duela un poco al hacer los ejercicios?',
    '¿Qué significa tener una protrusión discal?'
  ];
  const AI_PDF_MAX = 2.5 * 1024 * 1024;
  const AI_REP_MAX = 3800; // deja lugar al pedido de explicación (el servidor acepta 4000 por mensaje)
  function escHtml(s){ return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
  function aiFormat(text){
    const bold = s => s.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
    let html = '', para = [], list = [];
    const flushP = () => { if (para.length) { html += '<p>' + bold(para.join('<br>')) + '</p>'; para = []; } };
    const flushL = () => { if (list.length) { html += '<ul>' + list.map(i => '<li>' + bold(i) + '</li>').join('') + '</ul>'; list = []; } };
    for (const raw of escHtml(text).split('\n')) {
      const l = raw.trim();
      const m = l.match(/^(?:[-•]|\*)\s+(.*)$/);
      if (!l) { flushP(); flushL(); }
      else if (m) { flushP(); list.push(m[1]); }
      else { flushL(); para.push(l); }
    }
    flushP(); flushL();
    return html;
  }
  function aiSpeakBtn(idx){
    if (!AI_TTS) return '';
    const on = chat.speaking === idx;
    return `<button type="button" class="ai-speak${on ? ' on' : ''}" data-ai-speak="${idx}" aria-pressed="${on}">${on ? '⏹ Parar' : '🔊 Escuchar'}</button>`;
  }
  function aiMsgsHtml(){
    const bot = (html, cls = '', extra = '') => `<div class="ai-row"><span class="ai-face" aria-hidden="true"></span><div class="ai-msg ai-bot${cls}">${html}${extra}</div></div>`;
    const bubbles = [bot(aiFormat(AI_BIENVENIDA), '', aiSpeakBtn(-1))];
    chat.msgs.forEach((m, i) => {
      if (m.role === 'user') {
        const files = (m.files || []).map(n => `<span class="ai-filetag">📄 ${escHtml(n)}</span>`).join(' ');
        const shown = m.show || m.text;
        bubbles.push(`<div class="ai-msg ai-user${m.failed ? ' ai-failed' : ''}">${escHtml(shown).replace(/\n/g, '<br>')}${files ? '<br>' + files : ''}${m.failed ? '<span class="ai-failed-tag">No se envió</span>' : ''}</div>`);
      } else if (m.error) {
        const btn = m.relogin ? '<button type="button" class="btn btn-primary ai-relogin" data-ai-relogin>Volver a entrar</button>' : '';
        bubbles.push(bot(aiFormat(m.text), m.soft ? '' : ' ai-err', btn));
      } else {
        bubbles.push(bot(aiFormat(m.text), '', aiSpeakBtn(i)));
      }
    });
    if (chat.sending) bubbles.push(bot('Leyendo y escribiendo…', ' ai-typing'));
    return bubbles.join('');
  }
  function aiChipsHtml(){
    if (chat.msgs.length) return '';
    return AI_SUGERENCIAS.map((t, i) => `<button type="button" class="ai-chip" data-ai-chip="${i}">${escHtml(t)}</button>`).join('');
  }
  function aiFilesHtml(){
    return chat.files.map((f, i) => `<span class="ai-file">📄 ${escHtml(f.name)}<button type="button" data-ai-rm="${i}" aria-label="Sacar archivo">✕</button></span>`).join('');
  }
  function aiFootText(){
    let quedan = ' Tenés 30 consultas por mes (hasta 5 por día).';
    if (typeof chat.remaining === 'number') {
      quedan = ` Te quedan <strong>${chat.remaining}</strong> consultas este mes.`;
      if (typeof chat.remainingDay === 'number' && chat.remainingDay < chat.remaining) quedan += ` Hoy te quedan ${chat.remainingDay}.`;
    }
    return `Tu asistente no diagnostica ni receta y no reemplaza la consulta con tu médico. Si tenés pérdida de fuerza, problemas para orinar o fiebre con dolor de espalda, andá hoy a una guardia.${quedan}`;
  }
  function aiMicBtn(target, big){
    if (!AI_SR) return '';
    const on = chat.listening === target;
    const id = target === 'report' ? 'aiRepMic' : 'aiMic';
    if (big) return `<button type="button" class="btn ai-big ai-big-mic${on ? ' on' : ''}" id="${id}" aria-pressed="${on}">${on ? '⏹ Terminé de leer' : '🎤 Leé tu informe en voz alta'}</button>`;
    return `<button type="button" class="btn btn-light ai-mic${on ? ' on' : ''}" id="${id}" title="Hablar en vez de escribir" aria-label="${on ? 'Terminar de dictar' : 'Hablar en vez de escribir'}" aria-pressed="${on}">${on ? '⏹' : '🎤'}</button>`;
  }
  function assistantPage(){
    const head = `<div class="page-head"><div class="ai-head"><span class="ai-face ai-face-lg" role="img" aria-label="Tu asistente personal"></span><div><p class="eyebrow">SpineFlow</p><h1>Tu asistente personal</h1><p>Preguntale sobre tus ejercicios y tu dolor, o pasale tu informe y te lo explica en palabras simples.</p></div></div></div>`;
    if (!state.premium) {
      return head + `<section class="card ai-locked"><span class="pill pill-premium">Premium</span><h3>Tu asistente personal es parte de SpineFlow Premium</h3><p class="muted">Con Premium podés hacerle preguntas sobre tus ejercicios y tu dolor, y pasarle tu informe de resonancia, tomografía o densitometría para que te lo explique en palabras simples.</p><button class="btn btn-gold" data-premium>Ver Premium</button></section>`;
    }
    const repOn = chat.listening === 'report';
    const report = `<section class="card ai-report" id="aiReport">
      <h2 class="ai-rep-title">📄 ¿Tenés un informe de un estudio y no entendés nada?</h2>
      <p class="ai-rep-lead">Leémelo y te lo explico, o copialo y pegalo acá 👇</p>
      <div class="ai-rep-actions">
        ${aiMicBtn('report', true)}
        <button type="button" class="btn ai-big" id="aiCamBtn">📸 Sacale una foto</button>
        <button type="button" class="btn ai-big" id="aiFileBtn">📄 Elegí una foto o un PDF</button>
      </div>
      <input type="file" id="aiCam" accept="image/*" capture="environment" hidden>
      <input type="file" id="aiFile" accept="image/*,application/pdf" multiple hidden>
      <div class="ai-listening" id="aiRepListen"${repOn ? '' : ' hidden'}><span class="ai-rec-dot"></span>Te escucho. Leé tu informe tranquilo y tocá ⏹ cuando termines. Revisá el texto antes de enviar.</div>
      <textarea id="aiRepText" class="ai-rep-text" rows="6" maxlength="${AI_REP_MAX}" placeholder="Pegá acá el texto de tu informe. En el celu: mantené apretado y tocá Pegar.">${escHtml(chat.repDraft)}</textarea>
      <div class="ai-files" id="aiFiles">${aiFilesHtml()}</div>
      <button type="button" class="btn btn-primary ai-rep-send" id="aiRepSend"${chat.sending ? ' disabled' : ''}>Explicame mi informe</button>
      ${AI_SR ? '' : '<p class="ai-tip muted">¿Preferís leerlo en voz alta? Tocá el 🎤 del teclado del celu y leé tu informe: se escribe solo.</p>'}
      <p class="ai-tip muted">Si tu informe tiene varias páginas, mandá hasta 3 fotos juntas o un PDF. 🔒 No guardamos tu informe: lo leemos solo para explicártelo.</p>
    </section>`;
    const voz = AI_TTS ? `<label class="ai-voz"><input type="checkbox" id="aiVoz"${chat.autoVoice ? ' checked' : ''}> 🔊 Leerme las respuestas en voz alta</label>` : '';
    const chatOn = chat.listening === 'chat';
    return head + report + `<section class="card ai-chat" id="aiChat">
      <div class="ai-chat-head"><h2>💬 Preguntale a tu asistente</h2>${voz}</div>
      <div class="ai-msgs" id="aiMsgs" aria-live="polite">${aiMsgsHtml()}</div>
      <div class="ai-chips" id="aiChips">${aiChipsHtml()}</div>
      <div class="ai-listening" id="aiListen"${chatOn ? '' : ' hidden'}><span class="ai-rec-dot"></span>Te escucho. Hacé tu pregunta y tocá ⏹ cuando termines.</div>
      <form class="ai-form${AI_SR ? ' has-mic' : ''}" id="aiForm">${aiMicBtn('chat', false)}
        <textarea id="aiInput" rows="1" maxlength="4000" placeholder="${AI_SR ? 'Escribí tu pregunta o tocá 🎤' : 'Escribí tu pregunta'}">${escHtml(chat.draft)}</textarea>
        <button type="submit" class="btn btn-primary ai-send" id="aiSend"${chat.sending ? ' disabled' : ''}>Enviar</button>
      </form>
      <p class="ai-foot muted" id="aiFoot">${aiFootText()}</p>
      <p class="ai-foot muted">🔒 Esta conversación se borra al cerrar o recargar la app.</p>
    </section>`;
  }
  function aiRefresh(scrollToLast){
    const box = $('#aiMsgs'); if (!box) return;
    box.innerHTML = aiMsgsHtml();
    const chips = $('#aiChips'); if (chips) chips.innerHTML = aiChipsHtml();
    const files = $('#aiFiles'); if (files) files.innerHTML = aiFilesHtml();
    const foot = $('#aiFoot'); if (foot) foot.innerHTML = aiFootText();
    const send = $('#aiSend'); if (send) send.disabled = chat.sending;
    const rep = $('#aiRepSend'); if (rep) rep.disabled = chat.sending;
    const inp = $('#aiInput'); if (inp && inp.value !== chat.draft) { inp.value = chat.draft; aiAutosize(inp); }
    const rt = $('#aiRepText'); if (rt && rt.value !== chat.repDraft) rt.value = chat.repDraft;
    bindAssistantDynamic();
    if (scrollToLast) box.lastElementChild?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  // Se usa al cerrar sesión, para que la próxima persona que use este celu no vea la charla.
  function aiReset(){
    aiMicStop(); aiSpeakStop();
    chat.msgs = []; chat.files = []; chat.draft = ''; chat.repDraft = ''; chat.remaining = null; chat.remainingDay = null;
  }
  function aiAutosize(el){ el.style.height = 'auto'; el.style.height = Math.min(el.scrollHeight, 160) + 'px'; }
  function aiReadFile(file){ return new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(file); }); }
  async function aiCompress(file){
    const url = await aiReadFile(file);
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = url; });
    const k = Math.min(1, 1600 / Math.max(img.width, img.height));
    const c = document.createElement('canvas'); c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
    const ctx = c.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height); ctx.drawImage(img, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', 0.85).split(',')[1];
  }
  async function aiAddFiles(list){
    for (const f of list) {
      const isPdf = f.type === 'application/pdf' || /\.pdf$/i.test(f.name || '');
      if (isPdf) {
        if (chat.files.length) { toast('El PDF va solo: mandá las fotos en otro mensaje'); continue; }
        if (f.size > AI_PDF_MAX) { toast('El PDF pesa más de 2,5 MB. Probá sacándole fotos a las páginas.'); continue; }
        try { chat.files = [{ name: f.name || 'informe.pdf', media_type: 'application/pdf', data: (await aiReadFile(f)).split(',')[1] }]; }
        catch { toast('No pudimos leer ese PDF.'); }
        continue;
      }
      if (!(f.type || '').startsWith('image/')) { toast('Subí una foto o un PDF'); continue; }
      if (chat.files.some(x => x.media_type === 'application/pdf')) { toast('Mandá el PDF solo, y las fotos en otro mensaje'); continue; }
      if (chat.files.length >= 3) { toast('Hasta 3 fotos por mensaje'); break; }
      try { chat.files.push({ name: f.name || 'foto.jpg', media_type: 'image/jpeg', data: await aiCompress(f) }); }
      catch { toast('No pudimos leer esa foto. Probá con una captura de pantalla.'); }
    }
    aiRefresh();
    if (chat.files.length) toast('Listo. Tocá «Explicame mi informe»');
  }
  // Pide la sesión y la renueva sola si está por vencer (en el iPhone vence cuando la app queda en segundo plano).
  async function aiToken(force){
    let session = null;
    try { ({ data: { session } } = await sb.auth.getSession()); } catch {}
    const restante = session?.expires_at ? session.expires_at * 1000 - Date.now() : -1;
    if (force || !session || restante < 60000) {
      try { const { data } = await sb.auth.refreshSession(); if (data?.session?.access_token) return data.session.access_token; } catch {}
      if (force || !session || restante <= 0) return null;
    }
    return session.access_token;
  }
  function aiNeedLogin(){ const e = new Error('Por seguridad tenés que volver a entrar a tu cuenta. Tocá «Volver a entrar», ingresá con tu email y contraseña, y después volvé a Tu asistente personal: lo que escribiste va a seguir ahí.'); e.relogin = true; return e; }
  function aiPost(payload, token){
    return fetch('/api/asistente', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token }, body: JSON.stringify(payload) });
  }
  // Destraba la voz en el iPhone: tiene que arrancar dentro del toque de la persona.
  function aiUnlockVoice(){
    if (!AI_TTS) return;
    try { const u = new SpeechSynthesisUtterance(' '); u.volume = 0; speechSynthesis.speak(u); } catch {}
  }
  // opts: { text, show, files, from: 'chat' | 'report', typed }
  async function aiSend(opts){
    if (chat.sending) return;
    aiMicStop(); aiSpeakStop();
    if (chat.autoVoice) aiUnlockVoice();
    const files = opts.files || [];
    const mine = { role: 'user', text: opts.text, show: opts.show, files: files.map(f => f.name) };
    chat.msgs.push(mine);
    if (opts.from === 'report') { chat.files = []; chat.repDraft = ''; } else { chat.draft = ''; }
    chat.sending = true; aiRefresh(true);
    // Si algo falla, el mensaje no cuenta para la charla y lo que escribió vuelve a su lugar.
    const fallo = () => {
      mine.failed = true;
      if (opts.from === 'report') { if (!chat.repDraft) chat.repDraft = opts.typed || ''; if (!chat.files.length) chat.files = files; }
      else if (!chat.draft) chat.draft = opts.typed || '';
    };
    try {
      let token = await aiToken(false);
      if (!token) throw aiNeedLogin();
      const history = chat.msgs.filter(m => !m.error && !m.failed).map(m => ({
        role: m.role,
        text: m.text + (m !== mine && m.files && m.files.length ? '\n\n[El paciente adjuntó su informe en este mensaje]' : '')
      }));
      const payload = { messages: history, attachments: files.map(f => ({ media_type: f.media_type, data: f.data })) };
      let r = await aiPost(payload, token);
      if (r.status === 401) {
        token = await aiToken(true);
        if (!token) throw aiNeedLogin();
        r = await aiPost(payload, token);
        if (r.status === 401) throw aiNeedLogin();
      }
      let data = {}; try { data = await r.json(); } catch {}
      if (typeof data.remaining === 'number') chat.remaining = data.remaining;
      if (typeof data.remaining_day === 'number') chat.remainingDay = data.remaining_day;
      if (r.status === 429 && data.error) { fallo(); chat.msgs.push({ role: 'assistant', text: data.error, error: true, soft: true }); return; }
      if (r.status === 413) throw new Error('El archivo es muy pesado. Probá con una foto más liviana o pegá el texto.');
      if (!r.ok || !data.reply) throw new Error(data.error || 'Tu asistente tuvo un problema. Probá de nuevo en un rato.');
      chat.msgs.push({ role: 'assistant', text: data.reply });
      if (chat.autoVoice) aiSpeak(chat.msgs.length - 1);
    } catch (e) {
      fallo();
      const msg = (e instanceof TypeError) ? 'No pudimos conectarnos. Revisá tu internet y probá de nuevo: lo que escribiste quedó guardado.' : (e?.message || 'Tu asistente tuvo un problema. Probá de nuevo en un rato.');
      chat.msgs.push({ role: 'assistant', text: msg, error: true, relogin: !!e?.relogin });
    } finally {
      chat.sending = false; aiRefresh(true);
    }
  }
  function aiSendChat(preset){
    const input = $('#aiInput');
    const typed = (typeof preset === 'string' ? preset : (input?.value || '')).trim();
    if (!typed) { input?.focus(); return; }
    aiSend({ text: typed, typed: typeof preset === 'string' ? '' : typed, from: 'chat' });
  }
  function aiSendReport(){
    const typed = ($('#aiRepText')?.value || '').trim();
    const files = chat.files;
    if (!typed && !files.length) { toast('Pegá el texto, leelo en voz alta o subí una foto de tu informe'); $('#aiRepText')?.focus(); return; }
    let text, show;
    if (files.length && typed) { text = 'Te subo mi informe. ¿Me lo explicás?\n\nTambién te copio el texto:\n\n' + typed; show = '📄 Te paso mi informe para que me lo expliques.'; }
    else if (files.length) { text = 'Te subo mi informe. ¿Me lo explicás?'; show = '📄 Te paso mi informe para que me lo expliques.'; }
    else { text = 'Este es el texto de mi informe. ¿Me lo explicás?\n\n' + typed; show = '📄 Te paso el texto de mi informe para que me lo expliques:\n' + (typed.length > 160 ? typed.slice(0, 160) + '…' : typed); }
    aiSend({ text, show, files, typed, from: 'report' });
  }
  /* ── Escuchar las respuestas ── */
  function aiSpeakText(t){
    return String(t || '')
      .replace(/\*\*/g, '')
      .replace(/^\s*(?:[-•]|\*)\s+/gm, '')
      .replace(/https?:\/\/\S+/g, '')
      .replace(/[#_`>]/g, '')
      .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}]/gu, '')
      .replace(/\s*\n+\s*/g, '. ')
      .replace(/([.!?:;])(\s*\.)+/g, '$1')
      .replace(/\s+/g, ' ')
      .replace(/\s+([.,!?;:])/g, '$1')
      .trim();
  }
  // En tramos cortos: algunos celulares cortan la voz si el texto es muy largo.
  function aiChunks(t){
    const out = []; let cur = '';
    const add = s => { s = s.trim(); if (!s) return; if ((cur + ' ' + s).length > 220 && cur) { out.push(cur); cur = s; } else cur = cur ? cur + ' ' + s : s; };
    for (const frase of (t.match(/[^.!?;:]+[.!?;:]*/g) || [])) {
      if (frase.length <= 260) { add(frase); continue; }
      for (const parte of frase.match(/[^,]+,?/g) || []) {
        if (parte.length <= 260) { add(parte); continue; }
        for (const pedazo of parte.match(/(?:\S+\s*){1,30}/g) || []) add(pedazo);
      }
    }
    if (cur) out.push(cur);
    return out;
  }
  function aiSpeakUi(){
    document.querySelectorAll('[data-ai-speak]').forEach(b => {
      const on = chat.speaking === parseInt(b.dataset.aiSpeak);
      b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on));
      b.textContent = on ? '⏹ Parar' : '🔊 Escuchar';
    });
  }
  // Solo corta la voz si es la del asistente (no la de los ejercicios).
  function aiSpeakStop(){
    if (chat.speaking === null) return;
    chat.speaking = null; chat.speakSeq++;
    try { speechSynthesis.cancel(); } catch {}
    aiSpeakUi();
  }
  function aiSpeak(idx){
    if (!AI_TTS) return;
    if (chat.speaking === idx) return aiSpeakStop();
    aiSpeakStop();
    const fuente = idx < 0 ? AI_BIENVENIDA : chat.msgs[idx]?.text;
    const partes = aiChunks(aiSpeakText(fuente));
    if (!partes.length) return;
    try { if (speechSynthesis.speaking || speechSynthesis.pending) speechSynthesis.cancel(); } catch {}
    if (!sfVoice) sfVoice = pickSpanishVoice();
    chat.speaking = idx; const seq = ++chat.speakSeq;
    let i = 0;
    const next = () => {
      if (seq !== chat.speakSeq) return;
      if (i >= partes.length) { chat.speaking = null; aiSpeakUi(); return; }
      const u = new SpeechSynthesisUtterance(partes[i++]);
      if (sfVoice) { u.voice = sfVoice; u.lang = sfVoice.lang; } else { u.lang = 'es-AR'; }
      u.rate = isPlus60() ? 0.85 : 0.95; u.pitch = 1; u.volume = 1;
      let listo = false, guard = null;
      const fin = () => { if (listo) return; listo = true; clearTimeout(guard); next(); };
      u.onend = fin; u.onerror = fin;
      guard = setTimeout(fin, Math.max(6000, u.text.length * 120));
      currentUtterance = u;
      try { speechSynthesis.speak(u); } catch { fin(); }
    };
    next();
    aiSpeakUi();
  }
  /* ── Dictado por voz (para la pregunta o para el informe) ── */
  function aiMicUi(){
    [['chat', '#aiMic', '#aiListen'], ['report', '#aiRepMic', '#aiRepListen']].forEach(([t, btnSel, listenSel]) => {
      const on = chat.listening === t;
      const b = $(btnSel);
      if (b) {
        b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on));
        if (t === 'report') b.textContent = on ? '⏹ Terminé de leer' : '🎤 Leé tu informe en voz alta';
        else { b.textContent = on ? '⏹' : '🎤'; b.setAttribute('aria-label', on ? 'Terminar de dictar' : 'Hablar en vez de escribir'); }
      }
      const l = $(listenSel); if (l) l.hidden = !on;
    });
  }
  function aiMicStop(){
    if (!chat.listening && !aiRec) return;
    chat.listening = false;
    const r = aiRec; aiRec = null;
    if (r) { try { r.stop(); } catch {} }
    aiMicUi();
  }
  function aiMicToggle(target){
    if (!AI_SR) return;
    if (chat.listening) { const era = chat.listening; aiMicStop(); if (era === target) return; }
    const sel = AI_INPUTS[target];
    if (!$(sel)) return;
    aiSpeakStop();
    let rec;
    try { rec = new AI_SR(); } catch { toast('Tu navegador no permite dictar. Usá el micrófono del teclado.'); return; }
    rec.lang = 'es-AR'; rec.interimResults = true; rec.continuous = false; rec.maxAlternatives = 1;
    const max = target === 'report' ? AI_REP_MAX : 4000;
    // Cada tramo de voz se agrega al final de lo que ya está escrito.
    let base = '', heard = false;
    const startTramo = () => { const v = $(sel)?.value || ''; base = v && !/\s$/.test(v) ? v + ' ' : v; heard = false; };
    rec.onresult = e => {
      const input = $(sel); if (!input) return aiMicStop();
      let txt = '';
      for (let i = 0; i < e.results.length; i++) txt += e.results[i][0].transcript;
      heard = heard || txt.trim().length > 0;
      input.value = (base + txt).slice(0, max);
      if (target === 'report') chat.repDraft = input.value; else { chat.draft = input.value; aiAutosize(input); }
    };
    rec.onerror = e => {
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed') toast('Para dictar, permití el micrófono en tu navegador.');
      else if (e.error === 'network') toast('El dictado necesita internet. Probá de nuevo.');
      else if (e.error === 'no-speech' && !heard) toast('No te escuché. Tocá 🎤 y probá de nuevo.');
      if (e.error !== 'no-speech' && e.error !== 'aborted') { chat.listening = false; }
    };
    rec.onend = () => {
      // Si sigue escuchando y en este tramo habló, arranca otro tramo para que pueda leer el informe entero.
      if (chat.listening === target && aiRec === rec && heard && $(sel)) { startTramo(); try { rec.start(); return; } catch {} }
      if (aiRec === rec) { aiRec = null; chat.listening = false; aiMicUi(); }
    };
    aiRec = rec; chat.listening = target; startTramo();
    try { rec.start(); } catch { aiRec = null; chat.listening = false; toast('No pudimos usar el micrófono. Probá de nuevo.'); }
    aiMicUi();
    $(sel)?.focus({ preventScroll: true });
  }
  function bindAssistantDynamic(){
    document.querySelectorAll('[data-ai-chip]').forEach(b => b.onclick = () => aiSendChat(AI_SUGERENCIAS[parseInt(b.dataset.aiChip)]));
    document.querySelectorAll('[data-ai-rm]').forEach(b => b.onclick = () => { chat.files.splice(parseInt(b.dataset.aiRm), 1); aiRefresh(); });
    document.querySelectorAll('[data-ai-speak]').forEach(b => b.onclick = () => aiSpeak(parseInt(b.dataset.aiSpeak)));
    document.querySelectorAll('[data-ai-relogin]').forEach(b => b.onclick = async () => {
      aiMicStop(); aiSpeakStop();
      await logout(true);
      state.authView = 'login'; go('login');
    });
  }
  function bindAssistant(){
    const form = $('#aiForm'); if (!form) return;
    const input = $('#aiInput'), rep = $('#aiRepText');
    form.onsubmit = e => { e.preventDefault(); aiSendChat(); };
    const micBtn = $('#aiMic'); if (micBtn) micBtn.onclick = () => aiMicToggle('chat');
    const repMic = $('#aiRepMic'); if (repMic) repMic.onclick = () => aiMicToggle('report');
    const cam = $('#aiCam'), file = $('#aiFile');
    $('#aiCamBtn').onclick = () => cam.click();
    $('#aiFileBtn').onclick = () => file.click();
    [cam, file].forEach(el => el.onchange = async () => { const list = [...el.files]; el.value = ''; await aiAddFiles(list); });
    $('#aiRepSend').onclick = aiSendReport;
    rep.addEventListener('input', () => { chat.repDraft = rep.value; });
    const voz = $('#aiVoz');
    if (voz) voz.onchange = () => { chat.autoVoice = voz.checked; store.set('ai_voz', chat.autoVoice); if (!voz.checked) aiSpeakStop(); else aiUnlockVoice(); };
    input.addEventListener('input', () => { chat.draft = input.value; aiAutosize(input); });
    input.addEventListener('keydown', e => {
      if (e.key === 'Enter' && !e.shiftKey && window.matchMedia('(pointer:fine)').matches) { e.preventDefault(); aiSendChat(); }
    });
    aiAutosize(input);
    bindAssistantDynamic();
  }

  /* ══════════════════════════════════════
     BIND PAGE EVENTS
  ══════════════════════════════════════ */
  function bindPage() {
    // Cuerpo y botones de zona (el cuerpo también se usa con teclado: Enter o espacio)
    document.querySelectorAll('[data-zone]').forEach(b=>{
      const open=()=>go('zone',{currentZone:b.dataset.zone,currentPath:null});
      b.onclick=open;
      if(b.tagName.toLowerCase()==='g') b.addEventListener('keydown',e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();open();}});
    });
    document.querySelectorAll('[data-open-path]').forEach(b=>b.onclick=()=>openPath(b.dataset.openPath));
    document.querySelectorAll('[data-back-zone]').forEach(b=>b.onclick=()=>{const z=b.dataset.backZone; if(z) go('zone',{currentZone:z,currentPath:null}); else go('dashboard');});
    document.querySelectorAll('[data-exercise]').forEach(b=>b.onclick=()=>{ if(b.dataset.locked==='true') return premiumModal(); const id=b.dataset.exercise,ctx=contextForExercise(id); go('exercise',{currentExercise:id,currentRegion:state.currentRegion||ctx.region.id,currentPath:state.currentPath||ctx.path.id,phase:0,seconds:30}); });
    document.querySelectorAll('[data-session]').forEach(b=>b.onclick=()=>{
      if(b.dataset.unlocked==='false') return premiumModal();
      const sessionId = b.dataset.session;
      const weekNum = parseInt(b.dataset.week);
      // Desde Mi última sesión el botón trae su programa (data-path)
      if (b.dataset.path) { state.currentPath = b.dataset.path; state.currentRegion = regionOfPath(b.dataset.path); state.currentZone = zoneOfPath(b.dataset.path); }
      const program = state.programs[state.currentPath];
      const week = program?.weeks.find(w => w.number === weekNum);
      const session = week?.sessions.find(s => s.id === sessionId);
      if (!session) return;
      if (b.dataset.warn === 'true') {
        if (!confirm(`Recomendamos completar ${week._phase ? 'la fase anterior' : 'la semana anterior'} antes de esta. ¿Querés continuar igual?`)) return;
      }
      startSession(session, week);
    });
    $('[data-exercise-back]')?.addEventListener('click',()=>{ if(state.sessionQueue.length){state.sessionQueue=[];state.sessionIndex=0;state.currentSession=null;} go('pathology'); });
    $('[data-play]')?.addEventListener('click',toggleLoop); $('[data-voice]')?.addEventListener('click',toggleVoice); $('[data-complete]')?.addEventListener('click',completeExercise); $('[data-favorite]')?.addEventListener('click',toggleFavorite);
    // NO iniciar la guía automáticamente — el paciente decide cuándo empezar tocando "Empezar"
    if(state.view==='exercise') bindExercise();
    document.querySelectorAll('[data-score]').forEach(input=>input.oninput=()=>{
      state.scores[input.dataset.score]=Number(input.value);
      store.set('scores',state.scores);
      input.nextElementSibling.textContent=input.value+(input.dataset.score==='eva'?'':'%');
      clearTimeout(state.scoreTimer);
      state.scoreTimer=setTimeout(()=>saveProfile({scores:state.scores}),1000);
    });
  }
  function openPath(pathId) {
    if (!pathById(pathId)) return go('dashboard');
    store.set('openedPath', pathId);
    go('pathology', { currentPath: pathId, currentRegion: regionOfPath(pathId), currentZone: zoneOfPath(pathId) });
  }
  function startSession(session, week) {
    if (state.currentPath) store.set('lastPath', state.currentPath);
    state.sessionQueue = session.exercises.slice();
    state.sessionIndex = 0;
    state.currentSession = session;
    state.currentWeek = week;
    // Sin ventana de dolor al empezar: entra directo al primer ejercicio (el dolor se pregunta al terminar)
    go('exercise', { currentExercise: state.sessionQueue[0], phase: 0, seconds: 30 });
  }

  /* ══════ DOLOR AL TERMINAR LA SESIÓN (un toque, se guarda en pain_log como antes) ══════ */
  function askPainAfter(pathId, onDone) {
    const layer = document.createElement('div'); layer.className = 'modal-layer';
    const btns = Array.from({ length: 11 }, (_, n) => `<button class="pain-btn" data-pain="${n}" style="--pain-h:${Math.round(150 - n * 15)}" aria-label="Dolor ${n} de 10">${n}</button>`).join('');
    layer.innerHTML = `<div class="modal pain-modal" role="dialog" aria-modal="true" aria-labelledby="painTitle">
      <h2 id="painTitle">¿Cómo te quedó el dolor?</h2>
      <p class="muted">Tocá un número. 0 es nada de dolor y 10 el peor dolor.</p>
      <div class="pain-grid">${btns}</div>
      <div class="pain-ends"><span>Nada</span><span>El peor</span></div>
      <div class="modal-actions"><button class="btn btn-ghost" data-pain-skip>Prefiero no marcar</button></div>
    </div>`;
    document.body.append(layer);
    layer.querySelectorAll('[data-pain]').forEach(b => b.onclick = async () => {
      const score = Number(b.dataset.pain);
      layer.remove();
      if (state.user && pathId) { try { await sb.from('pain_log').insert({ user_id: state.user.id, pathology_id: pathId, score }); } catch {} }
      if (pathId) { if (!state.painLog[pathId]) state.painLog[pathId] = []; state.painLog[pathId].push({ score, created_at: new Date().toISOString() }); }
      onDone(score);
    });
    layer.querySelector('[data-pain-skip]').onclick = () => { layer.remove(); onDone(null); };
  }

  async function loadPainLog() {
    if (!state.user) return;
    try {
      const { data } = await sb.from('pain_log').select('pathology_id,score,created_at').eq('user_id', state.user.id).order('created_at', { ascending: true });
      state.painLog = {};
      (data || []).forEach(e => {
        if (!state.painLog[e.pathology_id]) state.painLog[e.pathology_id] = [];
        state.painLog[e.pathology_id].push(e);
      });
    } catch { state.painLog = {}; }
  }

  /* ══════════════════════════════════════
     HELPERS (sin cambios)
  ══════════════════════════════════════ */
  function regionById(id){return state.regions.find(r=>r.id===id)}
  function pathById(id){for(const r of state.regions){const p=r.pathologies.find(x=>x.id===id);if(p)return p}return null}
  function contextForExercise(id){for(const region of state.regions){for(const path of region.pathologies){const index=path.ex.indexOf(id);if(index>=0)return{region,path,index}}}return{region:state.regions[0],path:state.regions[0].pathologies[0],index:0}}
  /* ══════ GUÍA POR PASOS (voz + resaltado) ══════
     Cambios 16/12/2026 (se conservan los arreglos de voz de la mañana):
     - La guía recorre TODOS los pasos (antes la voz solo llegaba a 2 o 3 de los 5).
     - Cada paso se dice UNA sola vez y la guía no avanza hasta que la voz termina.
     - El paso que se está diciendo se resalta y la pantalla lo sigue solo.
     - Si el paso dice "mantené X segundos", aparece una cuenta regresiva grande antes de seguir.
     - Elige la mejor voz en español que tenga el celular o la compu (prefiere Argentina / Latinoamérica y voces "naturales").
     - +60 habla un poco más lento y deja más tiempo entre pasos.
     - Sin voz, la guía avanza sola dando tiempo para leer; también se puede ir paso a paso con ◀ ▶. */
  const LOOP_HOLD_MS = 2400;    // pausa después de cada paso, para hacer el movimiento
  const LOOP_HOLD_MS_60 = 3400; // pausa más larga para +60
  const READ_MS_PER_CHAR = 70;  // sin voz: tiempo de lectura por letra
  const VOICE_RATE = 0.8;       // velocidad de voz general
  const VOICE_RATE_60 = 0.74;   // velocidad de voz para el módulo +60
  const MAX_HOLD_S = 90;        // tope de la cuenta regresiva (en segundos)
  let loopToken = 0;
  let sfVoice = null, currentUtterance = null; // la referencia evita que Chrome "pierda" la voz antes de terminar

  function pickSpanishVoice() {
    if (!('speechSynthesis' in window)) return null;
    const voices = speechSynthesis.getVoices() || [];
    let best = null, bestScore = -1;
    for (const v of voices) {
      const lang = String(v.lang || '').toLowerCase().replace('_', '-');
      if (!lang.startsWith('es')) continue;
      const name = String(v.name || '').toLowerCase();
      let score = 10;
      if (lang === 'es-ar') score += 40;
      else if (['es-419', 'es-us', 'es-mx', 'es-uy', 'es-cl', 'es-co', 'es-pe'].includes(lang)) score += 25;
      else if (lang === 'es-es') score += 5;
      if (/natural|neural|online|enhanced|premium|mejorad/.test(name)) score += 50;
      if (/google/.test(name)) score += 20;
      if (/paulina|m[oó]nica|elena|dalia|helena|sabina|valentina|marisol|elvira/.test(name)) score += 15;
      if (/espeak|compact/.test(name)) score -= 40;
      if (score > bestScore) { best = v; bestScore = score; }
    }
    return best;
  }
  if ('speechSynthesis' in window) {
    sfVoice = pickSpanishVoice();
    try { speechSynthesis.addEventListener('voiceschanged', () => { sfVoice = pickSpanishVoice(); }); } catch {}
  }
  function speak(text, onDone) {
    let finished = false, guard = null;
    const done = () => { if (finished) return; finished = true; clearTimeout(guard); if (onDone) onDone(); };
    try { if (speechSynthesis.speaking || speechSynthesis.pending) speechSynthesis.cancel(); } catch {}
    if (!sfVoice) sfVoice = pickSpanishVoice();
    const u = new SpeechSynthesisUtterance(text);
    if (sfVoice) { u.voice = sfVoice; u.lang = sfVoice.lang; } else { u.lang = 'es-AR'; }
    u.rate = isPlus60() ? VOICE_RATE_60 : VOICE_RATE;
    u.pitch = 1; u.volume = 1;
    u.onend = done; u.onerror = done;
    currentUtterance = u;
    // Red de seguridad: si el navegador nunca avisa que terminó, seguimos igual (calculado largo, para no cortar la frase)
    guard = setTimeout(done, Math.max(5000, Math.round(text.length * 90 / u.rate) + 2000));
    speechSynthesis.speak(u);
  }
  function voiceAvailable() { return state.voiceOn !== false && 'speechSynthesis' in window; }
  function guideSteps() {
    const ex = state.exercises[state.currentExercise] || {};
    return (ex.steps && ex.steps.length) ? ex.steps : [ex.position || ex.name || ''];
  }
  // Texto para la voz: el paso completo, sin paréntesis largos ni comillas que la voz lee raro
  function voiceText(t) { return String(t || '').replace(/[“”"']/g, '').replace(/\s+/g, ' ').trim(); }
  // "Mantené 5 segundos", "sostené 10 seg" → 5 / 10. Si no hay pausa sostenida, 0.
  function holdSeconds(t) {
    const m = String(t || '').match(/(mant[eé]n|sost[eé]n|aguant|qued[aá]te)[^.]*?(\d{1,2})\s*(segundos|seg\b|s\b)/i);
    return m ? Math.min(MAX_HOLD_S, parseInt(m[2], 10)) : 0;
  }
  function paintStep(speaking) {
    const items = document.querySelectorAll('.ex-step');
    items.forEach((el, i) => {
      el.classList.toggle('act', i === state.phase);
      el.classList.toggle('done', i < state.phase);
      el.classList.toggle('speaking', i === state.phase && !!speaking);
      if (i === state.phase) el.setAttribute('aria-current', 'step'); else el.removeAttribute('aria-current');
      if (i !== state.phase) { const c = el.querySelector('.ex-count'); if (c) c.textContent = ''; }
    });
    const cur = items[state.phase];
    if (cur && state.player) {
      const r = cur.getBoundingClientRect();
      if (r.top < 90 || r.bottom > window.innerHeight - 110) cur.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }
  function setPlayButton(txt) { const b = $('[data-play]'); if (b) b.textContent = txt; }
  function runLoopPhase() {
    const my = ++loopToken;
    const steps = guideSteps();
    if (state.phase >= steps.length) state.phase = 0;
    const text = steps[state.phase];
    const done = $('#exDoneMsg'); if (done) done.hidden = true;
    const holdMs = isPlus60() ? LOOP_HOLD_MS_60 : LOOP_HOLD_MS;
    const secs = holdSeconds(text);
    const next = () => {
      if (my !== loopToken || !state.player) return;
      clearTimeout(state.loopTimer);
      state.loopTimer = setTimeout(() => {
        if (my !== loopToken || !state.player) return;
        if (state.phase + 1 < steps.length) { state.phase++; runLoopPhase(); }
        else finishGuide();
      }, holdMs);
    };
    const afterReading = () => {
      if (my !== loopToken || !state.player) return;
      paintStep(false);
      if (!secs) return next();
      // Cuenta regresiva grande en el paso: "mantené 5 segundos"
      const el = document.querySelectorAll('.ex-step')[state.phase];
      const c = el && el.querySelector('.ex-count');
      let left = secs;
      const tick = () => {
        if (my !== loopToken || !state.player) { if (c) c.textContent = ''; return; }
        if (c) c.textContent = left > 0 ? `⏱ ${left}` : '';
        if (left <= 0) { beep(880, .15); return next(); }
        left--; state.loopTimer = setTimeout(tick, 1000);
      };
      tick();
    };
    if (voiceAvailable() && text) {
      paintStep(true);
      speak(voiceText(text), afterReading);
    } else {
      paintStep(false);
      clearTimeout(state.loopTimer);
      const readMs = Math.max(isPlus60() ? 5500 : 4500, String(text).length * READ_MS_PER_CHAR * (isPlus60() ? 1.25 : 1));
      state.loopTimer = setTimeout(afterReading, readMs);
    }
  }
  function finishGuide() {
    state.player = false; loopToken++;
    state.phase = guideSteps().length; // todos marcados como hechos
    paintStep(false);
    setPlayButton('↻ Repetir');
    const done = $('#exDoneMsg');
    if (done) { done.hidden = false; done.scrollIntoView({ behavior: 'smooth', block: 'center' }); }
    if (voiceAvailable()) speak('Listo. Ahora repetí el movimiento las veces indicadas.');
  }
  function startLoop() {
    if (state.voiceOn === undefined) state.voiceOn = true;
    state.phase = 0; state.player = true;
    setPlayButton('Ⅱ Pausar');
    runLoopPhase();
  }
  function toggleLoop() {
    if (state.player) {
      clearPlayer();
      paintStep(false);
      setPlayButton('▶ Seguir');
    } else {
      if (state.phase >= guideSteps().length) state.phase = 0;
      state.player = true;
      setPlayButton('Ⅱ Pausar');
      runLoopPhase();
    }
  }
  // Ir a un paso (tocándolo o con ◀ ▶). Si la guía está andando, sigue desde ahí; si no, lo dice una vez.
  function goToStep(i) {
    const n = guideSteps().length;
    state.phase = Math.max(0, Math.min(n - 1, i));
    const done = $('#exDoneMsg'); if (done) done.hidden = true;
    if (state.player) { clearTimeout(state.loopTimer); runLoopPhase(); return; }
    loopToken++; clearTimeout(state.loopTimer);
    if ($('[data-play]') && /Repetir/.test($('[data-play]').textContent)) setPlayButton('▶ Seguir');
    if (voiceAvailable()) {
      const my = loopToken;
      paintStep(true);
      speak(voiceText(guideSteps()[state.phase]), () => { if (my === loopToken) paintStep(false); });
    } else {
      try { if ('speechSynthesis' in window) speechSynthesis.cancel(); } catch {}
      paintStep(false);
    }
  }
  function toggleVoice() {
    state.voiceOn = state.voiceOn === undefined ? false : !state.voiceOn;
    const btn = $('[data-voice]');
    if (btn) btn.textContent = state.voiceOn ? '🔊' : '🔇';
    toast(state.voiceOn ? 'Voz activada' : 'Voz apagada: la guía sigue con el texto');
    if (!state.voiceOn && 'speechSynthesis' in window) speechSynthesis.cancel();
    if (state.player) { loopToken++; clearTimeout(state.loopTimer); runLoopPhase(); }
    else paintStep(false);
  }
  function zoomPhase(i) {
    const imgs = imagesFor(state.currentExercise) || [];
    const labels = phaseLabels(imgs.length);
    if (!imgs[i]) return;
    const layer = document.createElement('div'); layer.className = 'modal-layer ph-zoom';
    layer.innerHTML = `<div class="ph-zoom-box"><img src="${imgs[i]}" alt=""><p>${imgs.length>1?(i+1)+' · ':''}${labels[i]}</p><div class="ph-zoom-nav">${imgs.length>1?`<button class="btn btn-light" data-zprev ${i===0?'disabled':''}>◀ Anterior</button>`:''}<button class="btn btn-primary" data-zclose>✕ Cerrar</button>${imgs.length>1?`<button class="btn btn-light" data-znext ${i===imgs.length-1?'disabled':''}>Siguiente ▶</button>`:''}</div></div>`;
    document.body.append(layer);
    const close = () => layer.remove();
    layer.addEventListener('click', e => { if (e.target === layer) close(); });
    layer.querySelector('[data-zclose]').onclick = close;
    const p = layer.querySelector('[data-zprev]'), nx = layer.querySelector('[data-znext]');
    if (p) p.onclick = () => { close(); zoomPhase(i - 1); };
    if (nx) nx.onclick = () => { close(); zoomPhase(i + 1); };
  }
  function bindExercise() {
    try { if ('speechSynthesis' in window) speechSynthesis.cancel(); } catch {}
    loopToken++; clearTimeout(state.loopTimer);
    state.player = false; state.phase = 0;
    paintStep(false);
    $('[data-prev]')?.addEventListener('click', () => goToStep(state.phase - 1));
    $('[data-next]')?.addEventListener('click', () => goToStep(state.phase + 1));
    document.querySelectorAll('.ex-step').forEach(el => {
      const go2 = () => goToStep(Number(el.dataset.step));
      el.addEventListener('click', go2);
      el.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go2(); } });
    });
    document.querySelectorAll('[data-zoom]').forEach(b => b.addEventListener('click', () => zoomPhase(Number(b.dataset.zoom))));
  }
  function clearPlayer(){ state.player=false; loopToken++; clearTimeout(state.loopTimer); if('speechSynthesis'in window)speechSynthesis.cancel(); }
  function beep(freq=720,duration=.18){try{const C=window.AudioContext||window.webkitAudioContext,a=new C(),o=a.createOscillator(),g=a.createGain();o.frequency.value=freq;o.type='sine';g.gain.setValueAtTime(.12,a.currentTime);g.gain.exponentialRampToValueAtTime(.001,a.currentTime+duration);o.connect(g).connect(a.destination);o.start();o.stop(a.currentTime+duration)}catch{}}
  async function completeExercise(){
    const item={id:state.currentExercise,at:Date.now()};
    state.history.push(item);store.set('history',state.history);
    if(state.user){try{await sb.from('exercise_progress').insert({user_id:state.user.id,exercise_id:state.currentExercise,pathology_id:state.currentPath||'',duration_seconds:Math.max(0,30-state.seconds)})}catch{}}
    clearPlayer();beep(760,.18);setTimeout(()=>beep(980,.25),170);
    // ¿Estamos dentro de una sesión guiada?
    if (state.sessionQueue.length > 0 && state.currentSession) {
      state.sessionIndex++;
      if (state.sessionIndex < state.sessionQueue.length) {
        const next = state.sessionIndex + 1;
        const total = state.sessionQueue.length;
        showSessionModal(`Ejercicio ${state.sessionIndex} de ${total} completado`, `Siguiente: ejercicio ${next} de ${total}`, [
          {text: 'Pasar al siguiente', primary: true, action: () => { const nextId = state.sessionQueue[state.sessionIndex]; go('exercise', {currentExercise: nextId, phase: 0, seconds: 30}); }},
          {text: 'Pausar sesión', action: () => { /* queda parado en este ejercicio */ }}
        ]);
      } else {
        // Sesión completa
        const doneSessionId = state.currentSession.id;
        if (!state.completedSessions.includes(doneSessionId)) {
          state.completedSessions.push(doneSessionId);
          store.set('completedSessions', state.completedSessions);
          if (state.user) { try { await saveProfile({ completed_sessions: state.completedSessions }); } catch {} }
        }
        state.sessionQueue = []; state.sessionIndex = 0; state.currentSession = null; state.currentWeek = null;
        askPainAfter(state.currentPath, (score) => {
          const high = score !== null && score >= 7;
          const msg = high
            ? 'Marcaste dolor alto. La próxima vez probá <b>Más suave</b>. Si el dolor no baja en unos días, consultá a tu médico.'
            : 'Buen trabajo. Descansá y volvé mañana para la próxima.<br><br>¿Conocés a alguien con el mismo problema? Pasale SpineFlow: puede empezar gratis.';
          showSessionModal('✅ ¡Sesión completada!', msg, [
            {text: 'Volver al programa', primary: true, action: () => go('pathology')},
            {text: '💬 Compartí SpineFlow', share: true, action: () => { go('pathology'); openShare(); }}
          ]);
        });
      }
    } else {
      toast('Ejercicio completado y guardado');
    }
  }
  function showSessionModal(title, text, actions) {
    const layer = document.createElement('div'); layer.className = 'modal-layer';
    const btns = actions.map((a,i)=>`<button class="btn ${a.primary?'btn-primary':(a.share?'btn-whatsapp':'btn-light')}" data-action="${i}">${a.text}</button>`).join('');
    layer.innerHTML = `<div class="modal"><h2>${title}</h2><p class="muted">${text}</p><div class="modal-actions">${btns}</div></div>`;
    document.body.append(layer);
    layer.querySelectorAll('[data-action]').forEach(b => b.onclick = () => { const i = parseInt(b.dataset.action); layer.remove(); actions[i].action(); });
  }
  async function toggleFavorite(){
    const id=state.currentExercise,i=state.favorites.indexOf(id);
    if(i>=0)state.favorites.splice(i,1);else state.favorites.push(id);
    store.set('favorites',state.favorites);
    if(state.user) await saveProfile({favorites:state.favorites});
    render();toast(i>=0?'Eliminado de favoritos':'Guardado en favoritos');
  }
  function premiumModal(){
    if(state.premium){
      const layer=document.createElement('div');layer.className='modal-layer';
      layer.innerHTML=`<div class="modal"><span class="pill pill-premium">SpineFlow Premium</span><h2>Tu plan está activo</h2><p class="muted">Tenés acceso completo a los 100 ejercicios y las 14 patologías. Si necesitás gestionar tu suscripción, ingresá a tu cuenta de Mercado Pago.</p><div class="modal-actions"><button class="btn btn-light" data-close>Cerrar</button></div></div>`;
      document.body.append(layer);$('[data-close]',layer).onclick=()=>layer.remove();
    } else {
      window.location.href='/planes.html';
    }
  }
  function toast(message){document.querySelector('.toast')?.remove();const el=document.createElement('div');el.className='toast';el.textContent=message;document.body.append(el);setTimeout(()=>el.remove(),2800)}
  init();
})();
