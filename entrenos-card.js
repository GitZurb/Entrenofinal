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

const VERSION = "0.1.0";
const DAYS = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"];
const FREE_TYPES = ["Fuerza", "Cardio", "Movilidad", "Deporte", "Otro"];

const pad = (n) => String(n).padStart(2, "0");
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const localDT = (d) => `${ymd(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}:00`;
const isoLocal = (d) => {
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  return `${ymd(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`;
};
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const norm = (s) => String(s || "").trim().toLowerCase();

/** "Press de banca plano | 3x10 | 60 kg" -> {name, sets, kg} */
function parseLine(line) {
  const parts = line.replace(/^[-•✓\s]+/, "").split("|").map((p) => p.trim());
  if (!parts[0]) return null;
  const kgMatch = (parts[2] || "").match(/([\d.,]+)/);
  return { name: parts[0], sets: parts[1] || "", kg: kgMatch ? kgMatch[1].replace(",", ".") : "" };
}
const parseLines = (text) => String(text || "").split("\n").map(parseLine).filter(Boolean);

class EntrenosCard extends HTMLElement {
  setConfig(config) {
    this._config = {
      plan_calendar: "calendar.plan_semanal",
      history_calendar: "calendar.entrenos",
      catalog: "todo.catalogo_de_ejercicios",
      weekly_goal: 4,
      ...config,
    };
    this._tab = "hoy";
    this._state = { loading: true, error: null, plan: null, exercises: [], todaySessions: [], lastKg: {}, form: null, saving: false, toast: null };
    if (!this.shadowRoot) this.attachShadow({ mode: "open" });
    this._render();
  }

  set hass(hass) {
    const first = !this._hass;
    this._hass = hass;
    if (first) this._load();
    // Recargar al cambiar de día con la tarjeta abierta.
    const today = ymd(new Date());
    if (this._day && this._day !== today) this._load();
  }

  getCardSize() { return 8; }
  static getStubConfig() { return {}; }

  // ---------- datos ----------

  async _events(entity, start, end) {
    const res = await this._hass.callWS({
      type: "call_service", domain: "calendar", service: "get_events",
      service_data: { start_date_time: isoLocal(start), end_date_time: isoLocal(end) },
      target: { entity_id: entity }, return_response: true,
    });
    const r = res.response || {};
    return (r[entity] && r[entity].events) || [];
  }

  _storeKey() { return `entrenos-card:${this._day}`; }

  async _load() {
    this._day = ymd(new Date());
    const s = this._state;
    s.loading = true; s.error = null;
    this._render();
    try {
      const now = new Date();
      const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      const dayEnd = new Date(dayStart.getTime() + 86400000);
      const histStart = new Date(dayStart.getTime() - 120 * 86400000);
      const [planEvents, history] = await Promise.all([
        this._events(this._config.plan_calendar, dayStart, dayEnd),
        this._events(this._config.history_calendar, histStart, dayEnd),
      ]);
      // Rutina de hoy: el primer evento del plan que caiga hoy.
      s.plan = planEvents[0] || null;
      const planned = s.plan ? parseLines(s.plan.description) : [];

      // Último peso usado por ejercicio (las sesiones vienen en orden cronológico).
      s.lastKg = {};
      for (const ev of history) for (const l of parseLines(ev.description)) if (l.kg) s.lastKg[norm(l.name)] = l.kg;
      s.todaySessions = history.filter((ev) => String(ev.start).slice(0, 10) === this._day);

      // Estado de la sesión en curso (casillas y pesos) guardado en este navegador hasta guardar.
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
      const done = s.exercises.filter((e) => e.done);
      lines = done.map((e) => [e.name, e.sets, e.kg ? `${e.kg} kg` : ""].filter(Boolean).join(" | "));
      summary = s.plan && s.plan.summary ? s.plan.summary : `Rutina ${DAYS[end.getDay()]}`;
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
      s.toast = "Sesión guardada";
      setTimeout(() => { s.toast = null; this._render(); }, 3000);
      await this._load();
    } catch (e) {
      s.toast = `No se pudo guardar: ${e && e.message ? e.message : e}`;
    }
    s.saving = false; this._render();
  }

  // ---------- vista ----------

  _render() {
    if (!this.shadowRoot) return;
    const s = this._state;
    this.shadowRoot.innerHTML = `<style>${STYLE}</style>
      <ha-card>
        <nav class="tabs">
          ${["hoy", "plan", "progreso"].map((t) => `<button class="tab ${this._tab === t ? "on" : ""}" data-tab="${t}">${t === "hoy" ? "Hoy" : t === "plan" ? "Plan" : "Progreso"}</button>`).join("")}
        </nav>
        <div class="body">${this._tab === "hoy" ? this._renderHoy() : this._renderSoon()}</div>
        ${s.toast ? `<div class="toast">${esc(s.toast)}</div>` : ""}
      </ha-card>`;
    this._bind();
  }

  _renderSoon() {
    const what = this._tab === "plan" ? "montar la semana con el catálogo" : "ver tus cifras e historial";
    return `<div class="empty"><ha-icon icon="mdi:hammer-wrench"></ha-icon><p>Aquí podrás ${what}.</p><p class="muted">Llega en la siguiente fase.</p></div>`;
  }

  _renderHoy() {
    const s = this._state;
    const now = new Date();
    const dayName = DAYS[now.getDay()];
    const title = dayName.charAt(0).toUpperCase() + dayName.slice(1);
    if (s.loading) return `<div class="empty"><p class="muted">Cargando…</p></div>`;
    if (s.error) return `<div class="empty"><p>No he podido leer los calendarios.</p><p class="muted">${esc(s.error)}</p><button class="btn" data-act="reload">Reintentar</button></div>`;

    const doneToday = s.todaySessions.length
      ? `<div class="banner"><ha-icon icon="mdi:check-circle"></ha-icon>Hoy ya has guardado ${s.todaySessions.length === 1 ? "una sesión" : `${s.todaySessions.length} sesiones`}: ${s.todaySessions.map((e) => esc(e.summary)).join(", ")}</div>`
      : "";

    if (s.form) return `<h2>${title}</h2>${this._renderForm()}`;

    let list;
    if (!s.exercises.length) {
      list = `<div class="empty"><ha-icon icon="mdi:sofa-outline"></ha-icon><p>${s.plan ? "La rutina de hoy no tiene ejercicios." : "Hoy toca descanso."}</p><p class="muted">Si entrenas igualmente, guárdalo como sesión libre.</p></div>`;
    } else {
      const doneCount = s.exercises.filter((e) => e.done).length;
      list = `<p class="muted sub">${esc(s.plan.summary || "Rutina de hoy")} · ${doneCount} de ${s.exercises.length} hechos</p>
        <ul class="ex">${s.exercises.map((e, i) => `
          <li class="${e.done ? "done" : ""}">
            <label class="chk"><input type="checkbox" data-i="${i}" data-f="done" ${e.done ? "checked" : ""}><span></span></label>
            <div class="name">${esc(e.name)}${e.lastKg ? `<span class="muted small">Última vez: ${esc(e.lastKg)} kg</span>` : ""}</div>
            <input class="sets" data-i="${i}" data-f="sets" value="${esc(e.sets)}" placeholder="3x10" aria-label="Series x repeticiones de ${esc(e.name)}">
            <div class="kg"><input data-i="${i}" data-f="kg" value="${esc(e.kg)}" inputmode="decimal" placeholder="—" aria-label="Peso de ${esc(e.name)}"><span>kg</span></div>
          </li>`).join("")}</ul>`;
    }
    const canSave = s.exercises.some((e) => e.done);
    return `<h2>${title}</h2>${doneToday}${list}
      <div class="actions">
        ${s.exercises.length ? `<button class="btn primary" data-act="open-rutina" ${canSave ? "" : "disabled"}>Guardar sesión</button>` : ""}
        <button class="btn" data-act="open-libre">Sesión libre</button>
      </div>
      ${s.exercises.length && !canSave ? `<p class="muted small center">Marca los ejercicios que hagas para poder guardar.</p>` : ""}`;
  }

  _renderForm() {
    const s = this._state, f = s.form;
    const isFree = f.kind === "libre";
    const done = s.exercises.filter((e) => e.done);
    return `<div class="form">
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
    </div>`;
  }

  _bind() {
    const root = this.shadowRoot, s = this._state;
    root.querySelectorAll("[data-tab]").forEach((b) => b.addEventListener("click", () => { this._tab = b.dataset.tab; this._render(); }));
    root.querySelectorAll("[data-act]").forEach((b) => b.addEventListener("click", () => {
      const a = b.dataset.act;
      if (a === "reload") this._load();
      else if (a === "open-rutina") { s.form = { kind: "rutina", minutes: "60", notes: "" }; this._render(); }
      else if (a === "open-libre") { s.form = { kind: "libre", type: FREE_TYPES[0], title: "", minutes: "45", notes: "" }; this._render(); }
      else if (a === "cancel") { s.form = null; this._render(); }
      else if (a === "save") this._saveSession(s.form.kind);
    }));
    root.querySelectorAll("input[data-i]").forEach((inp) => {
      const ev = inp.type === "checkbox" ? "change" : "input";
      inp.addEventListener(ev, () => {
        const e = s.exercises[Number(inp.dataset.i)], f = inp.dataset.f;
        if (f === "done") {
          e.done = inp.checked; this._persist(); this._render();
        } else {
          e[f] = inp.value; this._persist();
        }
      });
    });
    root.querySelectorAll("[data-ff]").forEach((inp) => inp.addEventListener("input", () => { s.form[inp.dataset.ff] = inp.value; }));
  }
}

const STYLE = `
  :host { display: block; }
  ha-card { overflow: hidden; }
  .tabs { display: flex; border-bottom: 1px solid var(--divider-color); }
  .tab { flex: 1; background: none; border: none; padding: 14px 8px 12px; font: inherit; font-size: 15px; color: var(--secondary-text-color); cursor: pointer; border-bottom: 3px solid transparent; }
  .tab.on { color: var(--primary-text-color); font-weight: 600; border-bottom-color: var(--primary-color); }
  .body { padding: 16px; }
  h2 { margin: 0 0 4px; font-size: 22px; font-weight: 600; }
  h3 { margin: 0 0 12px; font-size: 17px; }
  .muted { color: var(--secondary-text-color); }
  .small { font-size: 12px; }
  .sub { margin: 0 0 12px; }
  .center { text-align: center; }
  .banner { display: flex; gap: 8px; align-items: center; margin: 8px 0 12px; padding: 10px 12px; border-radius: 10px; background: rgba(var(--rgb-success-color, 76, 175, 80), 0.15); font-size: 14px; }
  .banner ha-icon { color: var(--success-color, #4caf50); flex: none; }
  ul.ex { list-style: none; margin: 0; padding: 0; }
  ul.ex li { display: grid; grid-template-columns: 28px 1fr 64px 76px; gap: 8px; align-items: center; padding: 10px 0; border-bottom: 1px solid var(--divider-color); }
  ul.ex li:last-child { border-bottom: none; }
  ul.ex li.done .name { color: var(--secondary-text-color); }
  .name { display: flex; flex-direction: column; font-size: 15px; line-height: 1.3; }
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
  .actions { display: flex; flex-direction: column; gap: 8px; margin-top: 16px; }
  .btn { font: inherit; font-size: 15px; font-weight: 600; padding: 12px; border-radius: 12px; cursor: pointer; border: 1px solid var(--divider-color); background: none; color: var(--primary-text-color); }
  .btn.primary { background: var(--primary-color); border-color: var(--primary-color); color: var(--text-primary-color, #fff); }
  .btn:disabled { opacity: .45; cursor: default; }
  .empty { text-align: center; padding: 24px 8px; }
  .empty ha-icon { --mdc-icon-size: 40px; color: var(--secondary-text-color); }
  .empty p { margin: 8px 0 0; }
  .field { display: flex; flex-direction: column; gap: 4px; margin-bottom: 12px; font-size: 13px; color: var(--secondary-text-color); }
  .field input, .field select, .field textarea { font-size: 15px; }
  ul.summary { margin: 0 0 12px; padding-left: 18px; }
  ul.summary li { margin: 4px 0; }
  .toast { position: sticky; bottom: 0; margin: 0 16px 16px; padding: 10px 14px; border-radius: 10px; background: var(--primary-text-color); color: var(--card-background-color, #fff); font-size: 14px; text-align: center; }
`;

customElements.define("entrenos-card", EntrenosCard);
window.customCards = window.customCards || [];
window.customCards.push({ type: "entrenos-card", name: "Entrenos", description: "Plan semanal de entrenos, sesiones y progreso" });
console.info(`%c ENTRENOS-CARD %c ${VERSION} `, "background:#03a9f4;color:#fff", "");
