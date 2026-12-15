// Botón "Actualizar ahora" del Banco: entra al Banco de Chile solo cuando tú lo pides.
// La clave del banco vive solo en este teléfono (cifrada con el PIN). Al apretar el botón:
//   1) se lanza el robot en el repositorio privado, que crea una llave de UN SOLO USO y publica su parte pública;
//   2) aquí se cifra RUT y clave con esa llave (ECDH P-256 + HKDF + AES-GCM) y se le pasa el sobre;
//   3) el robot entra, baja los movimientos, cierra sesión y se destruye (con su llave).
const F = window.FlujoPrivado;
const $ = (id) => document.getElementById(id);
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const deb64 = (t) => Uint8Array.from(atob(t), (c) => c.charCodeAt(0));
const espera = (ms) => new Promise((ok) => setTimeout(ok, ms));

const comandos = document.querySelector(".bank-commands");
comandos.insertAdjacentHTML("afterbegin", `<button id="bancoActualizar" type="button">Actualizar ahora</button><button id="bancoClave" type="button">Clave banco</button><button id="bancoAvisos" type="button">Face ID y aviso 7:00</button>`);
document.body.insertAdjacentHTML("beforeend", `
<dialog id="bancoClaveDialog" aria-labelledby="bancoClaveTitulo"><form id="bancoClaveForm" method="dialog">
  <h3 id="bancoClaveTitulo">Clave del Banco de Chile Empresas</h3>
  <p class="acceso-nota">Queda guardada solo en este teléfono, cifrada con tu PIN. No se guarda en GitHub ni en ninguna otra parte.</p>
  <label>RUT de usuario<input id="bancoRut" autocomplete="off" inputmode="text" spellcheck="false" placeholder="12.345.678-9"></label>
  <label>Clave<input id="bancoPass" type="password" autocomplete="off"></label>
  <p id="bancoClaveError" class="acceso-error" role="alert"></p>
  <div class="dialog-actions"><button id="bancoClaveBorrar" type="button">Borrar clave guardada</button><button id="bancoClaveCancelar" type="button">Cancelar</button><button type="submit">Guardar</button></div>
</form></dialog>
<dialog id="bancoAvisosDialog" aria-labelledby="bancoAvisosTitulo"><form method="dialog">
  <h3 id="bancoAvisosTitulo">Face ID y aviso de las 7:00</h3>
  <div class="fila"><div><strong>Face ID</strong><small id="bancoFaceEstado"></small></div><button id="bancoFaceBoton" type="button"></button></div>
  <div class="fila"><div><strong>Aviso diario</strong><small id="bancoAvisoEstado">Cada mañana te llega una notificación; la tocas, confirmas con Face ID y puedes cerrar.</small></div><button id="bancoAvisoBoton" type="button">Activar</button></div>
  <p id="bancoAvisosError" class="acceso-error" role="alert"></p>
  <div class="dialog-actions"><button type="submit">Cerrar</button></div>
</form></dialog>
<div id="avisoBanco" class="aviso-banco" role="status" hidden></div>`);

const estado = (texto, error = false) => { const e = $("bankPhotoStatus"); e.textContent = texto; e.dataset.error = String(error); };
function abrirClave() {
  $("bancoRut").value = ""; $("bancoPass").value = ""; $("bancoClaveError").textContent = "";
  $("bancoClaveBorrar").hidden = !F.tieneClaveBanco();
  $("bancoClaveDialog").showModal();
}
$("bancoClave").addEventListener("click", abrirClave);
$("bancoClaveCancelar").addEventListener("click", () => $("bancoClaveDialog").close());
$("bancoClaveBorrar").addEventListener("click", () => {
  if (!confirm("¿Borrar la clave del banco de este teléfono?")) return;
  F.borrarClaveBanco(); $("bancoClaveDialog").close(); estado("Clave del banco borrada de este teléfono.");
});
$("bancoClaveForm").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const rut = $("bancoRut").value.trim(), pass = $("bancoPass").value;
  if (!/^[0-9.]{6,12}-?[0-9kK]$/.test(rut) || !pass) { $("bancoClaveError").textContent = "Completa el RUT (con dígito verificador) y la clave."; return; }
  try { await F.guardarClaveBanco(rut, pass); $("bancoClaveDialog").close(); estado("Clave guardada en este teléfono. Ya puedes apretar “Actualizar ahora”."); }
  catch (e) { $("bancoClaveError").textContent = e.message; }
});

async function cifrar(pubB64, pedido, credenciales) {
  const suya = await crypto.subtle.importKey("raw", deb64(pubB64), { name: "ECDH", namedCurve: "P-256" }, false, []);
  const mia = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const compartido = await crypto.subtle.deriveBits({ name: "ECDH", public: suya }, mia.privateKey, 256);
  const hkdf = await crypto.subtle.importKey("raw", compartido, "HKDF", false, ["deriveKey"]);
  const llave = await crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: new TextEncoder().encode(pedido), info: new TextEncoder().encode("flujo-banco") },
    hkdf, { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, llave, new TextEncoder().encode(JSON.stringify(credenciales)));
  return { epk: b64(await crypto.subtle.exportKey("raw", mia.publicKey)), iv: b64(iv), ct: b64(ct) };
}

// Al abrir la pestaña Banco se deja el robot preparado (sin entrar a nada): así "Actualizar ahora" responde al
// instante, igual que el aviso de las 7:00. Si no aprietas el botón, se apaga solo en 5 minutos.
let ocupado = false;
let preparado = (() => { try { return JSON.parse(sessionStorage.getItem("flujoCaja.preparado") || "null"); } catch { return null; } })();
const guardarPreparado = (v) => { preparado = v; try { v ? sessionStorage.setItem("flujoCaja.preparado", JSON.stringify(v)) : sessionStorage.removeItem("flujoCaja.preparado"); } catch {} };
const nuevoPedido = () => crypto.randomUUID().replace(/-/g, "").slice(0, 24);
async function preparar() {
  if (ocupado || !F.tieneClaveBanco() || (preparado && preparado.hasta > Date.now())) return;
  try {
    const a = await F.leerArchivo("pedidos/actual.json");
    if (a?.vence && Date.parse(a.vence) > Date.now() + 60000) {
      if (a.modo === "preparado") guardarPreparado({ pedido: a.pedido, hasta: Date.parse(a.vence) - 60000 });
      return;
    }
    const pedido = nuevoPedido();
    guardarPreparado({ pedido, hasta: Date.now() + 4 * 60000 });   // antes de lanzar: el botón ya lo puede usar
    try { await F.lanzarRobot(pedido, "preparado"); } catch (e) { guardarPreparado(null); throw e; }
  } catch { /* si falla, el botón lanza uno nuevo */ }
}
$("bankViewButton").addEventListener("click", (ev) => { if (ev.isTrusted) preparar(); });
$("bancoActualizar").addEventListener("click", async () => {
  if (ocupado) return;
  if (!F.tieneClaveBanco()) { abrirClave(); return; }
  ocupado = true; $("bancoActualizar").disabled = true;
  let pedido, listoYa = false;
  if (preparado && preparado.hasta > Date.now()) { pedido = preparado.pedido; guardarPreparado(null); listoYa = true; }
  else pedido = nuevoPedido();
  try {
    const cred = await F.claveBanco();   // se abre con el PIN solo en este momento
    try { localStorage.setItem("flujoCaja.ultimoPedido", pedido); } catch {}
    if (listoYa) estado("Enviando tu clave cifrada… no cierres hasta ver “Listo ✓” (unos segundos)");
    else {
      await F.lanzarRobot(pedido);
      estado("Actualización iniciada. Puedes cerrar la app: si la cierras, te llega un aviso para confirmar con Face ID.");
    }
    let p = null, sobreEnviado = false, etapaVista = "";
    const fin = Date.now() + 6 * 60000;
    let primera = true;
    while (Date.now() < fin) {
      await espera(primera ? 0 : sobreEnviado ? 4000 : 1500); primera = false;
      try { p = await F.leerArchivo(`pedidos/${pedido}.json`); } catch { continue; }
      if (!p) continue;
      if (p.etapa === "esperando-sobre" && p.pub && !sobreEnviado && !(await F.leerArchivo(`pedidos/${pedido}-sobre.json`))) {
        estado("Enviando tu clave cifrada (solo sirve para esta entrada)…");
        await F.crearArchivo(`pedidos/${pedido}-sobre.json`, await cifrar(p.pub, pedido, cred), "Pedido banco: sobre cifrado");
        sobreEnviado = true;
        estado("Clave enviada. Ya puedes cerrar la app: la actualización sigue sola.");
        avisoArriba("Listo ✓ El banco se está actualizando solo. Ya puedes cerrar la app.", false, 10000);
      }
      if (p.etapa !== etapaVista) {
        etapaVista = p.etapa;
        if (p.etapa === "entrando") estado("Entrando al banco… (ya puedes cerrar la app)");
        if (p.etapa === "descargando") estado("Descargando movimientos…");
      }
      if (p.etapa === "entrando" || p.etapa === "descargando") sobreEnviado = true;
      if (p.etapa === "listo") {
        estado(`Listo: ${p.nuevos} movimientos nuevos (${p.total} revisados).`);
        $("bankViewButton").click();
        return;
      }
      if (p.etapa === "error") { estado(p.mensaje || "No se pudo actualizar.", true); return; }
    }
    await mostrarUltimo();
  } catch (e) {
    estado(e.message, true);
  } finally {
    ocupado = false; $("bancoActualizar").disabled = false;
  }
});

// ------------------------------------------------------------------ Face ID y aviso diario
const avisoArriba = (texto, error = false, ms = 0) => {
  const a = $("avisoBanco"); a.textContent = texto; a.dataset.error = String(error); a.hidden = false;
  if (ms) setTimeout(() => { a.hidden = true; }, ms);
};
function pintarAvisos() {
  const hay = F.tieneFaceId();
  $("bancoFaceEstado").textContent = hay ? "Activado: entras al Flujo y confirmas el banco sin escribir el PIN." : "Entra al Flujo y confirma el banco mirando el teléfono.";
  $("bancoFaceBoton").textContent = hay ? "Desactivar" : "Activar";
  const permiso = window.Notification?.permission;
  $("bancoAvisoBoton").textContent = permiso === "granted" ? "Volver a activar" : "Activar";
}
$("bancoAvisos").addEventListener("click", () => { $("bancoAvisosError").textContent = ""; pintarAvisos(); $("bancoAvisosDialog").showModal(); });
$("bancoFaceBoton").addEventListener("click", async () => {
  $("bancoAvisosError").textContent = "";
  try {
    if (F.tieneFaceId()) { F.borrarFaceId(); }
    else { await F.activarFaceId(); }
  } catch (e) { $("bancoAvisosError").textContent = e.name === "NotAllowedError" ? "Se canceló Face ID." : e.message; }
  pintarAvisos();
});
const deb64url = (t) => deb64(t.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((t.length + 3) % 4));
$("bancoAvisoBoton").addEventListener("click", async () => {
  $("bancoAvisosError").textContent = "";
  try {
    if (!("serviceWorker" in navigator) || !("PushManager" in window) || !window.Notification)
      throw new Error("Para recibir avisos, abre Platón desde su ícono en la pantalla de inicio (no desde Safari).");
    const permiso = await Notification.requestPermission();
    if (permiso !== "granted") throw new Error("No se dio permiso para notificaciones. Actívalo en Ajustes → Notificaciones → Platón.");
    const vapid = await F.leerArchivo("avisos/vapid.json");
    if (!vapid?.publica) throw new Error("Falta la llave de avisos en el repositorio privado.");
    const reg = await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: deb64url(vapid.publica) });
    await F.guardarSuscripcion(sub.toJSON());
    $("bancoAvisoEstado").textContent = "Activado en este teléfono. Mañana a las 7:00 te llega el primer aviso.";
  } catch (e) { $("bancoAvisosError").textContent = e.message; }
  pintarAvisos();
});

// Al abrir el Flujo: si hay un aviso de la mañana esperando, se manda la clave cifrada al tiro y se puede cerrar.
async function seguir(pedido) {
  const fin = Date.now() + 6 * 60000;
  while (Date.now() < fin) {
    await espera(5000);
    let p = null; try { p = await F.leerArchivo(`pedidos/${pedido}.json`); } catch { continue; }
    if (p?.etapa === "listo") { avisoArriba(`Banco actualizado: ${p.nuevos} movimientos nuevos.`, false, 8000); $("bankViewButton").click(); return; }
    if (p?.etapa === "error") { avisoArriba(p.mensaje || "No se pudo actualizar el banco.", true, 10000); return; }
  }
}
async function revisarAviso() {
  let a = null;
  try { a = await F.leerArchivo("pedidos/actual.json"); } catch { return; }
  if (!a?.pedido || !a.vence || Date.parse(a.vence) < Date.now()) return;
  if (a.modo === "preparado") return;   // preparado al abrir Banco: solo se usa si aprietas el botón
  const p = await F.leerArchivo(`pedidos/${a.pedido}.json`);
  if (p?.etapa !== "esperando-sobre" || !p.pub) return;
  if (await F.leerArchivo(`pedidos/${a.pedido}-sobre.json`)) return;
  if (!F.tieneClaveBanco()) { avisoArriba("Llegó el aviso del banco, pero falta guardar la clave del banco en este teléfono (botón “Clave banco”).", true); return; }
  try {
    const cred = await F.claveBanco();
    await F.crearArchivo(`pedidos/${a.pedido}-sobre.json`, await cifrar(p.pub, a.pedido, cred), "Pedido banco: sobre cifrado (aviso)");
    avisoArriba("Listo ✓ El banco se está actualizando solo. Ya puedes cerrar la app.", false, 12000);
    try { localStorage.setItem("flujoCaja.ultimoPedido", a.pedido); } catch {}
    seguir(a.pedido);
  } catch (e) { if (!/422|409/.test(e.message)) avisoArriba(e.message, true, 10000); }
}
revisarAviso();

// Después de entrar con el PIN: ofrecer Face ID (un toque; el iPhone exige que se active desde un botón).
const faceFallo = sessionStorage.getItem("flujoCaja.faceFallo") === "1";
if ((!F.tieneFaceId() || faceFallo) && window.PublicKeyCredential && sessionStorage.getItem("flujoCaja.faceNo") !== "1") {
  document.body.insertAdjacentHTML("beforeend", `<div id="faceInvita" class="aviso-banco face-invita" role="dialog">
    <span>${faceFallo ? "Face ID no quedó bien guardado. Revisa que en Ajustes → General → Autorrelleno y contraseñas esté encendido “Contraseñas” y vuelve a activarlo." : "¿Entrar con Face ID desde ahora? Así no escribes el PIN."}</span>
    <div><button id="faceInvitaNo" type="button">Ahora no</button><button id="faceInvitaSi" type="button">Activar Face ID</button></div></div>`);
  $("faceInvitaNo").addEventListener("click", () => { sessionStorage.setItem("flujoCaja.faceNo", "1"); $("faceInvita").remove(); });
  $("faceInvitaSi").addEventListener("click", async () => {
    try { await F.activarFaceId(); sessionStorage.removeItem("flujoCaja.faceFallo"); $("faceInvita").remove(); avisoArriba("Face ID activado ✓ La próxima vez entras mirando el teléfono.", false, 6000); }
    catch (e) { $("faceInvita").querySelector("span").textContent = e.name === "NotAllowedError" ? "Se canceló Face ID. Puedes intentarlo de nuevo." : e.message; }
  });
}

// Estado real de la última actualización (al volver a la app el mensaje no queda pegado)
async function mostrarUltimo() {
  let id = null; try { id = localStorage.getItem("flujoCaja.ultimoPedido"); } catch {}
  if (!id || ocupado) return;
  let p = null; try { p = await F.leerArchivo(`pedidos/${id}.json`); } catch { return; }
  if (!p) return;
  const hora = p.ts ? new Date(p.ts).toLocaleTimeString("es-CL", { hour: "2-digit", minute: "2-digit" }) : "";
  if (p.etapa === "listo") estado(`Última actualización ${hora}: ${p.nuevos} movimientos nuevos.`);
  else if (p.etapa === "error") estado(`Última actualización ${hora}: ${p.mensaje || "no se pudo"}`, true);
  else if (p.etapa === "vencido") estado("La última actualización no se confirmó a tiempo. Aprieta “Actualizar ahora”.");
  else if (p.etapa === "entrando" || p.etapa === "descargando") estado("Actualizando el banco… (te llega un aviso al terminar)");
  else if (p.etapa === "esperando-sobre") estado("Esperando tu confirmación…");
}
document.addEventListener("visibilitychange", () => { if (!document.hidden) { mostrarUltimo(); revisarAviso(); } });
mostrarUltimo();
