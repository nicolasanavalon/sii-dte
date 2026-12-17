/* Flujo de caja · almacenamiento privado.
 *
 * Los datos viven en el repositorio PRIVADO nicolasanavalon/flujo-caja-datos (carpeta datos/).
 * Esta página (pública) no trae ningún dato: los lee con una llave de GitHub que solo da acceso a ese
 * repositorio. La llave queda guardada en este teléfono, así la app abre sin PIN. El PIN solo protege la
 * clave del banco (AES-GCM + PBKDF2) y se pide al apretar "Actualizar" en la pestaña Banco. Además, aquí se atienden las mismas rutas /api/... que usaba la versión anterior, para que el
 * resto de la app funcione igual.
 */
(() => {
  const OWNER = "nicolasanavalon", REPO = "flujo-caja-datos", RAMA = "main";
  const LLAVE = "flujoCaja.llave.v1";          // formato anterior: llave cifrada con el PIN (se migra una vez)
  const TOKEN = "flujoCaja.token.v1";          // llave de GitHub guardada en este teléfono (abre sin PIN)
  const API = `https://api.github.com/repos/${OWNER}/${REPO}/contents/`;
  const RUTAS = { matriz: "datos/matriz.json", ejecutivo: "datos/ejecutivo.json", banco: "datos/banco.json" };
  let token = null, pinActual = null;
  const BANCO = "flujoCaja.bancoClave.v1";
  const cache = {};   // ruta -> {etag, sha, datos}

  // ------------------------------------------------------------------ cifrado de la llave con el PIN
  const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
  const deb64 = (txt) => Uint8Array.from(atob(txt), (c) => c.charCodeAt(0));
  async function clave(pin, sal) {
    const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(pin), "PBKDF2", false, ["deriveKey"]);
    return crypto.subtle.deriveKey({ name: "PBKDF2", salt: sal, iterations: 310000, hash: "SHA-256" }, base,
      { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  }
  async function cifrarConPin(texto, pin) {
    const sal = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await clave(pin, sal), new TextEncoder().encode(texto));
    return JSON.stringify({ sal: b64(sal), iv: b64(iv), ct: b64(ct) });
  }
  async function descifrarConPin(guardado, pin) {
    const g = JSON.parse(guardado || "null");
    if (!g) return null;
    try {
      const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: deb64(g.iv) }, await clave(pin, deb64(g.sal)), deb64(g.ct));
      return new TextDecoder().decode(pt);
    } catch { return null; }
  }
  async function guardarLlave(tk, pin) {
    const sal = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await clave(pin, sal), new TextEncoder().encode(tk));
    localStorage.setItem(LLAVE, JSON.stringify({ sal: b64(sal), iv: b64(iv), ct: b64(ct) }));
  }
  async function abrirLlave(pin) {
    const g = JSON.parse(localStorage.getItem(LLAVE) || "null");
    if (!g) return null;
    try {
      const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: deb64(g.iv) }, await clave(pin, deb64(g.sal)), deb64(g.ct));
      return new TextDecoder().decode(pt);
    } catch { return null; }
  }

  // ------------------------------------------------------------------ Face ID (llave de acceso con PRF)
  // Face ID entrega un secreto que solo existe dentro del iPhone (extensión PRF de las llaves de acceso). Con ese
  // secreto se cifra el PIN en este teléfono: al entrar con Face ID se recupera el PIN sin escribirlo.
  const FACE = "flujoCaja.faceid.v1";
  async function llaveFace(secreto) {
    const base = await crypto.subtle.importKey("raw", secreto, "HKDF", false, ["deriveKey"]);
    return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: new TextEncoder().encode("flujo-faceid"), info: new Uint8Array() },
      base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  }
  async function secretoFace(credId, sal) {
    const a = await navigator.credentials.get({ publicKey: { challenge: crypto.getRandomValues(new Uint8Array(32)),
      rpId: location.hostname, allowCredentials: [{ type: "public-key", id: credId }], userVerification: "required",
      timeout: 60000, extensions: { prf: { eval: { first: sal } } } } });
    const r = a.getClientExtensionResults().prf?.results?.first;
    if (!r) throw new Error("Este teléfono no entregó la llave de Face ID (necesita iOS 18 o más nuevo).");
    return r;
  }
  async function activarFaceId() {
    if (!pinActual) throw new Error("Vuelve a entrar con tu PIN");
    if (!window.PublicKeyCredential) throw new Error("Este navegador no permite Face ID aquí.");
    const sal = crypto.getRandomValues(new Uint8Array(32));
    const cred = await navigator.credentials.create({ publicKey: {
      rp: { name: "Flujo de caja", id: location.hostname },
      user: { id: crypto.getRandomValues(new Uint8Array(16)), name: "Flujo de caja", displayName: "Flujo de caja" },
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }],
      authenticatorSelection: { authenticatorAttachment: "platform", residentKey: "preferred", userVerification: "required" },
      timeout: 60000, extensions: { prf: { eval: { first: sal } } } } });
    const ext = cred.getClientExtensionResults().prf || {};
    if (ext.enabled === false) throw new Error("Este teléfono no permite usar Face ID para esto (necesita iOS 18 o más nuevo).");
    const secreto = ext.results?.first || await secretoFace(cred.rawId, sal);   // el iPhone suele pedir Face ID 2 veces aquí
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await llaveFace(secreto), new TextEncoder().encode(pinActual));
    localStorage.setItem(FACE, JSON.stringify({ cred: b64(cred.rawId), sal: b64(sal), iv: b64(iv), ct: b64(ct) }));
  }
  async function pinConFaceId() {
    const g = JSON.parse(localStorage.getItem(FACE) || "null");
    if (!g) throw new Error("Face ID no está activado en este teléfono");
    const secreto = await secretoFace(deb64(g.cred), deb64(g.sal));
    try {
      const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: deb64(g.iv) }, await llaveFace(secreto), deb64(g.ct));
      return new TextDecoder().decode(pt);
    } catch { throw new Error("No pude abrir con Face ID; entra con el PIN y vuelve a activarlo."); }
  }

  // ------------------------------------------------------------------ GitHub (contents API)
  const utf8a64 = (txt) => { const b = new TextEncoder().encode(txt); let s = ""; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(s); };
  const de64utf8 = (txt) => new TextDecoder().decode(deb64(txt.replace(/\n/g, "")));
  async function gh(url, opts = {}) {
    const r = await fetch(url, { ...opts, cache: "no-store", headers: { Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", ...(opts.headers || {}) } });
    return r;
  }
  async function leer(ruta, { fresco = false } = {}) {
    const c = cache[ruta];
    const r = await gh(`${API}${ruta}?ref=${RAMA}`, { headers: c && !fresco ? { "If-None-Match": c.etag } : {} });
    if (r.status === 304 && c) return c.datos;
    if (r.status === 404) { cache[ruta] = { etag: "", sha: null, datos: null }; return null; }
    if (r.status === 401 || r.status === 403) throw new Error("La llave de GitHub no tiene acceso a los datos");
    if (!r.ok) throw new Error(`GitHub ${r.status}`);
    const j = await r.json();
    let texto = j.content ? de64utf8(j.content) : "";
    if (!texto && j.size) {   // > 1 MB: pedirlo crudo
      const r2 = await gh(`${API}${ruta}?ref=${RAMA}`, { headers: { Accept: "application/vnd.github.raw+json" } });
      texto = await r2.text();
    }
    const datos = texto ? JSON.parse(texto) : null;
    cache[ruta] = { etag: r.headers.get("ETag") || "", sha: j.sha, datos };
    return datos;
  }
  async function escribir(ruta, datos, mensaje) {
    const c = cache[ruta] || {};
    const r = await gh(`${API}${ruta}`, { method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: mensaje, branch: RAMA, content: utf8a64(JSON.stringify(datos, null, 1)), ...(c.sha ? { sha: c.sha } : {}) }) });
    if (r.status === 409 || r.status === 422) return false;   // alguien escribió antes: reintentar
    if (!r.ok) throw new Error(`GitHub ${r.status} al guardar`);
    const j = await r.json();
    cache[ruta] = { etag: "", sha: j.content.sha, datos };
    return true;
  }
  /** Lee lo último, aplica fn (que modifica y devuelve el resultado) y guarda; si hubo choque, repite. */
  async function cambiar(ruta, fn, mensaje, vacio) {
    for (let i = 0; i < 5; i++) {
      const leido = (await leer(ruta, { fresco: true })) ?? vacio;
      const actual = structuredClone(leido);
      const res = fn(actual);
      if (JSON.stringify(actual) === JSON.stringify(leido)) return res;   // nada cambió: no escribir
      if (await escribir(ruta, actual, mensaje)) return res;
      await new Promise((ok) => setTimeout(ok, 400 + Math.random() * 600));
    }
    throw new Error("No se pudo guardar (otro cambio al mismo tiempo). Intenta de nuevo.");
  }
  async function respaldo(nombre, datos) {
    const ruta = `respaldos/${new Date().toISOString().replace(/[:.]/g, "-")}-${nombre}.json`;
    const r = await gh(`${API}${ruta}`, { method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: `Respaldo ${nombre}`, branch: RAMA, content: utf8a64(JSON.stringify(datos)) }) });
    if (!r.ok) throw new Error("No se pudo guardar el respaldo; no se cambió nada");
    return ruta;
  }

  // ------------------------------------------------------------------ banco (misma lógica que la versión anterior)
  const normal = (t) => String(t || "").normalize("NFKC").trim().replace(/\s+/g, " ").toLocaleLowerCase("es-CL");
  // Orden del banco: fecha (más nueva primero) y, dentro del día, el orden de la última descarga.
  const ordenar = (movs) => movs.map((m, i) => [m, i]).sort(([a, ia], [c, ic]) => c.fecha.localeCompare(a.fecha) ||
    (a.orden ?? 1e9) - (c.orden ?? 1e9) || ia - ic).map(([m]) => m);
  /** Corte automático: el movimiento donde el saldo del banco es igual al "Saldo acumulado teórico" del flujo
   *  (y su monto es el "Último dato cargado"). Ese y los anteriores ya están en el flujo; los posteriores, no. */
  function corteAutomatico(movs) {
    const matriz = cache[RUTAS.matriz]?.datos;
    if (!matriz) return -1;
    const fila = (l) => matriz.rows.find((r) => r.label === l)?.values || {};
    const teorico = fila("Saldo acumulado teórico"), ultimo = fila("Último dato cargado");
    for (const mes of [...matriz.months].reverse()) {
      const t = teorico[mes];
      if (!Number.isFinite(t) || t === 0) continue;
      const u = ultimo[mes];
      let k = movs.findIndex((m) => m.saldo === t && (m.cargo || m.abono) === u);
      if (k < 0) k = movs.findIndex((m) => m.saldo === t);
      return k;
    }
    return -1;
  }
  // Sugerencia de variable: aprende de lo que ya asignaste (lo más reciente manda) y, si no hay nada aprendido,
  // usa reglas base por el nombre del movimiento.
  const claveDesc = (d) => normal(d).replace(/[\d*#]+/g, " ").replace(/\s+/g, " ").trim();
  const REGLAS = [
    [/transbank/, "abono", "Ventas Transbank"],
    [/deposito en efectivo/, "abono", "Ventas en efectivo"],
    [/instituciones previsionales/, "cargo", "Imposiciones"],
    [/parking|estacionamiento/, "cargo", "Estacionamientos"],
    [/lider|hiper |jumbo|unimarc|santa isabel/, "cargo", "Super Casa"],
    [/panificadora|bigger|icb|procesadora de alimentos|alimentos y frutos|agrosuper|bestfruit|bidfood|supplag|los cabros|dps chile|coca cola|lo valledo|frutalvento|arizona|surandes|comas ltda|plasticos/, "cargo", "Proveedores mercaderías"],
  ];
  function sugeridor(movs) {
    const exacta = new Map(), suelta = new Map();
    const ord = movs.filter((m) => m.variable && !m.por_cargar).sort((a, c) => a.fecha.localeCompare(c.fecha));
    for (const m of ord) {   // de más antiguo a más nuevo: lo último que asignaste queda
      const tipo = m.abono ? "abono" : "cargo", k = claveDesc(m.descripcion);
      exacta.set(`${tipo}|${k}`, m.variable);
      const corta = k.split(" ").slice(0, 3).join(" ");
      suelta.set(`${tipo}|${corta}`, m.variable);
    }
    return (m) => {
      const tipo = m.abono ? "abono" : "cargo", k = claveDesc(m.descripcion);
      const v = exacta.get(`${tipo}|${k}`) || suelta.get(`${tipo}|${k.split(" ").slice(0, 3).join(" ")}`);
      if (v) return v;
      const regla = REGLAS.find(([re, t]) => t === tipo && re.test(k));
      return regla ? regla[2] : null;
    };
  }
  function vistaBanco(b) {
    b = b || { estado: null, movimientos: [] };
    const orden = ordenar(b.movimientos);
    const manual = b.fecha_corte || null;
    const k = manual ? -1 : corteAutomatico(orden);
    const corteMov = k >= 0 ? orden[k] : null;
    const conVariable = orden.filter((m) => m.variable);
    const usados = new Set();   // cada movimiento clasificado sirve de pareja para UN solo cruce
    const movimientos = orden.map((m, i) => {
      let registrado = false, motivo = null, asociado = null;
      if (m.registrado_manual === true) { registrado = true; motivo = "manual"; }
      else if (m.registrado_manual === false) registrado = false;
      else if (manual ? m.fecha <= manual : k >= 0 && i >= k) { registrado = true; motivo = "corte"; }
      else if (!m.variable) {   // cruce: mismo monto y tipo, ±3 días, ya clasificado
        const t = Date.parse(m.fecha);
        // Dos filas del banco con su propio saldo son movimientos REALES distintos (p. ej. dos traspasos de
        // $7.500 a personas distintas): no se cruzan. El cruce es solo para un duplicado (foto/manual sin saldo).
        const real = (x) => Number.isFinite(x.saldo);
        const par = conVariable.find((o) => o.id !== m.id && !usados.has(o.id) && o.cargo === m.cargo && o.abono === m.abono &&
          Math.abs(Date.parse(o.fecha) - t) <= 3 * 864e5 && !(real(o) && real(m)));
        if (par) usados.add(par.id);
        if (par) { registrado = true; motivo = "cruce"; asociado = { id: par.id, fecha: par.fecha, descripcion: par.descripcion, cargo: par.cargo, abono: par.abono, variable: par.variable }; }
      }
      // Pendiente = todavía no se carga al flujo (sin variable, o asignado pero sin tocar "Cargar movimientos").
      const pendiente = !registrado && (!m.variable || m.por_cargar === true);
      return { ...m, registrado, motivo, asociado, pendiente };
    });
    const sugerir = sugeridor(movimientos);
    for (const m of movimientos) {
      m.sugerida = m.pendiente && !m.variable && !m.por_cargar ? sugerir(m) : null;
    }
    const tot = new Map();
    for (const m of movimientos) {
      if (m.registrado || m.pendiente || !m.variable || m.variable === "No considerar") continue;
      const key = `${m.mes}|${m.variable}`;
      const t = tot.get(key) || { mes: m.mes, variable: m.variable, cargos: 0, abonos: 0 };
      t.cargos += m.cargo; t.abonos += m.abono; tot.set(key, t);
    }
    const matriz = cache[RUTAS.matriz]?.datos;
    const variables = matriz ? matriz.rows.filter((r) => r.kind === "line").map((r) => r.label).filter((l, i, a) => a.indexOf(l) === i) : [];
    let ultimo = null;
    for (let i = movimientos.length - 1; i >= 0; i--) {   // de más antiguo a más nuevo
      if (movimientos[i].pendiente) break;
      ultimo = movimientos[i];
    }
    const estado = b.estado ? { ...b.estado, ultimo_monto: ultimo ? (ultimo.cargo || ultimo.abono) : null, ultimo_mes: ultimo ? (ultimo.mes || ultimo.fecha.slice(0, 7)) : null } : null;
    return { estado, movimientos, totales: [...tot.values()].sort((a, c) => c.mes.localeCompare(a.mes) || a.variable.localeCompare(c.variable)),
      variables, canEdit: true, fecha_corte: manual || corteMov?.fecha || null, fecha_manual: b.fecha_manual || null,
      corte_detalle: corteMov ? `${corteMov.descripcion} · $${(corteMov.cargo || corteMov.abono).toLocaleString("es-CL")}` : (manual ? "fecha elegida a mano" : "sin calce con el flujo"),
      pendientes: movimientos.filter((m) => m.pendiente).length,
      por_cargar: movimientos.filter((m) => m.pendiente && (m.variable || m.sugerida)).length, registrados: movimientos.filter((m) => m.registrado).length };
  }
  function cambioBanco(b, cuerpo) {
    if ("fecha_corte" in cuerpo) { b.fecha_corte = cuerpo.fecha_corte || null; return; }
    if (Array.isArray(cuerpo.cargar)) {   // botón "Cargar movimientos": quedan en el flujo y salen de la lista
      const porId = new Map(cuerpo.cargar.map((c) => [c.id, c]));
      for (const m of b.movimientos) {
        const c = porId.get(m.id);
        if (!c || !c.variable) continue;
        m.variable = c.variable;
        if (/^\d{4}-\d{2}$/.test(c.mes || "")) m.mes = c.mes;
        delete m.por_cargar;
      }
      return;
    }
    const ids = new Set(cuerpo.ids || [cuerpo.id]);
    for (const m of b.movimientos) {
      if (!ids.has(m.id)) continue;
      if ("variable" in cuerpo) m.variable = cuerpo.variable || null;
      if ("mes" in cuerpo && /^\d{4}-\d{2}$/.test(cuerpo.mes)) m.mes = cuerpo.mes;
      if ("registrado" in cuerpo) m.registrado_manual = !!cuerpo.registrado;
      if (cuerpo.por_cargar === true) m.por_cargar = true;
    }
  }
  // Fotos: une lo confirmado con lo guardado sin duplicar (misma fecha, monto, tipo y saldo si lo hay).
  async function idFoto(m) {
    const base = [m.fecha, m.descripcion, "", "", m.cargo, m.abono, m.saldo ?? ""].join("|");
    const h = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(base));
    return "f" + [...new Uint8Array(h)].map((x) => x.toString(16).padStart(2, "0")).join("").slice(0, 15);
  }
  async function confirmarFotos(cuerpo) {
    const nuevos = [];
    for (const f of cuerpo.movimientos || []) {
      const m = { fecha: f.fecha, descripcion: String(f.descripcion || "").trim(), canal: "Foto", documento: "",
        cargo: f.tipo === "cargo" ? f.monto : 0, abono: f.tipo === "abono" ? f.monto : 0, saldo: f.saldo ?? null,
        variable: null, mes: f.fecha.slice(0, 7), origen: "foto" };
      m.id = await idFoto(m);
      nuevos.push(m);
    }
    let resultado;
    const ruta = await respaldo("banco-antes-fotos", (await leer(RUTAS.banco, { fresco: true })) || {});
    await cambiar(RUTAS.banco, (b) => {
      b.movimientos ||= [];
      let n = 0, ya = 0;
      for (const m of nuevos) {
        const igual = b.movimientos.some((o) => o.id === m.id || (o.fecha === m.fecha && o.cargo === m.cargo && o.abono === m.abono &&
          (m.saldo == null || o.saldo == null || o.saldo === m.saldo)));
        if (igual) ya++; else { b.movimientos.push(m); n++; }
      }
      if (Number.isSafeInteger(cuerpo.saldo_disponible) || Number.isSafeInteger(cuerpo.saldo_contable)) {
        b.estado = { ...(b.estado || {}), actualizado: cuerpo.cargado || new Date().toISOString(),
          saldo_disponible: cuerpo.saldo_disponible ?? b.estado?.saldo_disponible ?? null,
          saldo_contable: cuerpo.saldo_contable ?? cuerpo.saldo_disponible ?? b.estado?.saldo_contable ?? null };
      }
      resultado = { nuevos: n, ya_estaban: ya, respaldo_id: ruta };
    }, "Banco: movimientos cargados desde fotos", { estado: null, movimientos: [] });
    return resultado;
  }

  // ------------------------------------------------------------------ rutas /api/... atendidas aquí
  const json = (datos, status = 200) => new Response(JSON.stringify(datos), { status, headers: { "Content-Type": "application/json" } });
  async function atender(url, opts) {
    const metodo = (opts.method || "GET").toUpperCase();
    const cuerpo = opts.body ? JSON.parse(opts.body) : null;
    const ruta = url.pathname.replace(/^.*\/api\//, "/api/");
    if (ruta === "/api/executive") {
      if (metodo === "GET") return json({ canEdit: true, fields: ((await leer(RUTAS.ejecutivo)) || {}).fields || {} });
      const fields = cuerpo?.fields || {};
      if (!Object.keys(fields).length) return json({ canEdit: true, fields: ((await leer(RUTAS.ejecutivo)) || {}).fields || {} });
      const res = await cambiar(RUTAS.ejecutivo, (e) => {
        e.fields ||= {};
        for (const [k, v] of Object.entries(fields)) if (metodo === "PATCH" || !(k in e.fields)) e.fields[k] = v;
        return e.fields;
      }, "Ejecutivo: cambios desde la app", { fields: {} });
      return json({ canEdit: true, fields: res });
    }
    if (ruta === "/api/banco") {
      if (metodo === "PATCH") {
        await cambiar(RUTAS.banco, (b) => { b.movimientos ||= []; for (const c of (Array.isArray(cuerpo.lote) ? cuerpo.lote : [cuerpo])) cambioBanco(b, c); }, "Banco: clasificación", { estado: null, movimientos: [] });
        return json({ ok: true });
      }
      return json(vistaBanco(await leer(RUTAS.banco)));
    }
    if (ruta === "/api/banco-fotos/confirmar") return json(await confirmarFotos(cuerpo));
    if (ruta === "/api/banco-fotos/respaldo") {
      const r = await gh(`${API}${url.searchParams.get("id")}?ref=${RAMA}`, { headers: { Accept: "application/vnd.github.raw+json" } });
      return r.ok ? json(await r.json()) : json({ error: "Respaldo no encontrado" }, 404);
    }
    return json({ error: "Ruta desconocida" }, 404);
  }
  const fetchOriginal = window.fetch.bind(window);
  window.fetch = async (entrada, opts = {}) => {
    const url = new URL(typeof entrada === "string" ? entrada : entrada.url, location.href);
    if (url.origin === location.origin && url.pathname.includes("/api/")) {
      try { return await atender(url, opts); }
      catch (e) { return json({ error: e.message }, 500); }
    }
    return fetchOriginal(entrada, opts);
  };

  // ------------------------------------------------------------------ PIN solo para la clave del banco
  function pedirPin(titulo) {
    return new Promise((ok, mal) => {
      const d = document.createElement("dialog");
      d.className = "pin-dialog";
      d.innerHTML = `<form method="dialog" class="acceso-card" autocomplete="off">
        <h2></h2>
        <label>PIN<input type="password" inputmode="numeric" pattern="[0-9]*" maxlength="8" autocomplete="off" style="font-size:16px"></label>
        <p class="acceso-error" role="alert"></p>
        <div class="dialog-actions"><button type="button" data-no>Cancelar</button><button type="submit">Aceptar</button></div></form>`;
      d.querySelector("h2").textContent = titulo;
      document.body.append(d);
      const inp = d.querySelector("input");
      const cerrar = () => { inp.blur(); d.close(); d.remove(); };
      d.querySelector("[data-no]").onclick = () => { cerrar(); mal(new Error("Actualización cancelada.")); };
      d.addEventListener("cancel", (e) => { e.preventDefault(); cerrar(); mal(new Error("Actualización cancelada.")); });
      d.querySelector("form").onsubmit = (e) => {
        e.preventDefault();
        const pin = inp.value.trim();
        if (!/^\d{4,8}$/.test(pin)) { d.querySelector(".acceso-error").textContent = "El PIN debe tener entre 4 y 8 números."; return; }
        cerrar(); ok(pin);
      };
      d.showModal(); inp.focus();
    });
  }

  // ------------------------------------------------------------------ para el botón "Actualizar ahora" (banco-robot.js)
  window.FlujoPrivado = {
    tieneClaveBanco: () => !!localStorage.getItem(BANCO),
    async guardarClaveBanco(rut, claveBanco) {
      const pin = await pedirPin("PIN para proteger la clave del banco");
      localStorage.setItem(BANCO, await cifrarConPin(JSON.stringify({ rut, clave: claveBanco }), pin));
    },
    borrarClaveBanco: () => localStorage.removeItem(BANCO),
    async claveBanco() {
      const t = await descifrarConPin(localStorage.getItem(BANCO), await pedirPin("Ingresa tu PIN para actualizar el banco"));
      if (!t) throw new Error("PIN incorrecto. Vuelve a apretar “Actualizar ahora”.");
      return JSON.parse(t);
    },
    async leerArchivo(ruta) {
      const r = await gh(`${API}${ruta}?ref=${RAMA}`, { headers: { Accept: "application/vnd.github.raw+json" } });
      if (r.status === 404) return null;
      if (!r.ok) throw new Error(`GitHub ${r.status}`);
      return r.json();
    },
    async crearArchivo(ruta, datos, mensaje) {
      const r = await gh(`${API}${ruta}`, { method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: mensaje, branch: RAMA, content: utf8a64(JSON.stringify(datos)) }) });
      if (!r.ok) throw new Error(`GitHub ${r.status} al enviar`);
    },
    tieneFaceId: () => !!localStorage.getItem(FACE),
    activarFaceId,
    borrarFaceId: () => localStorage.removeItem(FACE),
    async guardarSuscripcion(sub) {
      await cambiar("avisos/suscripciones.json", (lista) => {
        const i = lista.findIndex((x) => x.sub?.endpoint === sub.endpoint);
        const item = { sub, equipo: navigator.userAgent.slice(0, 120), fecha: new Date().toISOString() };
        if (i >= 0) lista[i] = item; else lista.push(item);
      }, "Avisos: teléfono suscrito", []);
    },
    async lanzarRobot(pedido, modo = "boton") {
      const r = await gh(`https://api.github.com/repos/${OWNER}/${REPO}/actions/workflows/banco.yml/dispatches`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ref: RAMA, inputs: { pedido, modo } }) });
      if (r.status === 403 || r.status === 404) throw new Error("La llave de GitHub no tiene permiso para Actions (agrega Actions: Read and write)");
      if (r.status !== 204 && r.status !== 200) throw new Error(`GitHub ${r.status} al iniciar`);
    },
  };

  // ------------------------------------------------------------------ pantalla de acceso y arranque
  const $ = (id) => document.getElementById(id);
  function cargarScript(src, modulo = false) {
    return new Promise((ok, mal) => {
      const s = document.createElement("script");
      if (modulo) s.type = "module";
      s.src = src; s.async = false; s.onload = ok; s.onerror = () => mal(new Error(`No cargó ${src}`));
      document.body.append(s);
    });
  }
  async function arrancar() {
    document.activeElement?.blur();   // cierra el teclado: iOS deja de mantener el zoom
    $("acceso").hidden = true;
    window.scrollTo(0, 0);
    // otras páginas privadas (por ejemplo NA · Peso) usan el mismo acceso y piden aquí sus propios datos
    if (window.ARRANQUE_PRIVADO) return window.ARRANQUE_PRIVADO({ leer, cambiar });
    $("subtitle").textContent = "Cargando datos privados…";
    const matriz = await leer(RUTAS.matriz);
    if (!matriz) throw new Error("Todavía no hay datos en el repositorio privado.");
    window.FLUJO_CAJA_DATA = structuredClone(matriz);   // copia: la app la modifica al sumar el banco
    const v = "?v=20261217-pin4";
    await cargarScript(`./app.js${v}`);
    await cargarScript(`./cloud-sync.js${v}`);
    await cargarScript(`./bank.js${v}`, true);
    $("statusText").textContent = "Datos privados (GitHub)";
    await cargarScript(`./banco-robot.js${v}`, true);
  }
  async function probar(tk) {
    token = tk;
    const r = await gh(`https://api.github.com/repos/${OWNER}/${REPO}`);
    if (!r.ok) { token = null; throw new Error(r.status === 404 || r.status === 401 ? "La llave no sirve o no tiene acceso a flujo-caja-datos" : `GitHub ${r.status}`); }
  }
  function mostrarAcceso(error = "") {
    const hay = !!localStorage.getItem(LLAVE);   // llave antigua cifrada: se pide el PIN una sola vez para migrarla
    $("acceso").hidden = false;
    $("accesoNueva").hidden = hay;
    $("accesoPin").closest("label").hidden = !hay;
    $("accesoPin2Label").hidden = true;
    $("accesoError").textContent = error;
    $("accesoTitulo").textContent = hay ? "Ingresa tu PIN (solo esta vez)" : "Configurar este teléfono";
    $("accesoOlvidar").hidden = !hay;
    localStorage.removeItem(FACE);                        // solo PIN (sin Face ID)
    const face = false;
    $("accesoFaceId").hidden = !face;
    if (face) entrarConFace(true); else $(hay ? "accesoPin" : "accesoLlave").focus();
  }
  async function entrarConFace(automatico = false) {
    $("accesoError").textContent = "";
    $("accesoFaceId").disabled = true;
    try {
      const pin = await pinConFaceId();
      await entrar(pin);
    } catch (e) {
      // si el iPhone no deja abrir Face ID sin tocar, queda el botón. Si falla al tocarlo, se ofrece re-activarlo
      // después de entrar con el PIN (la llave pudo no quedar guardada en el iPhone).
      if (!automatico) {
        try { sessionStorage.setItem("flujoCaja.faceFallo", "1"); } catch {}
        $("accesoError").textContent = "Face ID no funcionó en este teléfono. Entra con el PIN y te ofrezco activarlo de nuevo.";
        $("accesoPin").focus();
      }
    } finally { $("accesoFaceId").disabled = false; }
  }
  async function entrar(pin) {
    const tk = await abrirLlave(pin);
    if (!tk) throw new Error("PIN incorrecto");
    await probar(tk);
    localStorage.setItem(TOKEN, tk);     // desde ahora abre sin PIN
    localStorage.removeItem(LLAVE);
    await arrancar();
  }
  $("accesoForm").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const pin = $("accesoPin").value.trim();
    $("accesoError").textContent = "";
    $("accesoEntrar").disabled = true;
    try {
      if (localStorage.getItem(LLAVE)) {
        if (!/^\d{4,8}$/.test(pin)) throw new Error("El PIN debe tener entre 4 y 8 números.");
        await entrar(pin);
        return;
      } else {
        const tk = $("accesoLlave").value.trim();
        if (!/^github_pat_\w{20,}$/.test(tk)) throw new Error("Pega la llave completa (empieza con github_pat_).");
        await probar(tk);
        localStorage.setItem(TOKEN, tk);
      }
      await arrancar();
    } catch (e) {
      $("accesoError").textContent = e.message;
    } finally { $("accesoEntrar").disabled = false; }
  });
  $("accesoFaceId").addEventListener("click", () => entrarConFace(false));
  $("accesoOlvidar").addEventListener("click", () => {
    if (!confirm("¿Borrar la llave de este teléfono? Tendrás que pegarla de nuevo.")) return;
    localStorage.removeItem(LLAVE); localStorage.removeItem(TOKEN); $("accesoPin").value = ""; mostrarAcceso();
  });
  // Al abrir: si la llave ya está en este teléfono, entra directo (sin PIN).
  (async () => {
    const tk = localStorage.getItem(TOKEN);
    if (!tk) return mostrarAcceso();
    token = tk;
    try { await arrancar(); }
    catch (e) {
      try { await probar(tk); } catch (e2) {
        if (/no sirve/.test(e2.message)) { localStorage.removeItem(TOKEN); return mostrarAcceso("La llave guardada ya no sirve; pega una nueva."); }
      }
      const s = $("subtitle"); if (s) s.textContent = `No se pudieron cargar los datos: ${e.message}. Cierra y vuelve a abrir.`;
    }
  })();
})();
