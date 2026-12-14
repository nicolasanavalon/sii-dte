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
comandos.insertAdjacentHTML("afterbegin", `<button id="bancoActualizar" type="button">Actualizar ahora</button><button id="bancoClave" type="button">Clave banco</button>`);
document.body.insertAdjacentHTML("beforeend", `
<dialog id="bancoClaveDialog" aria-labelledby="bancoClaveTitulo"><form id="bancoClaveForm" method="dialog">
  <h3 id="bancoClaveTitulo">Clave del Banco de Chile Empresas</h3>
  <p class="acceso-nota">Queda guardada solo en este teléfono, cifrada con tu PIN. No se guarda en GitHub ni en ninguna otra parte.</p>
  <label>RUT de usuario<input id="bancoRut" autocomplete="off" inputmode="text" spellcheck="false" placeholder="12.345.678-9"></label>
  <label>Clave<input id="bancoPass" type="password" autocomplete="off"></label>
  <p id="bancoClaveError" class="acceso-error" role="alert"></p>
  <div class="dialog-actions"><button id="bancoClaveBorrar" type="button">Borrar clave guardada</button><button id="bancoClaveCancelar" type="button">Cancelar</button><button type="submit">Guardar</button></div>
</form></dialog>`);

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

let ocupado = false;
$("bancoActualizar").addEventListener("click", async () => {
  if (ocupado) return;
  if (!F.tieneClaveBanco()) { abrirClave(); return; }
  ocupado = true; $("bancoActualizar").disabled = true;
  const pedido = crypto.randomUUID().replace(/-/g, "").slice(0, 24);
  try {
    const cred = await F.claveBanco();   // se abre con el PIN solo en este momento
    estado("Iniciando conexión segura… (no cierres esta pantalla, tarda 1 a 3 minutos)");
    await F.lanzarRobot(pedido);
    let p = null, sobreEnviado = false, etapaVista = "";
    const fin = Date.now() + 6 * 60000;
    while (Date.now() < fin) {
      await espera(4000);
      try { p = await F.leerArchivo(`pedidos/${pedido}.json`); } catch { continue; }
      if (!p) { estado("Preparando el robot del banco… (no cierres esta pantalla)"); continue; }
      if (p.etapa === "esperando-sobre" && p.pub && !sobreEnviado) {
        estado("Enviando tu clave cifrada (solo sirve para esta entrada)…");
        await F.crearArchivo(`pedidos/${pedido}-sobre.json`, await cifrar(p.pub, pedido, cred), "Pedido banco: sobre cifrado");
        sobreEnviado = true;
        estado("Entrando al banco…");
      }
      if (p.etapa !== etapaVista) {
        etapaVista = p.etapa;
        if (p.etapa === "entrando") estado("Entrando al banco…");
        if (p.etapa === "descargando") estado("Descargando movimientos…");
      }
      if (p.etapa === "listo") {
        estado(`Listo: ${p.nuevos} movimientos nuevos (${p.total} revisados).`);
        $("bankViewButton").click();
        return;
      }
      if (p.etapa === "error") { estado(p.mensaje || "No se pudo actualizar.", true); return; }
    }
    estado("Se demoró demasiado. Revisa en un rato o vuelve a intentar.", true);
  } catch (e) {
    estado(e.message, true);
  } finally {
    ocupado = false; $("bancoActualizar").disabled = false;
  }
});
