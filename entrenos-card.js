/*
 * entrenos-card — tarjeta de Home Assistant para entrenar con un plan semanal.
 *
 * Datos (todo en entidades nativas de Home Assistant):
 *   - plan_calendar:    calendario local con un evento semanal por día de rutina.
 *                       Descripción: una línea por ejercicio, "Nombre | 3x10".
 *   - history_calendar: calendario local con una entrada por sesión hecha.
 *                       Descripción: una línea por ejercicio, "Nombre | 3x10 | 60 kg".
 *   - catalog:          lista de tareas local con los ejercicios (descripción = grupo muscular).
 *
 * Configuración:
 *   type: custom:entrenos-card
 *   plan_calendar: calendar.plan_semanal
 *   history_calendar: calendar.entrenos
 *   catalog: todo.catalogo_de_ejercicios
 *   weekly_goal: 4
 */

const VERSION = "0.3.0";
// Índice 0 = lunes.
const WEEK = ["lunes", "martes", "miércoles", "jueves", "viernes", "sábado", "domingo"];
const WEEK_SHORT = ["L", "M", "X", "J", "V", "S", "D"];
const WEEK_ABBR = ["lun", "mar", "mié", "jue", "vie", "sáb", "dom"];
const MONTHS = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];
const MONTHS_LONG = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
const BYDAY = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"];
const FREE_TYPES = ["Fuerza", "Cardio", "Movilidad", "Deporte", "Otro"];
const GROUPS = ["pecho", "espalda", "hombro", "bíceps", "tríceps", "cuádriceps", "isquios", "glúteo", "gemelo", "core"];
const DEFAULT_SETS = "3x10";

const pad = (n) => String(n).padStart(2, "0");
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const localDT = (d) => `${ymd(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}:00`;
const isoLocal = (d) => {
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  return `${ymd(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`;
};
const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const mondayOf = (d) => addDays(startOfDay(d), -((d.getDay() + 6) % 7));
const weekIndex = (d) => (d.getDay() + 6) % 7;
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const norm = (s) => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").trim().toLowerCase();
const evDate = (v) => (typeof v === "string" ? v : (v && (v.date || v.dateTime)) || "").slice(0, 10);

/** "Press de banca plano | 3x10 | 60 kg" -> {name, sets, kg} */
function parseLine(line) {
  if (/^notas:/i.test(line.trim())) return null;
  const parts = line.replace(/^[-•✓\s]+/, "").split("|").map((p) => p.trim());
  if (!parts[0]) return null;
  const kgMatch = (parts[2] || "").match(/([\d.,]+)/);
  return { name: parts[0], sets: parts[1] || "", kg: kgMatch ? kgMatch[1].replace(",", ".") : "" };
}
const parseLines = (text) => String(text || "").split("\n").map(parseLine).filter(Boolean);
const planText = (items) => items.map((i) => `${i.name} | ${i.sets || DEFAULT_SETS}`).join("\n");

class EntrenosCard extends HTMLElement {
  setConfig(config) {
    this._config = {
      plan_calendar: "calendar.plan_semanal",
      history_calendar: "calendar.entrenos",
      catalog: "todo.catalogo_de_ejercicios",
      weekly_goal: 4,
      ...config,
    };
    this._tab = this._tab || "hoy";
    this._state = {
      loading: true, error: null, plan: null, exercises: [], todaySessions: [], weekSessions: [], lastKg: {},
      form: null, saving: false, toast: null,
      week: null, weekLoading: false, planDay: weekIndex(new Date()), catalog: null,
      picker: null, // {day, q, group, added}
      history: null, progLoading: false, progError: null, openSession: null, edit: null,
    };
    if (!this.shadowRoot) this.attachShadow({ mode: "open" });
    this._render();
  }

  set hass(hass) {
    const first = !this._hass;
    this._hass = hass;
    if (first) this._load();
    const today = ymd(new Date());
    if (this._day && this._day !== today) this._load();
  }

  getCardSize() { return 10; }
  getGridOptions() { return { columns: "full", rows: "auto" }; }
  static getStubConfig() { return {}; }

  // ---------- acceso a datos ----------

  async _events(entity, start, end) {
    const res = await this._hass.callWS({
      type: "call_service", domain: "calendar", service: "get_events",
      service_data: { start_date_time: isoLocal(start), end_date_time: isoLocal(end) },
      target: { entity_id: entity }, return_response: true,
    });
    const r = res.response || {};
    return (r[entity] && r[entity].events) || [];
  }

  /** Igual que _events pero con uid / recurrence_id / rrule (necesarios para editar). */
  async _eventsFull(entity, start, end) {
    return this._hass.callApi("GET", `calendars/${entity}?start=${encodeURIComponent(isoLocal(start))}&end=${encodeURIComponent(isoLocal(end))}`);
  }

  _toast(msg, ms = 2500) {
    const s = this._state;
    s.toast = msg; this._render();
    clearTimeout(this._toastT);
    this._toastT = setTimeout(() => { s.toast = null; this._render(); }, ms);
  }

  _storeKey() { return `entrenos-card:v2:${this._day}`; }

  // ---------- Hoy ----------

  async _load() {
    this._day = ymd(new Date());
    const s = this._state;
    s.loading = true; s.error = null;
    this._render();
    try {
      const now = new Date();
      const dayStart = startOfDay(now);
      const dayEnd = addDays(dayStart, 1);
      const histStart = addDays(dayStart, -120);
      const [planEvents, history] = await Promise.all([
        this._events(this._config.plan_calendar, dayStart, dayEnd),
        this._events(this._config.history_calendar, histStart, dayEnd),
      ]);
      s.plan = planEvents[0] || null;
      const planned = s.plan ? parseLines(s.plan.description) : [];

      s.lastKg = {};
      for (const ev of history) for (const l of parseLines(ev.description)) if (l.kg) s.lastKg[norm(l.name)] = l.kg;
      s.todaySessions = history.filter((ev) => evDate(ev.start) === this._day);
      const monday = ymd(mondayOf(now));
      s.weekSessions = history.filter((ev) => evDate(ev.start) >= monday);

      let saved = {};
      try { saved = JSON.parse(localStorage.getItem(this._storeKey()) || "{}"); } catch (e) { saved = {}; }
      s.exercises = planned.map((p, i) => {
        const k = `${i}:${norm(p.name)}`;
        const prev = saved[k] || {};
        return { key: k, name: p.name, sets: prev.sets ?? p.sets, kg: prev.kg ?? (s.lastKg[norm(p.name)] || ""), lastKg: s.lastKg[norm(p.name)] || "", done: !!prev.done };
      });
    } catch (e) {
      s.error = e && e.message ? e.message : String(e);
    }
    s.loading = false;
    this._render();
  }

  _persist() {
    const out = {};
    for (const e of this._state.exercises) out[e.key] = { done: e.done, sets: e.sets, kg: e.kg };
    try { localStorage.setItem(this._storeKey(), JSON.stringify(out)); } catch (e) { /* sin almacenamiento */ }
  }

  async _saveSession(kind) {
    const s = this._state, f = s.form;
    const minutes = Math.max(1, parseInt(f.minutes, 10) || 60);
    const end = new Date();
    const start = new Date(end.getTime() - minutes * 60000);
    let summary, lines;
    if (kind === "rutina") {
      lines = s.exercises.filter((e) => e.done).map((e) => [e.name, e.sets, e.kg ? `${e.kg} kg` : ""].filter(Boolean).join(" | "));
      summary = s.plan && s.plan.summary ? s.plan.summary : `Rutina ${WEEK[weekIndex(end)]}`;
    } else {
      lines = [];
      summary = f.type + (f.title ? ` · ${f.title.trim()}` : "");
    }
    if (f.notes && f.notes.trim()) lines.push("", `Notas: ${f.notes.trim()}`);
    s.saving = true; this._render();
    try {
      await this._hass.callService("calendar", "create_event", {
        summary, description: lines.join("\n"),
        start_date_time: localDT(start), end_date_time: localDT(end),
      }, { entity_id: this._config.history_calendar });
      if (kind === "rutina") { try { localStorage.removeItem(this._storeKey()); } catch (e) { /* */ } }
      s.form = null;
      await this._load();
      this._toast("Sesión guardada");
    } catch (e) {
      this._toast(`No se pudo guardar: ${e && e.message ? e.message : e}`, 5000);
    }
    s.saving = false; this._render();
  }

  // ---------- Plan ----------

  async _loadWeek() {
    const s = this._state;
    s.weekLoading = true; this._render();
    try {
      const monday = mondayOf(new Date());
      const [events, catalog] = await Promise.all([
        this._eventsFull(this._config.plan_calendar, monday, addDays(monday, 7)),
        s.catalog ? Promise.resolve(null) : this._hass.callWS({ type: "todo/item/list", entity_id: this._config.catalog }),
      ]);
      if (catalog) s.catalog = (catalog.items || []).map((i) => ({ name: i.summary, group: norm(i.description) ? (i.description || "").trim().toLowerCase() : "otros" }));
      const keepItems = s.week;
      s.week = WEEK.map((_, i) => {
        const date = ymd(addDays(monday, i));
        const ev = events.find((e) => evDate(e.start) === date) || null;
        const items = keepItems && keepItems[i] && keepItems[i]._dirty ? keepItems[i].items : (ev ? parseLines(ev.description).map((l) => ({ name: l.name, sets: l.sets })) : []);
        return { date, ev, items };
      });
      s.error = null;
    } catch (e) {
      s.error = e && e.message ? e.message : String(e);
    }
    s.weekLoading = false; this._render();
  }

  async _saveDay(i) {
    const s = this._state, day = s.week[i];
    const cal = this._config.plan_calendar;
    const summary = `Rutina ${WEEK[i]}`;
    const dtstart = day.date, dtend = ymd(addDays(new Date(`${day.date}T12:00:00`), 1));
    const rrule = `FREQ=WEEKLY;BYDAY=${BYDAY[i]}`;
    try {
      if (!day.items.length) {
        if (day.ev) {
          const msg = { type: "calendar/event/delete", entity_id: cal, uid: day.ev.uid };
          if (day.ev.recurrence_id) Object.assign(msg, { recurrence_id: day.ev.recurrence_id, recurrence_range: "THISANDFUTURE" });
          await this._hass.callWS(msg);
        }
      } else if (!day.ev) {
        await this._hass.callWS({ type: "calendar/event/create", entity_id: cal, event: { summary, dtstart, dtend, description: planText(day.items), rrule } });
      } else {
        const msg = { type: "calendar/event/update", entity_id: cal, uid: day.ev.uid, event: { summary: day.ev.summary || summary, dtstart, dtend, description: planText(day.items), rrule: day.ev.rrule || rrule } };
        if (day.ev.recurrence_id) Object.assign(msg, { recurrence_id: day.ev.recurrence_id, recurrence_range: "THISANDFUTURE" });
        await this._hass.callWS(msg);
      }
      day._dirty = false;
      await this._loadWeek();
      this._planChanged = true;
    } catch (e) {
      this._toast(`No se pudo guardar el ${WEEK[i]}: ${e && e.message ? e.message : e}`, 5000);
    }
  }

  _changeDay(i, fn) {
    const day = this._state.week[i];
    fn(day.items);
    day._dirty = true;
    this._render();
    this._saveDay(i);
  }

  async _createExercise(name, group) {
    await this._hass.callService("todo", "add_item", { item: name, description: group }, { entity_id: this._config.catalog });
    this._state.catalog.push({ name, group });
  }

  // ---------- Progreso ----------

  async _loadProgress() {
    const s = this._state;
    s.progLoading = true; s.progError = null; this._render();
    try {
      const now = new Date();
      const thisMonday = mondayOf(now);
      const start = addDays(thisMonday, -7 * 52);
      const events = await this._eventsFull(this._config.history_calendar, start, addDays(startOfDay(now), 1));
      s.history = (events || [])
        .filter((e) => e.start && e.start.dateTime)
        .map((e) => {
          const st = new Date(e.start.dateTime), en = new Date((e.end && e.end.dateTime) || e.start.dateTime);
          const lines = String(e.description || "").split("\n");
          const notesLine = lines.find((l) => /^notas:/i.test(l.trim()));
          return {
            uid: e.uid, recurrence_id: e.recurrence_id || null, summary: e.summary || "Sesión", start: st, end: en,
            minutes: Math.max(0, Math.round((en - st) / 60000)),
            items: parseLines(e.description), notes: notesLine ? notesLine.trim().replace(/^notas:\s*/i, "") : "",
          };
        })
        .sort((a, b) => b.start - a.start);
    } catch (e) {
      s.progError = e && e.message ? e.message : String(e);
    }
    s.progLoading = false; this._render();
  }

  _stats() {
    const s = this._state, goal = Number(this._config.weekly_goal) || 4;
    const now = new Date(), thisMonday = mondayOf(now);
    const weeks = [];
    for (let w = 0; w < 52; w++) weeks.push({ monday: addDays(thisMonday, -7 * w), count: 0, minutes: 0 });
    for (const h of s.history) {
      const w = Math.round((thisMonday - mondayOf(h.start)) / (7 * 86400000));
      if (w >= 0 && w < 52) { weeks[w].count++; weeks[w].minutes += h.minutes; }
    }
    let streak = 0;
    for (let w = 0; w < 52; w++) {
      if (weeks[w].count >= goal) streak++;
      else if (w === 0) continue; // la semana en curso no rompe la racha
      else break;
    }
    const monthKey = ymd(now).slice(0, 7);
    const month = s.history.filter((h) => ymd(h.start).slice(0, 7) === monthKey).length;
    return { goal, week: weeks[0], streak, month, last12: weeks.slice(0, 12).reverse() };
  }

  _renderProgreso() {
    const s = this._state;
    if (s.progLoading && !s.history) return `<div class="empty"><p class="muted">Cargando…</p></div>`;
    if (s.progError) return `<div class="empty"><p>No he podido leer el historial.</p><p class="muted">${esc(s.progError)}</p><button class="btn" data-act="reload-prog">Reintentar</button></div>`;
    const st = this._stats();
    const short = (d) => `${d.getDate()} ${MONTHS[d.getMonth()]}`;
    const tiles = `<div class="tiles">
      <div class="tile"><span class="tl">Esta semana</span><span class="tv">${st.week.count}<small> / ${st.goal}</small></span><span class="ts">sesiones</span></div>
      <div class="tile"><span class="tl">Minutos</span><span class="tv">${st.week.minutes}</span><span class="ts">esta semana</span></div>
      <div class="tile"><span class="tl">Racha</span><span class="tv">${st.streak}</span><span class="ts">${st.streak === 1 ? "semana" : "semanas"} cumpliendo</span></div>
      <div class="tile"><span class="tl">${cap(MONTHS_LONG[new Date().getMonth()])}</span><span class="tv">${st.month}</span><span class="ts">sesiones</span></div>
    </div>`;

    const max = Math.max(st.goal, ...st.last12.map((w) => w.count), 1);
    const goalPct = (st.goal / max) * 100;
    const chart = `<section class="panel chart-panel">
      <h3>Sesiones por semana</h3>
      <p class="muted small">${s.history.length ? `Últimas 12 semanas. La línea marca el objetivo de ${st.goal}.` : "Las barras irán apareciendo a medida que guardes sesiones."}</p>
      <div class="chart" role="img" aria-label="Sesiones por semana en las últimas 12 semanas">
        <div class="plot">
          <div class="goal" style="bottom:${goalPct}%"><span>${st.goal}</span></div>
          ${st.last12.map((w, i) => {
            const cur = i === st.last12.length - 1;
            const tip = `Semana del ${short(w.monday)}: ${w.count} ${w.count === 1 ? "sesión" : "sesiones"}, ${w.minutes} min`;
            return `<div class="col" title="${esc(tip)}">${cur && w.count ? `<span class="val">${w.count}</span>` : ""}<div class="b ${cur ? "cur" : ""}" style="height:${(w.count / max) * 100}%"></div></div>`;
          }).join("")}
        </div>
        <div class="xl">${st.last12.map((w, i) => `<span>${i === st.last12.length - 1 ? "Esta" : (i % 2 ? "" : short(w.monday))}</span>`).join("")}</div>
      </div>
    </section>`;

    const limit = s.histLimit || 10;
    const recent = s.history.slice(0, limit);
    const list = recent.length ? `<ul class="hist">${recent.map((h) => {
      const open = s.openSession === h.uid;
      const when = `${WEEK_ABBR[weekIndex(h.start)]} ${short(h.start)} · ${pad(h.start.getHours())}:${pad(h.start.getMinutes())} · ${h.minutes} min`;
      return `<li class="${open ? "open" : ""}">
        <button class="hrow" data-open="${esc(h.uid)}" aria-expanded="${open}">
          <span class="hmain"><span class="hname">${esc(h.summary)}</span><span class="muted small">${when}</span></span>
          <span class="muted small">${h.items.length ? `${h.items.length} ej.` : ""}</span>
        </button>
        ${open ? `<div class="hdetail">
          ${h.items.length ? `<ul class="hitems">${h.items.map((it) => `<li><span>${esc(it.name)}</span><span class="muted">${esc([it.sets, it.kg ? `${it.kg} kg` : ""].filter(Boolean).join(" · "))}</span></li>`).join("")}</ul>` : `<p class="muted small">Sin ejercicios apuntados.</p>`}
          ${h.notes ? `<p class="small">Notas: ${esc(h.notes)}</p>` : ""}
          <div class="row-btns"><button class="btn small-btn" data-edit="${esc(h.uid)}"><ha-icon icon="mdi:pencil"></ha-icon>Editar</button><button class="btn small-btn danger" data-delsession="${esc(h.uid)}"><ha-icon icon="mdi:delete-outline"></ha-icon>Borrar</button></div>
        </div>` : ""}
      </li>`;
    }).join("")}</ul>${s.history.length > limit ? `<button class="btn more" data-act="more-hist">Ver más</button>` : ""}` : `<div class="empty"><ha-icon icon="mdi:history"></ha-icon><p>Aún no hay sesiones.</p><p class="muted">Cuando guardes una desde <a href="#" data-tab-link="hoy">Hoy</a>, aparecerá aquí.</p></div>`;

    return `<div class="prog">
      ${tiles}
      <div class="prog-grid">
        ${chart}
        <section class="panel"><h3>Sesiones recientes</h3>${list}</section>
      </div>
    </div>`;
  }

  _renderEditor() {
    const e = this._state.edit;
    return `<div class="overlay" data-act="close-edit"></div>
      <div class="picker editor" role="dialog" aria-label="Editar sesión">
        <div class="picker-head"><h3>Editar sesión</h3><button class="btn small-btn" data-act="close-edit">Cancelar</button></div>
        <div class="editor-body">
          <label class="field"><span>Título</span><input data-ef="summary" value="${esc(e.summary)}"></label>
          <div class="field-row">
            <label class="field"><span>Fecha</span><input type="date" data-ef="date" value="${esc(e.date)}"></label>
            <label class="field"><span>Hora</span><input type="time" data-ef="time" value="${esc(e.time)}"></label>
            <label class="field"><span>Minutos</span><input type="number" min="1" inputmode="numeric" data-ef="minutes" value="${esc(e.minutes)}"></label>
          </div>
          ${e.items.length ? `<div class="field"><span>Ejercicios</span>
            <ul class="eitems"><li class="ehead"><span></span><span>Series</span><span>kg</span><span></span></li>${e.items.map((it, k) => `<li>
              <span class="pname">${esc(it.name)}</span>
              <input data-ei="${k}" data-eik="sets" value="${esc(it.sets)}" aria-label="Series">
              <input data-ei="${k}" data-eik="kg" value="${esc(it.kg)}" inputmode="decimal" placeholder="kg" aria-label="Peso en kg">
              <button class="icon" data-eidel="${k}" aria-label="Quitar"><ha-icon icon="mdi:close"></ha-icon></button>
            </li>`).join("")}</ul></div>` : ""}
          <label class="field"><span>Notas</span><textarea data-ef="notes" rows="2">${esc(e.notes)}</textarea></label>
        </div>
        <button class="btn primary" data-act="save-edit" ${this._state.saving ? "disabled" : ""}>${this._state.saving ? "Guardando…" : "Guardar cambios"}</button>
      </div>`;
  }

  async _saveEdit() {
    const s = this._state, e = s.edit;
    const [y, mo, d] = e.date.split("-").map(Number);
    const [hh, mm] = (e.time || "00:00").split(":").map(Number);
    if (!y || !mo || !d) { this._toast("Pon una fecha válida"); return; }
    const start = new Date(y, mo - 1, d, hh || 0, mm || 0);
    const end = new Date(start.getTime() + Math.max(1, parseInt(e.minutes, 10) || 1) * 60000);
    const lines = e.items.map((it) => [it.name, it.sets, it.kg ? `${String(it.kg).replace(",", ".")} kg` : ""].filter(Boolean).join(" | "));
    if (e.notes.trim()) lines.push("", `Notas: ${e.notes.trim()}`);
    s.saving = true; this._render();
    try {
      await this._hass.callWS({
        type: "calendar/event/update", entity_id: this._config.history_calendar, uid: e.uid,
        event: { summary: e.summary.trim() || "Sesión", dtstart: isoLocal(start), dtend: isoLocal(end), description: lines.join("\n") },
      });
      s.edit = null; s.saving = false;
      this._historyChanged = true;
      await this._loadProgress();
      this._toast("Sesión actualizada");
    } catch (err) {
      s.saving = false; this._render();
      this._toast(`No se pudo guardar: ${err && err.message ? err.message : err}`, 5000);
    }
  }

  async _deleteSession(uid) {
    const s = this._state, h = s.history.find((x) => x.uid === uid);
    if (!h || !window.confirm(`¿Borrar "${h.summary}" del ${h.start.getDate()} ${MONTHS[h.start.getMonth()]}? No se puede deshacer.`)) return;
    try {
      await this._hass.callWS({ type: "calendar/event/delete", entity_id: this._config.history_calendar, uid });
      s.openSession = null;
      this._historyChanged = true;
      await this._loadProgress();
      this._toast("Sesión borrada");
    } catch (err) {
      this._toast(`No se pudo borrar: ${err && err.message ? err.message : err}`, 5000);
    }
  }

  // ---------- vista ----------

  _render() {
    if (!this.shadowRoot) return;
    const s = this._state;
    const active = this.shadowRoot.activeElement;
    const focus = active && active.dataset && active.dataset.keep ? { key: active.dataset.keep, pos: active.selectionStart } : null;
    let body;
    if (this._tab === "hoy") body = this._renderHoy();
    else if (this._tab === "plan") body = this._renderPlan();
    else body = this._renderProgreso();
    this.shadowRoot.innerHTML = `<style>${STYLE}</style>
      <ha-card>
        <header>
          <nav class="tabs">
            ${[["hoy", "Hoy", "mdi:calendar-today"], ["plan", "Plan", "mdi:calendar-week"], ["progreso", "Progreso", "mdi:chart-bar"]].map(([t, l, ic]) => `<button class="tab ${this._tab === t ? "on" : ""}" data-tab="${t}"><ha-icon icon="${ic}"></ha-icon><span>${l}</span></button>`).join("")}
          </nav>
        </header>
        <div class="body">${body}</div>
      </ha-card>
      ${s.picker ? this._renderPicker() : ""}
      ${s.edit ? this._renderEditor() : ""}
      ${s.toast ? `<div class="toast">${esc(s.toast)}</div>` : ""}`;
    this._bind();
    if (focus) {
      const el = this.shadowRoot.querySelector(`[data-keep="${focus.key}"]`);
      if (el) { el.focus(); try { el.setSelectionRange(focus.pos, focus.pos); } catch (e) { /* */ } }
    }
  }

  _renderHoy() {
    const s = this._state;
    const now = new Date();
    const title = cap(WEEK[weekIndex(now)]);
    if (s.loading) return `<div class="empty"><p class="muted">Cargando…</p></div>`;
    if (s.error) return `<div class="empty"><p>No he podido leer los calendarios.</p><p class="muted">${esc(s.error)}</p><button class="btn" data-act="reload">Reintentar</button></div>`;

    const goal = Number(this._config.weekly_goal) || 4;
    const n = s.weekSessions.length;
    const pct = Math.min(100, Math.round((n / goal) * 100));
    const week = `<section class="panel">
      <h3>Esta semana</h3>
      <div class="big">${n} <span class="muted">/ ${goal} sesiones</span></div>
      <div class="bar"><span style="width:${pct}%"></span></div>
      ${s.todaySessions.length ? `<p class="ok"><ha-icon icon="mdi:check-circle"></ha-icon>Hoy: ${s.todaySessions.map((e) => esc(e.summary)).join(", ")}</p>` : ""}
    </section>`;

    let main;
    if (!s.exercises.length) {
      main = `<div class="empty"><ha-icon icon="mdi:sofa-outline"></ha-icon><p>${s.plan ? "La rutina de hoy no tiene ejercicios." : "Hoy toca descanso."}</p><p class="muted">Si entrenas igualmente, guárdalo como sesión libre. La rutina de cada día se monta en <a href="#" data-tab-link="plan">Plan</a>.</p></div>`;
    } else {
      const doneCount = s.exercises.filter((e) => e.done).length;
      main = `<p class="muted sub">${esc(s.plan.summary || "Rutina de hoy")} · ${doneCount} de ${s.exercises.length} hechos</p>
        <div class="ex-head"><span></span><span>Ejercicio</span><span>Series</span><span>Peso</span></div>
        <ul class="ex">${s.exercises.map((e, i) => `
          <li class="${e.done ? "done" : ""}">
            <label class="chk"><input type="checkbox" data-i="${i}" data-f="done" ${e.done ? "checked" : ""}><span></span></label>
            <div class="name">${esc(e.name)}${e.lastKg ? `<span class="muted small">Última vez: ${esc(e.lastKg)} kg</span>` : ""}</div>
            <input class="sets" data-i="${i}" data-f="sets" data-keep="s${i}" value="${esc(e.sets)}" placeholder="3x10" aria-label="Series de ${esc(e.name)}">
            <div class="kg"><input data-i="${i}" data-f="kg" data-keep="k${i}" value="${esc(e.kg)}" inputmode="decimal" placeholder="—" aria-label="Peso de ${esc(e.name)}"><span>kg</span></div>
          </li>`).join("")}</ul>`;
    }
    const canSave = s.exercises.some((e) => e.done);
    const side = s.form ? this._renderForm() : `<section class="panel actions">
        ${s.exercises.length ? `<button class="btn primary" data-act="open-rutina" ${canSave ? "" : "disabled"}>Guardar sesión</button>` : ""}
        <button class="btn" data-act="open-libre">Sesión libre</button>
        ${s.exercises.length && !canSave ? `<p class="muted small center">Marca los ejercicios que hagas para poder guardar.</p>` : ""}
      </section>`;
    return `<div class="hoy">
      <div class="main"><h2>${title}</h2>${main}</div>
      <aside>${week}${side}</aside>
    </div>`;
  }

  _renderForm() {
    const s = this._state, f = s.form;
    const isFree = f.kind === "libre";
    const done = s.exercises.filter((e) => e.done);
    return `<section class="panel form">
      <h3>${isFree ? "Sesión libre" : "Guardar sesión"}</h3>
      ${isFree ? `
        <label class="field"><span>Tipo</span><select data-ff="type">${FREE_TYPES.map((t) => `<option ${t === f.type ? "selected" : ""}>${t}</option>`).join("")}</select></label>
        <label class="field"><span>Qué hiciste (opcional)</span><input data-ff="title" value="${esc(f.title)}" placeholder="Correr, pádel…"></label>` : `
        <ul class="summary">${done.map((e) => `<li>${esc(e.name)} <span class="muted">${esc(e.sets)}${e.kg ? ` · ${esc(e.kg)} kg` : ""}</span></li>`).join("")}</ul>`}
      <label class="field"><span>Duración (min)</span><input data-ff="minutes" inputmode="numeric" value="${esc(f.minutes)}"></label>
      <label class="field"><span>Notas (opcional)</span><textarea data-ff="notes" rows="2">${esc(f.notes)}</textarea></label>
      <div class="actions">
        <button class="btn primary" data-act="save" ${s.saving ? "disabled" : ""}>${s.saving ? "Guardando…" : "Guardar"}</button>
        <button class="btn" data-act="cancel" ${s.saving ? "disabled" : ""}>Cancelar</button>
      </div>
    </section>`;
  }

  _renderPlan() {
    const s = this._state;
    if (!s.week) return `<div class="empty"><p class="muted">Cargando el plan…</p></div>`;
    const todayIdx = weekIndex(new Date());
    const dayCard = (i) => {
      const d = s.week[i];
      const others = WEEK.map((w, j) => (j === i ? "" : `<option value="${j}">${cap(w)}</option>`)).join("");
      return `<section class="day ${i === todayIdx ? "today" : ""}" data-day="${i}">
        <div class="day-head">
          <h3>${cap(WEEK[i])}${i === todayIdx ? ` <span class="tag">hoy</span>` : ""}</h3>
          ${d.items.length ? `<select class="copy" data-copy="${i}" aria-label="Copiar ${WEEK[i]} a otro día"><option value="">Copiar a…</option>${others}</select>` : ""}
        </div>
        ${d.items.length ? `<ol class="plan-list">${d.items.map((it, k) => `
          <li>
            <span class="pname">${esc(it.name)}</span>
            <input class="psets" data-pset="${i}:${k}" value="${esc(it.sets)}" placeholder="${DEFAULT_SETS}" aria-label="Series de ${esc(it.name)}">
            <span class="pbtns">
              <button class="icon" data-move="${i}:${k}:-1" ${k === 0 ? "disabled" : ""} aria-label="Subir"><ha-icon icon="mdi:chevron-up"></ha-icon></button>
              <button class="icon" data-move="${i}:${k}:1" ${k === d.items.length - 1 ? "disabled" : ""} aria-label="Bajar"><ha-icon icon="mdi:chevron-down"></ha-icon></button>
              <button class="icon" data-del="${i}:${k}" aria-label="Quitar"><ha-icon icon="mdi:close"></ha-icon></button>
            </span>
          </li>`).join("")}</ol>` : `<p class="muted rest">Descanso</p>`}
        <button class="btn add" data-add="${i}"><ha-icon icon="mdi:plus"></ha-icon>Ejercicio</button>
      </section>`;
    };
    return `<div class="plan">
      <div class="plan-top">
        <p class="muted">Lo que pongas en cada día se repite todas las semanas. Los cambios se guardan solos.</p>
        ${s.weekLoading ? `<span class="muted small">Guardando…</span>` : ""}
      </div>
      <nav class="chips" aria-label="Día">${WEEK_SHORT.map((l, i) => `<button class="chip ${i === s.planDay ? "on" : ""} ${s.week[i].items.length ? "has" : ""}" data-pday="${i}" aria-label="${WEEK[i]}">${l}</button>`).join("")}</nav>
      <div class="days">${WEEK.map((_, i) => dayCard(i)).join("")}</div>
    </div>`;
  }

  _renderPicker() {
    const s = this._state, p = s.picker;
    const q = norm(p.q);
    const list = (s.catalog || []).filter((e) => (!p.group || e.group === p.group) && (!q || norm(e.name).includes(q)));
    const exact = (s.catalog || []).some((e) => norm(e.name) === q);
    const inDay = new Set(s.week[p.day].items.map((it) => norm(it.name)));
    const groups = GROUPS.filter((g) => (s.catalog || []).some((e) => e.group === g));
    return `<div class="overlay" data-act="close-picker"></div>
      <div class="picker" role="dialog" aria-label="Catálogo de ejercicios">
        <div class="picker-head">
          <h3>Añadir al ${WEEK[p.day]}</h3>
          <button class="btn small-btn" data-act="close-picker">Listo</button>
        </div>
        <input class="search" data-q data-keep="q" value="${esc(p.q)}" placeholder="Buscar ejercicio…" aria-label="Buscar ejercicio">
        <div class="filters">
          <button class="fchip ${!p.group ? "on" : ""}" data-group="">Todos</button>
          ${groups.map((g) => `<button class="fchip ${p.group === g ? "on" : ""}" data-group="${esc(g)}">${cap(g)}</button>`).join("")}
        </div>
        <ul class="cat">
          ${list.map((e) => `<li><button class="cat-item ${inDay.has(norm(e.name)) ? "in" : ""}" data-pick="${esc(e.name)}"><span>${esc(e.name)}</span><span class="muted small">${inDay.has(norm(e.name)) ? "añadido" : esc(cap(e.group))}</span></button></li>`).join("")}
          ${!list.length ? `<li class="muted center pad">No hay ejercicios con ese nombre.</li>` : ""}
        </ul>
        ${q && !exact ? `<div class="create">
            <span>¿No está? Crea <b>${esc(p.q.trim())}</b> en</span>
            <select data-newgroup>${[...GROUPS, "otros"].map((g) => `<option value="${g}" ${(p.group || "otros") === g ? "selected" : ""}>${cap(g)}</option>`).join("")}</select>
            <button class="btn primary small-btn" data-act="create">Crear y añadir</button>
          </div>` : ""}
      </div>`;
  }

  _bind() {
    const root = this.shadowRoot, s = this._state;
    const on = (sel, ev, fn) => root.querySelectorAll(sel).forEach((el) => el.addEventListener(ev, (e) => fn(el, e)));

    on("[data-tab]", "click", (b) => this._switchTab(b.dataset.tab));
    on("[data-tab-link]", "click", (a, e) => { e.preventDefault(); this._switchTab(a.dataset.tabLink); });
    on("[data-act]", "click", (b) => {
      const a = b.dataset.act;
      if (a === "reload") this._load();
      else if (a === "open-rutina") { s.form = { kind: "rutina", minutes: "60", notes: "" }; this._render(); }
      else if (a === "open-libre") { s.form = { kind: "libre", type: FREE_TYPES[0], title: "", minutes: "45", notes: "" }; this._render(); }
      else if (a === "cancel") { s.form = null; this._render(); }
      else if (a === "save") this._saveSession(s.form.kind);
      else if (a === "close-picker") { s.picker = null; this._render(); }
      else if (a === "reload-prog") this._loadProgress();
      else if (a === "more-hist") { s.histLimit = (s.histLimit || 10) + 20; this._render(); }
      else if (a === "close-edit") { s.edit = null; this._render(); }
      else if (a === "save-edit") this._saveEdit();
      else if (a === "create") {
        const name = s.picker.q.trim();
        const group = root.querySelector("[data-newgroup]").value;
        const day = s.picker.day;
        this._createExercise(name, group).then(() => {
          s.picker.q = "";
          this._changeDay(day, (items) => items.push({ name, sets: DEFAULT_SETS }));
          this._toast(`${name} creado en el catálogo`);
        }).catch((e) => this._toast(`No se pudo crear: ${e.message || e}`, 5000));
      }
    });

    // Hoy
    on("input[data-i]", "input", (inp) => {
      const e = s.exercises[Number(inp.dataset.i)], f = inp.dataset.f;
      if (f === "done") return;
      e[f] = inp.value; this._persist();
    });
    on("input[data-i][data-f=done]", "change", (inp) => {
      s.exercises[Number(inp.dataset.i)].done = inp.checked; this._persist(); this._render();
    });
    on("[data-ff]", "input", (inp) => { s.form[inp.dataset.ff] = inp.value; });

    // Plan
    on("[data-pday]", "click", (b) => { s.planDay = Number(b.dataset.pday); this._render(); });
    on("[data-add]", "click", (b) => { s.picker = { day: Number(b.dataset.add), q: "", group: "" }; this._render(); });
    on("[data-move]", "click", (b) => {
      const [i, k, dir] = b.dataset.move.split(":").map(Number);
      this._changeDay(i, (items) => { const [it] = items.splice(k, 1); items.splice(k + dir, 0, it); });
    });
    on("[data-del]", "click", (b) => {
      const [i, k] = b.dataset.del.split(":").map(Number);
      this._changeDay(i, (items) => items.splice(k, 1));
    });
    on("[data-pset]", "change", (inp) => {
      const [i, k] = inp.dataset.pset.split(":").map(Number);
      this._changeDay(i, (items) => { items[k].sets = inp.value.trim(); });
    });
    on("[data-copy]", "change", (sel) => {
      if (sel.value === "") return;
      const from = Number(sel.dataset.copy), to = Number(sel.value);
      const target = s.week[to];
      if (target.items.length && !window.confirm(`El ${WEEK[to]} ya tiene ejercicios. ¿Sustituirlos por los del ${WEEK[from]}?`)) { sel.value = ""; return; }
      s.planDay = to;
      this._changeDay(to, (items) => { items.splice(0, items.length, ...s.week[from].items.map((it) => ({ ...it }))); });
      this._toast(`Copiado al ${WEEK[to]}`);
    });

    // Progreso
    on("[data-open]", "click", (b) => { s.openSession = s.openSession === b.dataset.open ? null : b.dataset.open; this._render(); });
    on("[data-delsession]", "click", (b) => this._deleteSession(b.dataset.delsession));
    on("[data-edit]", "click", (b) => {
      const h = s.history.find((x) => x.uid === b.dataset.edit);
      if (!h) return;
      s.edit = { uid: h.uid, summary: h.summary, date: ymd(h.start), time: `${pad(h.start.getHours())}:${pad(h.start.getMinutes())}`, minutes: String(h.minutes || 60), notes: h.notes, items: h.items.map((it) => ({ ...it })) };
      this._render();
    });
    on("[data-ef]", "input", (inp) => { s.edit[inp.dataset.ef] = inp.value; });
    on("[data-ei]", "input", (inp) => { s.edit.items[Number(inp.dataset.ei)][inp.dataset.eik] = inp.value; });
    on("[data-eidel]", "click", (b) => { s.edit.items.splice(Number(b.dataset.eidel), 1); this._render(); });

    // Catálogo
    on("[data-q]", "input", (inp) => { s.picker.q = inp.value; this._render(); });
    on("[data-group]", "click", (b) => { s.picker.group = b.dataset.group; this._render(); });
    on("[data-pick]", "click", (b) => {
      const name = b.dataset.pick, day = s.picker.day;
      if (s.week[day].items.some((it) => norm(it.name) === norm(name))) return;
      this._changeDay(day, (items) => items.push({ name, sets: DEFAULT_SETS }));
    });
  }

  _switchTab(t) {
    this._tab = t;
    this._state.picker = null;
    this._state.edit = null;
    if (t === "plan" && !this._state.week) this._loadWeek();
    if (t === "progreso") { this._loadProgress(); return; }
    if (t === "hoy" && (this._planChanged || this._historyChanged)) { this._planChanged = false; this._historyChanged = false; this._load(); return; }
    this._render();
  }
}

const STYLE = `
  :host { display: block; }
  ha-card { display: block; container-type: inline-size; }
  ha-card { position: relative; overflow: hidden; }
  header { border-bottom: 1px solid var(--divider-color); }
  .tabs { display: flex; }
  .tab { flex: 1; display: flex; align-items: center; justify-content: center; gap: 8px; background: none; border: none; padding: 14px 8px 12px; font: inherit; font-size: 15px; color: var(--secondary-text-color); cursor: pointer; border-bottom: 3px solid transparent; }
  .tab ha-icon { --mdc-icon-size: 20px; display: none; }
  .tab.on { color: var(--primary-text-color); font-weight: 600; border-bottom-color: var(--primary-color); }
  .body { padding: 16px; }
  h2 { margin: 0 0 4px; font-size: 22px; font-weight: 600; }
  h3 { margin: 0 0 12px; font-size: 16px; font-weight: 600; }
  a { color: var(--primary-color); }
  .muted { color: var(--secondary-text-color); }
  .small { font-size: 12px; }
  .sub { margin: 0 0 12px; }
  .center { text-align: center; }
  .pad { padding: 16px; }

  /* Hoy */
  .hoy { display: flex; flex-direction: column; gap: 16px; }
  aside { display: flex; flex-direction: column; gap: 16px; }
  .panel { border: 1px solid var(--divider-color); border-radius: 12px; padding: 16px; }
  .panel h3 { margin-bottom: 8px; }
  .big { font-size: 28px; font-weight: 600; }
  .big .muted { font-size: 15px; font-weight: 400; }
  .bar { height: 8px; border-radius: 4px; background: var(--divider-color); margin-top: 8px; overflow: hidden; }
  .bar span { display: block; height: 100%; background: var(--primary-color); border-radius: 4px; }
  .ok { display: flex; gap: 6px; align-items: center; margin: 12px 0 0; font-size: 14px; }
  .ok ha-icon { color: var(--success-color, #4caf50); --mdc-icon-size: 18px; flex: none; }
  .ex-head { display: none; }
  ul.ex { list-style: none; margin: 0; padding: 0; }
  ul.ex li { display: grid; grid-template-columns: 28px 1fr 64px 84px; gap: 8px; align-items: center; }
  ul.ex li { padding: 10px 0; border-bottom: 1px solid var(--divider-color); }
  ul.ex li:last-child { border-bottom: none; }
  ul.ex li.done .name { color: var(--secondary-text-color); }
  .name { display: flex; flex-direction: column; font-size: 15px; line-height: 1.3; min-width: 0; }
  .chk { position: relative; width: 24px; height: 24px; cursor: pointer; }
  .chk input { position: absolute; opacity: 0; width: 100%; height: 100%; margin: 0; cursor: pointer; }
  .chk span { position: absolute; inset: 0; border: 2px solid var(--secondary-text-color); border-radius: 6px; }
  .chk input:checked + span { background: var(--primary-color); border-color: var(--primary-color); }
  .chk input:checked + span::after { content: ""; position: absolute; left: 7px; top: 2px; width: 6px; height: 12px; border: solid var(--text-primary-color, #fff); border-width: 0 2.5px 2.5px 0; transform: rotate(45deg); }
  input, select, textarea { font: inherit; color: var(--primary-text-color); background: var(--secondary-background-color, rgba(127,127,127,.12)); border: 1px solid var(--divider-color); border-radius: 8px; padding: 8px; box-sizing: border-box; width: 100%; }
  .sets { text-align: center; }
  .kg { display: flex; align-items: center; gap: 4px; }
  .kg input { text-align: right; }
  .kg span { color: var(--secondary-text-color); font-size: 13px; }
  .actions { display: flex; flex-direction: column; gap: 8px; }
  .form .actions { margin-top: 4px; }
  .btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; font: inherit; font-size: 15px; font-weight: 600; padding: 12px; border-radius: 12px; cursor: pointer; border: 1px solid var(--divider-color); background: none; color: var(--primary-text-color); }
  .btn ha-icon { --mdc-icon-size: 18px; }
  .btn.primary { background: var(--primary-color); border-color: var(--primary-color); color: var(--text-primary-color, #fff); }
  .btn:disabled { opacity: .45; cursor: default; }
  .small-btn { padding: 8px 14px; font-size: 14px; }
  .empty { text-align: center; padding: 24px 8px; }
  .empty ha-icon { --mdc-icon-size: 40px; color: var(--secondary-text-color); }
  .empty p { margin: 8px 0 0; }
  .field { display: flex; flex-direction: column; gap: 4px; margin-bottom: 12px; font-size: 13px; color: var(--secondary-text-color); }
  .field input, .field select, .field textarea { font-size: 15px; }
  ul.summary { margin: 0 0 12px; padding-left: 18px; }
  ul.summary li { margin: 4px 0; }

  /* Plan */
  .plan-top { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; }
  .plan-top p { margin: 0 0 12px; font-size: 14px; }
  .chips { display: flex; gap: 6px; justify-content: space-between; margin-bottom: 16px; }
  .chip { flex: 1; max-width: 44px; aspect-ratio: 1; border-radius: 50%; border: 1px solid var(--divider-color); background: none; color: var(--primary-text-color); font: inherit; font-weight: 600; cursor: pointer; position: relative; }
  .chip.has::after { content: ""; position: absolute; bottom: 5px; left: 50%; width: 5px; height: 5px; margin-left: -2.5px; border-radius: 50%; background: var(--primary-color); }
  .chip.on { border: 2px solid var(--primary-color); background: rgba(var(--rgb-primary-color, 3, 169, 244), .15); }
  .days .day { display: none; }
  .days .day.today { }
  .day { border: 1px solid var(--divider-color); border-radius: 12px; padding: 12px; flex-direction: column; gap: 8px; min-width: 0; }
  .day.today { border-color: var(--primary-color); }
  .day-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
  .day-head h3 { margin: 0; }
  .tag { font-size: 11px; font-weight: 600; color: var(--primary-color); text-transform: uppercase; margin-left: 4px; }
  .copy { width: auto; max-width: 120px; padding: 4px 6px; font-size: 13px; }
  ol.plan-list { list-style: none; margin: 0; padding: 0; }
  ol.plan-list li { display: grid; grid-template-columns: 1fr 64px auto; gap: 6px; align-items: center; padding: 6px 0; border-bottom: 1px solid var(--divider-color); }
  ol.plan-list li:last-child { border-bottom: none; }
  .pname { font-size: 14px; line-height: 1.25; min-width: 0; overflow-wrap: break-word; }
  .psets { text-align: center; padding: 6px; font-size: 14px; }
  .pbtns { display: flex; }
  .icon { background: none; border: none; color: var(--secondary-text-color); cursor: pointer; padding: 2px; border-radius: 6px; display: flex; }
  .icon ha-icon { --mdc-icon-size: 20px; }
  .icon:hover:not(:disabled) { color: var(--primary-text-color); background: var(--secondary-background-color); }
  .icon:disabled { opacity: .3; cursor: default; }
  .rest { margin: 8px 0; font-style: italic; }
  .btn.add { padding: 8px; font-size: 14px; border-style: dashed; margin-top: auto; }

  /* Catálogo */
  .overlay { position: fixed; inset: 0; background: rgba(0,0,0,.5); z-index: 10; }
  .picker { position: fixed; z-index: 11; inset: 0; background: var(--card-background-color, var(--ha-card-background, #1c1c1c)); display: flex; flex-direction: column; padding: 16px; gap: 12px; box-sizing: border-box; }
  .picker-head { display: flex; justify-content: space-between; align-items: center; }
  .picker-head h3 { margin: 0; font-size: 18px; }
  .filters { display: flex; gap: 6px; flex-wrap: wrap; }
  .fchip { border: 1px solid var(--divider-color); background: none; color: var(--primary-text-color); border-radius: 16px; padding: 6px 12px; font: inherit; font-size: 13px; cursor: pointer; }
  .fchip.on { background: var(--primary-color); border-color: var(--primary-color); color: var(--text-primary-color, #fff); }
  ul.cat { list-style: none; margin: 0; padding: 0; overflow-y: auto; flex: 1; min-height: 0; }
  .cat-item { width: 100%; display: flex; justify-content: space-between; align-items: center; gap: 8px; background: none; border: none; border-bottom: 1px solid var(--divider-color); padding: 12px 4px; font: inherit; font-size: 15px; color: var(--primary-text-color); cursor: pointer; text-align: left; }
  .cat-item:hover { background: var(--secondary-background-color); }
  .cat-item.in { color: var(--secondary-text-color); cursor: default; }
  .cat-item.in .small { color: var(--primary-color); }
  .create { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; padding-top: 12px; border-top: 1px solid var(--divider-color); font-size: 14px; }
  .create select { width: auto; }

  .toast { position: fixed; z-index: 20; left: 50%; bottom: 24px; transform: translateX(-50%); padding: 10px 16px; border-radius: 10px; background: var(--primary-text-color); color: var(--card-background-color, #fff); font-size: 14px; box-shadow: 0 4px 12px rgba(0,0,0,.3); }

  /* Móvil: un día cada vez */
  /* Progreso */
  .prog { display: flex; flex-direction: column; gap: 16px; }
  .tiles { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
  .tile { border: 1px solid var(--divider-color); border-radius: 12px; padding: 12px 14px; display: flex; flex-direction: column; gap: 2px; }
  .tl { font-size: 13px; color: var(--secondary-text-color); }
  .tv { font-size: 30px; font-weight: 600; line-height: 1.15; font-variant-numeric: tabular-nums; }
  .tv small { font-size: 16px; font-weight: 400; color: var(--secondary-text-color); }
  .ts { font-size: 12px; color: var(--secondary-text-color); }
  .prog-grid { display: grid; gap: 16px; }
  .small { font-size: 13px; margin: 0; }
  .chart { margin-top: 16px; }
  .plot { position: relative; height: 150px; display: grid; grid-template-columns: repeat(12, minmax(0, 1fr)); gap: 4px; align-items: end; border-bottom: 1px solid var(--divider-color); }
  .col { position: relative; height: 100%; display: flex; flex-direction: column; justify-content: flex-end; align-items: center; cursor: default; }
  .col:hover .b { filter: brightness(1.15); }
  .b { width: min(100%, 28px); background: var(--primary-color); opacity: .55; border-radius: 4px 4px 0 0; min-height: 0; }
  .b.cur { opacity: 1; }
  .val { font-size: 12px; font-weight: 600; margin-bottom: 2px; }
  .goal { position: absolute; left: 0; right: 0; border-top: 1px dashed var(--secondary-text-color); opacity: .7; pointer-events: none; }
  .goal span { position: absolute; right: 0; top: -16px; font-size: 11px; color: var(--secondary-text-color); }
  .xl { display: grid; grid-template-columns: repeat(12, minmax(0, 1fr)); gap: 4px; margin-top: 4px; }
  .xl span { font-size: 10px; color: var(--secondary-text-color); text-align: center; white-space: nowrap; overflow: visible; }
  ul.hist { list-style: none; margin: 8px 0 0; padding: 0; }
  ul.hist > li { border-bottom: 1px solid var(--divider-color); }
  ul.hist > li:last-child { border-bottom: none; }
  .hrow { width: 100%; display: flex; align-items: center; justify-content: space-between; gap: 8px; background: none; border: none; color: inherit; font: inherit; text-align: left; padding: 10px 0; cursor: pointer; }
  .hmain { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
  .hname { font-size: 15px; }
  .hdetail { padding: 0 0 12px; display: flex; flex-direction: column; gap: 8px; }
  ul.hitems { list-style: none; margin: 0; padding: 0; font-size: 14px; }
  ul.hitems li { display: flex; justify-content: space-between; gap: 8px; padding: 4px 0; }
  .row-btns { display: flex; gap: 8px; }
  .btn.danger { color: var(--error-color, #db4437); }
  .editor-body { flex: 1; overflow: auto; }
  .field-row { display: grid; grid-template-columns: 1.4fr 1fr 1fr; gap: 8px; }
  ul.eitems { list-style: none; margin: 0; padding: 0; color: var(--primary-text-color); }
  ul.eitems li { display: grid; grid-template-columns: 1fr 72px 64px 24px; gap: 6px; align-items: center; padding: 4px 0; }
  ul.eitems li.ehead { font-size: 12px; color: var(--secondary-text-color); padding: 0; text-align: center; }
  .btn.more { width: 100%; margin-top: 8px; padding: 10px; font-size: 14px; }
  ul.eitems input { padding: 6px; font-size: 14px; text-align: center; }
  @container (max-width: 759px) {
    .days .day { display: none; }
    ${WEEK.map((_, i) => `.plan:has(.chip[data-pday="${i}"].on) .day[data-day="${i}"] { display: flex; }`).join("\n    ")}
  }

  /* Pantalla ancha (PC, tablet en horizontal) */
  @container (min-width: 760px) {
    .tiles { grid-template-columns: repeat(4, minmax(0, 1fr)); }
    .prog-grid { grid-template-columns: minmax(0, 1.3fr) minmax(0, 1fr); align-items: start; }
    .plot { height: 200px; gap: 8px; }
    .xl { gap: 8px; }
    .xl span { font-size: 11px; }
    .body { padding: 20px 24px 24px; }
    .tabs { justify-content: flex-start; padding: 0 16px; gap: 8px; }
    .tab { flex: none; padding: 16px 20px 13px; }
    .tab ha-icon { display: inline-flex; }
    .hoy { display: grid; grid-template-columns: minmax(0, 1fr) 320px; gap: 24px; align-items: start; }
    .ex-head { display: grid; font-size: 12px; color: var(--secondary-text-color); text-transform: uppercase; letter-spacing: .04em; padding-bottom: 6px; border-bottom: 1px solid var(--divider-color); }
    ul.ex li, .ex-head { grid-template-columns: 28px 1fr 96px 110px; gap: 16px; }
    .chips { display: none; }
    .days { display: grid; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); gap: 12px; }
    .days .day { display: flex; }
  }
  @media (min-width: 760px) {
    .picker { inset: auto; top: 50%; left: 50%; transform: translate(-50%, -50%); width: min(560px, 92vw); height: min(640px, 86vh); border-radius: 16px; box-shadow: 0 12px 40px rgba(0,0,0,.4); }
  }
`;

if (!customElements.get("entrenos-card")) customElements.define("entrenos-card", EntrenosCard);
window.customCards = window.customCards || [];
if (!window.customCards.some((c) => c.type === "entrenos-card")) {
  window.customCards.push({ type: "entrenos-card", name: "Entrenos", description: "Plan semanal de entrenos, sesiones y progreso" });
}
console.info(`%c ENTRENOS-CARD %c ${VERSION} `, "background:#03a9f4;color:#fff", "");
