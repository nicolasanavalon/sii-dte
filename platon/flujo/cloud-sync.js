(() => {
  const queueKey = "flujoCaja.cloudQueue.v1";
  const backupKey = "flujoCaja.beforeCloud.v1";
  const pinKey = "flujoCaja.editPin.v1";
  let queue = readSaved(queueKey) || {};
  let busy = false;
  let ready = false;
  let canEdit = false;
  let timer;
  const status = document.getElementById("cloudSyncStatus");
  const retry = document.getElementById("cloudSyncRetry");
  const editButton = document.getElementById("cloudEditButton");
  const forgetPinButton = document.getElementById("cloudForgetPin");
  const syncMonths = () => [...new Set([...executiveMonthOptions(), ...Object.keys(salesByMonth)])];
  function stateFields() {
    const fields = { executiveMonth };
    for (const month of syncMonths()) {
      const state = monthSales(month);
      for (const row of state.rows) {
        for (const field of ["total", "cash", "cashPending", "cardPending"]) fields[`${month}|rows|${row.day}|${field}`] = row[field];
      }
      for (const kind of ["payments", "paymentNames", "paymentExpressions", "targets", "variations"]) {
        state[kind].forEach((value, index) => { fields[`${month}|${kind}|${["targets", "variations"].includes(kind) ? index + 1 : index}`] = value; });
      }
    }
    return fields;
  }
  let observed = stateFields();
  if (!localStorage.getItem(backupKey)) localStorage.setItem(backupKey, JSON.stringify({ fields: observed, savedAt: new Date().toISOString() }));
  function message(text, error = false) {
    status.textContent = text;
    status.dataset.error = String(error);
    retry.hidden = !error;
  }
  function storeQueue() { localStorage.setItem(queueKey, JSON.stringify(queue)); }
  function applyPermissions() {
    for (const input of document.querySelectorAll("#planningSection input")) {
      if (input.type === "checkbox") input.disabled = !canEdit;
      else input.readOnly = !canEdit;
    }
    editButton.hidden = canEdit;
    forgetPinButton.hidden = !localStorage.getItem(pinKey);
  }
  function record() {
    const current = stateFields();
    if (!canEdit) { observed = current; return; }
    for (const [key, value] of Object.entries(current)) if (value !== observed[key]) queue[key] = value;
    observed = current;
    storeQueue();
    if (Object.keys(queue).length) {
      message("Guardando en la nube…");
      clearTimeout(timer);
      timer = setTimeout(sync, 500);
    }
  }
  function applyFields(fields) {
    const merged = { ...fields, ...queue };
    for (const [key, value] of Object.entries(merged)) {
      if (key === "executiveMonth") { if (canEdit) executiveMonth = value; continue; }
      const [month, kind, id, field] = key.split("|");
      const state = monthSales(month);
      if (kind === "rows") {
        const row = state.rows.find((row) => row.day === Number(id));
        if (row) row[field] = value;
      } else if (state[kind]) state[kind][["targets", "variations"].includes(kind) ? Number(id) - 1 : Number(id)] = value;
    }
    observed = stateFields();
    // Keep a local cache without queuing cloud values as new edits.
    localStorage.setItem(EXECUTIVE_MONTH_KEY, executiveMonth);
    for (const month of syncMonths()) {
      const state = monthSales(month);
      localStorage.setItem(`flujoCaja.pendingSales.${month}.v1`, JSON.stringify(Object.fromEntries(state.rows.map((row) => [row.day, row]))));
      localStorage.setItem(`flujoCaja.salesPlan.${month}.v1`, JSON.stringify({
        payments: Object.fromEntries(paymentCategories.map((name, index) => [name, state.payments[index]])),
        paymentNames: state.paymentNames, paymentExpressions: state.paymentExpressions,
        targets: Object.fromEntries(state.rows.map((row, index) => [row.day, state.targets[index]])),
        variations: Object.fromEntries(state.rows.map((row, index) => [row.day, state.variations[index]])),
      }));
    }
    renderExecutiveMonthOptions();
    renderPendingSales();
    renderExecutive();
    applyPermissions();
  }
  async function api(method, fields) {
    const headers = fields ? { "Content-Type": "application/json" } : {};
    const editPin = localStorage.getItem(pinKey);
    if (editPin) headers["X-Edit-Pin"] = editPin;
    const response = await fetch("/api/executive", {
      method, cache: "no-store", credentials: "omit", headers,
      body: fields ? JSON.stringify({ fields }) : undefined,
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error(`Cloud HTTP ${response.status}`);
    const body = await response.json();
    if (!body.fields) throw new Error("Invalid cloud response");
    canEdit = body.canEdit === true;
    applyPermissions();
    return body.fields;
  }
  async function unlockEditing() {
    const entered = window.prompt("Ingresa el PIN para editar");
    if (entered === null) return;
    const pin = entered.trim();
    if (!pin) return;
    localStorage.setItem(pinKey, pin);
    try {
      const fields = await api("GET");
      if (!canEdit) {
        localStorage.removeItem(pinKey);
        applyPermissions();
        window.alert("PIN incorrecto");
        message("Solo lectura · PIN incorrecto", true);
        return;
      }
      ready = true;
      applyFields(fields);
      message("Edición habilitada");
    } catch (error) {
      message("No se pudo validar el PIN", true);
    }
  }
  function forgetPin() {
    localStorage.removeItem(pinKey);
    canEdit = false;
    ready = false;
    applyPermissions();
    message("Solo lectura");
  }
  async function sync() {
    if (busy) return;
    busy = true;
    try {
      if (!ready) {
        await api("GET");
        // Import historical browser data only where the cloud has no field.
        // November is recovered from the user's explicit screenshot backup.
        const legacy = Object.fromEntries(Object.entries(observed).filter(([key, value]) => {
          if (!key.startsWith("Oct-26|")) return false;
          if (key.includes("|paymentNames|")) return value !== paymentCategories[Number(key.split("|")[2])];
          return value !== 0 && value !== false && value !== "";
        }));
        if (canEdit) await api("POST", legacy);
        ready = true;
      }
      while (canEdit && Object.keys(queue).length) {
        const batch = { ...queue };
        message("Guardando en la nube…");
        await api("PATCH", batch);
        for (const [key, value] of Object.entries(batch)) if (queue[key] === value) delete queue[key];
        storeQueue();
      }
      const fields = await api("GET");
      const active = document.activeElement;
      if (!active || !["INPUT", "SELECT"].includes(active.tagName)) applyFields(fields);
      message(canEdit && Object.keys(queue).length ? "Cambios pendientes de guardar" : "Sincronizado en la nube");
    } catch (error) {
      message("Sin conexión a la nube · cambios guardados en este dispositivo", true);
      console.error("Executive sync", error.message);
    } finally {
      busy = false;
    }
  }
  window.ExecutiveSync = { record, sync };
  editButton.addEventListener("click", unlockEditing);
  forgetPinButton.addEventListener("click", forgetPin);
  retry.addEventListener("click", sync);
  window.addEventListener("online", sync);
  window.addEventListener("focus", sync);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) sync(); });
  setInterval(sync, 5000);
  applyPermissions();
  message("Conectando con la nube…");
  sync();
})();
