'use strict';

const $ = (id) => document.getElementById(id);
const DEFAULTS = { focus: 25, short: 5, long: 15, every: 4, goal: 120, auto: false, sound: true };
const LIMITS = { focus: [1, 180], short: [1, 60], long: [1, 90], every: [1, 12], goal: [1, 960] };
const NAMES = { focus: 'Focus', short: 'Short break', long: 'Long break' };
const KEY = 'focus-ledger';

const APP_TITLE = 'Serein — Focus Atelier';

let settings = { ...DEFAULTS };
let sessions = [];            // { id, end (ms), min, task }
let timer = { mode: 'focus', running: false, left: 25 * 60000, total: 25 * 60000, endAt: 0, id: 0, cycle: 0 };
let selected = dayKey(Date.now());
let showExample = false;
let loaded = false;
let audio = null;
let chartStyle = 'columns';
let hoverHour = null;

/* ---------- helpers ---------- */
function dayKey(ms) {                       // local date, not UTC
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
function daysAgo(n) {
  const d = new Date();
  d.setHours(12, 0, 0, 0);
  d.setDate(d.getDate() - n);
  return d.getTime();
}
const readJSON = (k) => { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } };
const writeJSON = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch { return false; } };
const total = (list) => list.reduce((sum, s) => sum + s.min, 0);
const duration = (m) => (m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`);
const note = (text) => {
  const el = $('storeNote');
  if (el) el.textContent = text;
  else if (text && $('message')) $('message').textContent = text;
};

function cleanSettings(raw) {
  const out = { ...DEFAULTS };
  for (const [k, [lo, hi]] of Object.entries(LIMITS)) {
    const n = Math.round(Number(raw?.[k]));
    if (n >= lo && n <= hi) out[k] = n;
  }
  for (const k of ['auto', 'sound']) if (typeof raw?.[k] === 'boolean') out[k] = raw[k];
  return out;
}
const validSession = (s) => s && Number.isFinite(s.id) && Number.isFinite(s.end) && Number.isFinite(s.min);

/* ---------- storage ----------
   Uses the hosted per-user database when the page provides one,
   otherwise this browser's localStorage. */
const added = new Map();      // not yet confirmed by the database
const removed = new Set();
let remote = null;
let markReady;
const ready = new Promise((resolve) => { markReady = resolve; });
let queue = ready;

function loadLocal() {
  const data = readJSON(KEY) || {};
  sessions = (data.sessions || []).filter(validSession);
  settings = cleanSettings(data.settings);
}
function saveLocal() {
  const ok = writeJSON(KEY, { sessions, settings });
  if (!ok) note('This browser is blocking storage, so sessions will be lost on reload.');
}

// Database writes run one at a time, after the first load has finished.
function write(job) {
  queue = queue.then(async () => {
    if (!remote) return saveLocal();
    await job(remote);
  }).catch(() => note('Could not save your last change. Check your connection and reload.'));
}
const saveDay = (day) => write((col) => {
  const items = sessions.filter((s) => dayKey(s.end) === day);
  return items.length ? col.doc(day).set({ items }) : col.doc(day).delete();
});
const saveSettings = () => write((col) => col.doc('settings').set({ ...settings }));

function finishLoading() {
  loaded = true;
  markReady();
  $('save').disabled = false;
  if (!timer.running && timer.left === timer.total) setMode(timer.mode);
  fillSettings();
  render();
}

async function initStorage() {
  let db = null, user = null;
  if (window.claude?.use) {
    [db, user] = await Promise.all([window.claude.use('db'), window.claude.use('user')]);
  }
  const uid = db && user ? await user.id() : null;
  if (!uid) {
    const pending = sessions;
    loadLocal();
    sessions = [...sessions, ...pending.filter((p) => !sessions.some((s) => s.id === p.id))];
    if (pending.length) saveLocal();
    finishLoading();
    return;
  }
  remote = db.collection(`data/users/${uid}`);
  const timeout = setTimeout(() => note('Still loading your saved sessions…'), 10000);
  remote.onSnapshot((snap) => {
    clearTimeout(timeout);
    const found = new Map();
    for (const doc of snap.docs) {
      const data = doc.data();
      if (doc.id === 'settings') settings = cleanSettings(data);
      else for (const s of data?.items || []) if (validSession(s)) found.set(s.id, s);
    }
    for (const id of added.keys()) if (found.has(id) && !snap.metadata.hasPendingWrites) added.delete(id);
    for (const [id, s] of added) found.set(id, s);
    for (const id of removed) found.delete(id);
    sessions = [...found.values()];
    note('Saved privately to your account.');
    if (!loaded) finishLoading(); else render();
  }, () => note('Could not load your saved sessions. Reload to try again.'));
}

function addSession(s) {
  if (sessions.some((x) => x.id === s.id)) return;
  sessions.push(s);
  added.set(s.id, s);
  saveDay(dayKey(s.end));
}
function deleteSession(s) {
  sessions = sessions.filter((x) => x.id !== s.id);
  added.delete(s.id);
  removed.add(s.id);
  saveDay(dayKey(s.end));
  render();
}

/* ---------- timer ---------- */
const saveTimer = () => writeJSON(`${KEY}-timer`, { ...timer, task: $('task').value });

function setMode(mode) {
  const ms = settings[mode] * 60000;
  Object.assign(timer, { mode, running: false, left: ms, total: ms, endAt: 0, id: 0 });
  saveTimer();
  renderTimer();
}
function start() {
  if (settings.sound) {                     // audio must be unlocked by a click
    try { audio ||= new AudioContext(); audio.resume(); } catch { audio = null; }
  }
  timer.id ||= Date.now();
  timer.endAt = Date.now() + timer.left;
  timer.running = true;
  $('message').textContent = '';
  saveTimer();
  renderTimer();
}
function pause() {
  timer.left = Math.max(0, timer.endAt - Date.now());
  timer.running = false;
  saveTimer();
  renderTimer();
}
// The remaining time comes from the clock, so background tabs cannot drift.
function tick() {
  if (!timer.running) return;
  timer.left = Math.max(0, timer.endAt - Date.now());
  if (timer.left === 0) complete(timer.endAt, false);
  else renderTimer();
}
function complete(end, early) {
  const wasFocus = timer.mode === 'focus';
  const minutes = Math.floor((timer.total - (early ? timer.left : 0)) / 60000);
  const late = Date.now() - end > 5000;
  let next = 'focus';
  if (wasFocus) {
    addSession({ id: timer.id, end, min: minutes, task: $('task').value.trim() });
    timer.cycle += 1;
    next = timer.cycle % settings.every === 0 ? 'long' : 'short';
  }
  if (!early && !late) chime();
  setMode(next);
  $('message').textContent = wasFocus
    ? `Logged ${minutes} min of focus. ${NAMES[next]} is next.`
    : 'Break over. Ready to focus.';
  if (settings.auto && !early && !late) start();
  render();
}
function chime() {
  if (!settings.sound || !audio) return;
  [660, 880].forEach((freq, i) => {
    const osc = audio.createOscillator();
    const gain = audio.createGain();
    const at = audio.currentTime + i * 0.25;
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.2, at);
    gain.gain.exponentialRampToValueAtTime(0.001, at + 0.5);
    osc.connect(gain).connect(audio.destination);
    osc.start(at);
    osc.stop(at + 0.5);
  });
}

function renderTimer() {
  const secs = Math.ceil(timer.left / 1000);
  const text = `${String(Math.floor(secs / 60)).padStart(2, '0')}:${String(secs % 60).padStart(2, '0')}`;
  $('clock').textContent = text;
  $('progress').style.width = `${100 * (1 - timer.left / timer.total)}%`;
  $('startBtn').disabled = timer.running;
  $('stopBtn').disabled = !timer.running;
  const [, hi] = LIMITS[timer.mode];
  $('customMinutes').max = String(hi);
  if (document.activeElement !== $('customMinutes')) {
    $('customMinutes').value = String(settings[timer.mode]);
  }
  $('finish').disabled = !(timer.mode === 'focus' && timer.total - timer.left >= 60000);
  $('phaseLabel').textContent = timer.mode === 'focus'
    ? `Session ${(timer.cycle % settings.every) + 1} of ${settings.every} before a long break`
    : `${NAMES[timer.mode]}. Step away from the screen.`;
  document.querySelector('.app').classList.toggle('resting', timer.mode !== 'focus');
  for (const b of document.querySelectorAll('[data-mode]')) {
    b.setAttribute('aria-pressed', String(b.dataset.mode === timer.mode));
  }
  document.title = timer.running ? `${text} · ${NAMES[timer.mode]} — Serein` : APP_TITLE;
}

/* ---------- analytics ---------- */
function exampleSessions() {
  const out = [];
  [[9, 11, 14], [10, 15], [], [9, 10, 14, 16, 20], [11, 15, 17], [9, 13], [10, 11, 15, 19]]
    .forEach((hours, i) => hours.forEach((h) => {
      const d = new Date(daysAgo(6 - i));
      d.setHours(h, 40);
      out.push({ id: d.getTime(), end: d.getTime(), min: 25, task: 'Example session' });
    }));
  return out.filter((s) => s.end <= Date.now());
}
const shown = () => (showExample ? exampleSessions() : sessions);
const onDay = (list, day) => list.filter((s) => dayKey(s.end) === day);

function streak(list) {
  const days = new Set(list.filter((s) => s.min > 0).map((s) => dayKey(s.end)));
  let i = days.has(dayKey(daysAgo(0))) ? 0 : 1;   // today may still be in progress
  let count = 0;
  while (days.has(dayKey(daysAgo(i)))) { count += 1; i += 1; }
  return count;
}

function renderWeek(list) {
  const today = dayKey(Date.now());
  const days = [6, 5, 4, 3, 2, 1, 0].map((n) => {
    const ms = daysAgo(n);
    return { ms, key: dayKey(ms), min: total(onDay(list, dayKey(ms))) };
  });
  const weekSum = days.reduce((sum, d) => sum + d.min, 0);
  $('weekTotal').textContent = `${duration(weekSum)} total`;
  const max = Math.max(settings.goal, ...days.map((d) => d.min));
  $('week').replaceChildren(...days.map((d) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.setAttribute('aria-pressed', String(d.key === selected));
    if (d.min >= settings.goal) button.classList.add('goal-hit');
    const date = new Date(d.ms);
    const dayName = date.toLocaleDateString(undefined, { weekday: 'short' });
    button.setAttribute('aria-label', `${date.toDateString()}: ${d.min} minutes`);
    button.innerHTML = `<span class="value">${d.min}m</span>
      <span class="plot">
        <span class="rail"><span class="bar" style="height:${(100 * d.min) / max}%"></span></span>
      </span>
      <span class="day-name">${dayName}${d.key === today ? '<i class="day-dot" aria-hidden="true"></i>' : ''}</span>`;
    button.onclick = () => { selected = d.key; render(); };
    return button;
  }));
}

// Split each session across the clock hours it covered.
function minutesByHour(list) {
  const hours = new Array(24).fill(0);
  for (const s of list) {
    let t = s.end - s.min * 60000;
    while (t < s.end) {
      const next = new Date(t);
      next.setMinutes(60, 0, 0);
      const stop = Math.min(next.getTime(), s.end);
      if (dayKey(t) === dayKey(s.end)) hours[new Date(t).getHours()] += (stop - t) / 60000;
      t = stop;
    }
  }
  return hours;
}

function drawRoundBar(ctx, x, y, w, h, r) {
  if (h <= 0) return;
  const radius = Math.min(r, w / 2, h);
  ctx.beginPath();
  ctx.moveTo(x, y + h);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h);
  ctx.closePath();
  ctx.fill();
}

function drawHours(list) {
  const canvas = $('hours');
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (!width) return;
  const ratio = window.devicePixelRatio || 1;       // keeps the canvas sharp
  canvas.width = width * ratio;
  canvas.height = height * ratio;
  const ctx = canvas.getContext('2d');
  ctx.scale(ratio, ratio);
  const css = getComputedStyle(document.querySelector('.app'));
  const color = (name) => css.getPropertyValue(name).trim();

  const data = minutesByHour(list);
  const peakMin = Math.max(...data);
  const peakHour = data.findIndex((m) => m === peakMin);
  $('hourPeak').textContent = peakMin > 0
    ? `Peak: ${String(peakHour).padStart(2, '0')}:00 (${Math.round(peakMin)}m)`
    : 'Minutes focused per hour';

  const max = Math.max(30, Math.ceil(peakMin / 15) * 15);
  const left = 36, right = 10, top = 16, bottom = height - 26;
  const chartW = width - left - right;
  const chartH = bottom - top;
  const step = chartW / 24;

  ctx.font = '11px system-ui, sans-serif';
  ctx.textBaseline = 'middle';
  for (const value of [0, max / 2, max]) {
    const y = bottom - (value / max) * chartH;
    ctx.save();
    ctx.strokeStyle = color('--line');
    ctx.lineWidth = 1;
    if (value > 0) ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(left, Math.round(y) + 0.5);
    ctx.lineTo(width - right, Math.round(y) + 0.5);
    ctx.stroke();
    ctx.restore();
    ctx.fillStyle = color('--muted');
    ctx.textAlign = 'right';
    ctx.fillText(`${Math.round(value)}m`, left - 7, y);
  }

  const accent = color('--accent');
  const accent2 = color('--accent-2');
  const gold = color('--gold');
  const grad = ctx.createLinearGradient(0, top, 0, bottom);
  grad.addColorStop(0, accent2);
  grad.addColorStop(1, accent);

  if (chartStyle === 'curve') {
    const pts = data.map((m, h) => ({
      x: left + (h + 0.5) * step,
      y: bottom - (m / max) * chartH,
      m,
    }));
    const areaGrad = ctx.createLinearGradient(0, top, 0, bottom);
    areaGrad.addColorStop(0, color('--accent-soft'));
    areaGrad.addColorStop(1, 'rgba(0,0,0,0)');

    const traceCurve = () => {
      ctx.moveTo(pts[0].x, pts[0].y);
      for (let i = 0; i < pts.length - 1; i++) {
        const xc = (pts[i].x + pts[i + 1].x) / 2;
        const yc = (pts[i].y + pts[i + 1].y) / 2;
        ctx.quadraticCurveTo(pts[i].x, pts[i].y, xc, yc);
      }
      ctx.lineTo(pts[pts.length - 1].x, pts[pts.length - 1].y);
    };

    ctx.beginPath();
    ctx.moveTo(pts[0].x, bottom);
    ctx.lineTo(pts[0].x, pts[0].y);
    traceCurve();
    ctx.lineTo(pts[pts.length - 1].x, bottom);
    ctx.closePath();
    ctx.fillStyle = areaGrad;
    ctx.fill();

    ctx.beginPath();
    traceCurve();
    ctx.strokeStyle = accent;
    ctx.lineWidth = 2.5;
    ctx.stroke();

    pts.forEach((p, h) => {
      if (p.m > 0 || h === hoverHour) {
        ctx.beginPath();
        ctx.arc(p.x, p.y, h === hoverHour ? 5 : 3.2, 0, Math.PI * 2);
        ctx.fillStyle = h === hoverHour ? gold : accent;
        ctx.fill();
        ctx.strokeStyle = color('--panel');
        ctx.lineWidth = 1.5;
        ctx.stroke();
      }
    });
  } else {
    const gap = Math.max(2, Math.min(6, step * 0.28));
    const barW = Math.max(3, step - gap);
    data.forEach((min, h) => {
      const x = left + h * step + gap / 2;
      ctx.fillStyle = h === hoverHour ? color('--accent-soft') : color('--panel-2');
      drawRoundBar(ctx, x, top, barW, chartH, 5);

      const barHeight = (min / max) * chartH;
      if (barHeight > 0.5) {
        ctx.fillStyle = h === hoverHour ? gold : grad;
        drawRoundBar(ctx, x, bottom - barHeight, barW, barHeight, 5);
      }
    });
  }

  data.forEach((_, h) => {
    if (h % 4 === 0) {
      ctx.fillStyle = h === hoverHour ? color('--ink') : color('--muted');
      ctx.textAlign = 'center';
      ctx.fillText(`${String(h).padStart(2, '0')}:00`, left + (h + 0.5) * step, height - 10);
    }
  });

  if (hoverHour !== null && hoverHour >= 0 && hoverHour < 24) {
    const tip = $('hourTooltip');
    const mins = Math.round(data[hoverHour]);
    const xPos = left + (hoverHour + 0.5) * step;
    tip.textContent = `${String(hoverHour).padStart(2, '0')}:00–${String((hoverHour + 1) % 24).padStart(2, '0')}:00 · ${mins}m`;
    tip.style.left = `${Math.max(58, Math.min(width - 58, xPos))}px`;
    tip.hidden = false;
  } else {
    $('hourTooltip').hidden = true;
  }

  const busy = data.map((m, h) => (m ? `${h}:00, ${Math.round(m)} minutes` : '')).filter(Boolean);
  canvas.setAttribute('aria-label', busy.join('; ') || 'No focus time on this day');
}

function renderLog(list) {
  const rows = [...list].sort((a, b) => b.end - a.end).map((s) => {
    const li = document.createElement('li');
    const time = document.createElement('time');
    time.textContent = new Date(s.end).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const task = document.createElement('span');
    task.textContent = s.task || 'Untitled session';   // textContent blocks HTML injection
    const min = document.createElement('b');
    min.textContent = `${s.min}m`;
    li.append(time, task, min);
    if (!showExample) {
      const del = document.createElement('button');
      del.type = 'button';
      del.textContent = 'Delete';
      del.onclick = () => {                            // second click confirms
        if (del.textContent === 'Delete') {
          del.textContent = 'Confirm delete';
          setTimeout(() => { del.textContent = 'Delete'; }, 3000);
        } else deleteSession(s);
      };
      li.append(del);
    }
    return li;
  });
  if (!rows.length) {
    const li = document.createElement('li');
    li.className = 'muted';
    li.textContent = loaded ? 'No sessions on this day. Finish a focus timer and it appears here.' : 'Loading…';
    rows.push(li);
  }
  $('log').replaceChildren(...rows);
}

function render() {
  if (sessions.length) showExample = false;
  const list = shown();
  const day = onDay(list, selected);
  $('exampleBar').hidden = !loaded || sessions.length > 0;
  $('exampleText').textContent = showExample ? 'Showing made-up example data.' : 'No sessions yet.';
  $('example').textContent = showExample ? 'Hide example' : 'Preview with example data';
  $('sumMinutes').textContent = duration(total(day));
  $('sumCount').textContent = day.length;
  const goalPct = Math.round((100 * total(day)) / settings.goal);
  $('sumGoal').textContent = `${goalPct}%`;
  $('goalBar').style.width = `${Math.min(100, goalPct)}%`;
  const run = streak(list);
  $('sumStreak').textContent = `${run} ${run === 1 ? 'day' : 'days'}`;
  const label = selected === dayKey(Date.now()) ? 'Today' : new Date(`${selected}T12:00`).toDateString();
  $('dayTitle').textContent = `${label} by hour`;
  $('export').disabled = showExample || !sessions.length;
  renderWeek(list);
  drawHours(day);
  renderLog(day);
}

/* ---------- export ---------- */
async function exportCSV() {
  // A leading quote stops spreadsheets from running a task name as a formula.
  const cell = (v) => `"${String(v).replace(/^[=+\-@]/, "'$&").replace(/"/g, '""')}"`;
  const rows = [...sessions].sort((a, b) => a.end - b.end).map((s) =>
    [dayKey(s.end), new Date(s.end).toTimeString().slice(0, 5), s.min, cell(s.task)].join(','));
  const csv = ['date,ended_at,minutes,task', ...rows].join('\n');
  if (window.claude?.use) {
    const downloads = await window.claude.use('downloads');
    try {
      if (!downloads) throw new Error('unavailable');
      await downloads.save({ filename: 'focus-sessions.csv', data: csv });
    } catch (e) {
      if (e.code !== 'declined') $('message').textContent = 'Export is not available in this view.';
    }
    return;
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
  a.download = 'focus-sessions.csv';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/* ---------- wiring ---------- */
function fillSettings() {
  for (const k of Object.keys(LIMITS)) $(k).value = settings[k];
  $('auto').checked = settings.auto;
  $('sound').checked = settings.sound;
  if ($('customMinutes')) $('customMinutes').value = String(settings[timer.mode]);
}

$('startBtn').onclick = () => { if (!timer.running) start(); };
$('stopBtn').onclick = () => { if (timer.running) { pause(); $('message').textContent = 'Timer stopped.'; } };
$('quickSet').onsubmit = (event) => {
  event.preventDefault();
  const [lo, hi] = LIMITS[timer.mode];
  const raw = Math.round(Number($('customMinutes').value));
  const mins = Math.max(lo, Math.min(hi, Number.isFinite(raw) ? raw : settings[timer.mode]));
  settings[timer.mode] = mins;
  saveSettings();
  fillSettings();
  setMode(timer.mode);
  $('message').textContent = `${NAMES[timer.mode]} timer set to ${mins} min.`;
  render();
};
$('reset').onclick = () => { setMode(timer.mode); $('message').textContent = ''; };
$('finish').onclick = () => {
  if (timer.running) pause();
  complete(Date.now(), true);
};
for (const b of document.querySelectorAll('[data-mode]')) {
  b.onclick = () => { setMode(b.dataset.mode); $('message').textContent = ''; };
}
$('task').oninput = saveTimer;
$('settings').onsubmit = (event) => {
  event.preventDefault();
  settings = cleanSettings({
    ...Object.fromEntries(Object.keys(LIMITS).map((k) => [k, $(k).value])),
    auto: $('auto').checked,
    sound: $('sound').checked,
  });
  saveSettings();
  const untouched = !timer.running && timer.left === timer.total;
  if (untouched) setMode(timer.mode); else renderTimer();
  $('message').textContent = untouched ? 'Settings saved.' : 'Settings saved. New lengths apply from the next timer.';
  render();
};
$('example').onclick = () => { showExample = !showExample; render(); };
$('export').onclick = exportCSV;

/* Theme switcher (auto -> light -> dark) */
const THEMES = ['auto', 'light', 'dark'];
const THEME_META = { auto: ['◐', 'Auto'], light: ['☀', 'Light'], dark: ['☾', 'Dark'] };
function applyTheme(theme) {
  if (theme === 'auto') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
  const [icon, label] = THEME_META[theme] || THEME_META.auto;
  $('themeIcon').textContent = icon;
  $('themeLabel').textContent = label;
  writeJSON(`${KEY}-theme`, theme);
}
const savedTheme = readJSON(`${KEY}-theme`);
applyTheme(THEMES.includes(savedTheme) ? savedTheme : 'auto');
$('themeToggle').onclick = () => {
  const cur = document.documentElement.dataset.theme || 'auto';
  applyTheme(THEMES[(THEMES.indexOf(cur) + 1) % THEMES.length]);
};

/* Hourly chart style switch & hover tooltip */
for (const b of document.querySelectorAll('[data-chart]')) {
  b.onclick = () => {
    chartStyle = b.dataset.chart;
    for (const btn of document.querySelectorAll('[data-chart]')) {
      btn.setAttribute('aria-pressed', String(btn === b));
    }
    drawHours(onDay(shown(), selected));
  };
}
$('hours').addEventListener('pointermove', (e) => {
  const rect = $('hours').getBoundingClientRect();
  const x = e.clientX - rect.left;
  const left = 36, right = 10;
  const chartW = rect.width - left - right;
  const h = x >= left && x <= rect.width - right ? Math.floor(((x - left) / chartW) * 24) : null;
  if (h !== hoverHour) {
    hoverHour = h;
    drawHours(onDay(shown(), selected));
  }
});
$('hours').addEventListener('pointerleave', () => {
  if (hoverHour !== null) {
    hoverHour = null;
    drawHours(onDay(shown(), selected));
  }
});

window.addEventListener('resize', () => drawHours(onDay(shown(), selected)));
window.addEventListener('storage', (e) => { if (!remote && e.key === KEY) { loadLocal(); render(); } });
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', render);
new MutationObserver(render).observe(document.documentElement, { attributeFilter: ['data-theme'] });

// Restore a timer that was running before a reload.
if (!window.claude?.use) loadLocal();
const saved = readJSON(`${KEY}-timer`);
if (saved && NAMES[saved.mode] && saved.total > 0) {
  const { task, ...state } = saved;
  Object.assign(timer, state);
  $('task').value = task || '';
  if (timer.running) timer.left = Math.max(0, timer.endAt - Date.now());
} else {
  timer.left = timer.total = settings.focus * 60000;
}
fillSettings();
renderTimer();
render();
initStorage().catch(() => note('Could not open storage. Reload to try again.'));
let lastDay = dayKey(Date.now());
setInterval(() => {
  tick();
  const today = dayKey(Date.now());
  if (today !== lastDay) {                    // roll the charts over at midnight
    if (selected === lastDay) selected = today;
    lastDay = today;
    render();
  }
}, 250);
