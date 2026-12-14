"""Banco de Chile Empresas: entrar con BANCO_RUT / BANCO_CLAVE (secretos de GitHub) y bajar los movimientos.

Modo normal: entra, abre "Saldos y movimientos", descarga el Excel (últimos 45 días), lo lee y manda saldo y
movimientos al Flujo de caja (POST a FLUJO_BANCO_URL con FLUJO_WEBHOOK_TOKEN). Nada del banco se escribe en los
registros ni se guarda en GitHub: solo viaja cifrado por HTTPS al Flujo de caja.

Modo exploración (solo si viene BANCO_DEBUG_PUB, al lanzarlo a mano con "depurar"): sigue los pasos de banco/pasos.json y en cada uno guarda una captura,
el texto visible y los botones/enlaces. Todo sale SELLADO con la llave pública BANCO_DEBUG_PUB (solo la
sesión de Claude que la creó la puede abrir): el repositorio es público y nada del banco puede quedar a la vista.
En los registros de GitHub solo se escriben nombres de pasos y si funcionaron, nunca datos del banco.
"""
import base64
import json
import os
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "correo"))
import cripto  # noqa: E402

URL_LOGIN = "https://login.portalempresas.bancochile.cl/bancochile-web/empresa/login/index.html#/login"
UA = ("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) "
      "Chrome/131.0.0.0 Safari/537.36")


def foto(pag, nombre, pasos):
    try:
        controles = pag.evaluate("""() => [...document.querySelectorAll('a,button,input,select,[role=button],[role=menuitem],li[ng-click],span[ng-click]')]
            .filter(x => x.offsetParent).slice(0, 400).map(x => ({t: x.tagName, id: x.id, type: x.type || '',
              txt: (x.innerText || x.value || x.placeholder || x.title || '').trim().replace(/\\s+/g, ' ').slice(0, 80),
              href: (x.href || '').slice(0, 200)}))""")
    except Exception:
        controles = []
    marcos = [f.url[:200] for f in pag.frames]
    try:
        texto = pag.evaluate("() => document.body.innerText")[:20000]
    except Exception:
        texto = ""
    png = pag.screenshot(full_page=True)
    pasos.append({"paso": nombre, "url": pag.url[:300], "marcos": marcos, "texto": texto, "controles": controles,
                  "png": base64.b64encode(png).decode()})
    print(f"Paso '{nombre}': capturado.")


def hacer(pag, accion):
    """Acciones de pasos.json: {"clic": "texto"} · {"clic_css": "selector"} · {"ir": "url"} · {"esperar": seg}."""
    if "esperar" in accion:
        pag.wait_for_timeout(int(accion["esperar"] * 1000))
    elif "ir" in accion:
        pag.goto(accion["ir"], wait_until="domcontentloaded", timeout=60000)
    elif "clic_css" in accion:
        pag.locator(accion["clic_css"]).first.click(timeout=20000)
    elif "clic" in accion:
        pag.get_by_text(accion["clic"], exact=accion.get("exacto", False)).first.click(timeout=20000)
    try:
        pag.wait_for_load_state("networkidle", timeout=15000)   # el portal nunca queda quieto del todo
    except Exception:
        pass


def _num(v):
    if v in (None, ""):
        return 0
    if isinstance(v, (int, float)):
        return int(round(v))
    t = str(v).replace("$", "").replace(".", "").replace(",", ".").strip()
    try:
        return int(round(float(t)))
    except ValueError:
        return 0


def _fecha(v):
    t = str(v).strip()
    if len(t) == 10 and t[2] == "/" and t[5] == "/":
        return f"{t[6:]}-{t[3:5]}-{t[:2]}"
    return None


def leer_cartola(datos):
    """Excel de "Saldos y movimientos" → {saldo_disponible, saldo_contable, movimientos:[...]} (más nuevo primero)."""
    import xlrd
    hoja = xlrd.open_workbook(file_contents=datos).sheet_by_index(0)
    filas = [[hoja.cell_value(r, c) for c in range(hoja.ncols)] for r in range(hoja.nrows)]
    res = {"saldo_disponible": None, "saldo_contable": None, "movimientos": []}
    cab = None
    for i, f in enumerate(filas):
        txt = [str(x).strip() for x in f]
        if "Saldo Disponible" in txt and i + 1 < len(filas):
            res["saldo_disponible"] = _num(filas[i + 1][txt.index("Saldo Disponible")])
            if "Saldo Contable" in txt:
                res["saldo_contable"] = _num(filas[i + 1][txt.index("Saldo Contable")])
        if "Fecha" in txt and any(x.startswith("Cargos") for x in txt):
            cab = {n: txt.index(n) for n in txt if n}
            continue
        if cab is None:
            continue
        fecha = _fecha(f[cab["Fecha"]])
        if not fecha:
            continue
        col = lambda pre: next((j for n, j in cab.items() if n.startswith(pre)), None)   # noqa: E731
        doc = f[col("Nro")] if col("Nro") is not None else ""
        if isinstance(doc, float):
            doc = str(int(doc))
        res["movimientos"].append({
            "fecha": fecha,
            "descripcion": str(f[cab["Descripción"]]).strip(),
            "canal": str(f[col("Canal")]).strip() if col("Canal") is not None else "",
            "documento": str(doc).strip(),
            "cargo": _num(f[col("Cargos")]),
            "abono": _num(f[col("Abonos")]),
            "saldo": _num(f[col("Saldo")]),
        })
    # id estable por movimiento (no cambia entre descargas): el Flujo de caja guarda ahí la variable y el mes asignados
    import hashlib
    vistos = {}
    for m in res["movimientos"]:
        base = "|".join(str(m[k]) for k in ("fecha", "descripcion", "canal", "documento", "cargo", "abono", "saldo"))
        h = hashlib.sha1(base.encode()).hexdigest()[:16]
        vistos[h] = vistos.get(h, 0) + 1
        m["id"] = h if vistos[h] == 1 else f"{h}-{vistos[h]}"
    return res


def _post(url, token, cuerpo):
    import urllib.error
    import urllib.request
    req = urllib.request.Request(url, data=json.dumps(cuerpo).encode(), method="POST", headers={
        "Authorization": "Bearer " + token, "Content-Type": "application/json",
        "User-Agent": "BandejaZoho-vigilante/1.0", "Accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            try:   # una ruta que no existe responde 200 con la página (HTML): eso no es recibido
                return r.status if json.loads(r.read()).get("ok") else 404
            except Exception:
                return 404
    except urllib.error.HTTPError as e:
        return e.code
    except Exception:
        return 0


def entrar(pag, rut, clave):
    pag.goto(URL_LOGIN, wait_until="networkidle", timeout=60000)
    pag.wait_for_timeout(2000)
    pag.locator("#iduserName").click()
    pag.keyboard.type(rut, delay=60)
    pag.locator("#ppriv_emp-login-click-input-password").click()
    pag.keyboard.type(clave, delay=60)
    pag.wait_for_timeout(500)
    pag.locator("#idIngresar").click()
    pag.wait_for_url("**/mibancochile-web/**", timeout=60000)
    pag.wait_for_timeout(8000)


def normal(rut, clave):
    url = os.environ.get("FLUJO_BANCO_URL", "").strip()
    if not url and os.environ.get("FLUJO_WEBHOOK_URL"):
        url = os.environ["FLUJO_WEBHOOK_URL"].strip().rsplit("/api/", 1)[0] + "/api/banco-movimientos"
    token = os.environ.get("FLUJO_WEBHOOK_TOKEN", "").strip()
    if not (url and token):
        sys.exit("Falta FLUJO_WEBHOOK_URL / FLUJO_WEBHOOK_TOKEN.")
    from playwright.sync_api import sync_playwright
    with sync_playwright() as p:
        nav = p.chromium.launch()
        ctx = nav.new_context(user_agent=UA, viewport={"width": 1366, "height": 900}, locale="es-CL",
                              timezone_id="America/Santiago", accept_downloads=True)
        pag = ctx.new_page()
        etapa = "login"
        try:
            entrar(pag, rut, clave)
            etapa = "movimientos"
            hacer(pag, {"clic": "IR A SALDOS Y MOVIMIENTOS"})
            pag.wait_for_timeout(5000)
            etapa = "descarga"
            hacer(pag, {"clic_css": "#descargar-btn"})
            pag.wait_for_timeout(2000)
            with pag.expect_download(timeout=60000) as d:
                pag.get_by_text("Excel", exact=True).first.click(timeout=20000)
            datos = Path(d.value.path()).read_bytes()
        except Exception as e:
            print(f"::error::Banco: falló en '{etapa}' ({type(e).__name__}).")
            datos = None
        finally:
            try:
                pag.get_by_text("Cerrar sesión").first.click(timeout=5000)
            except Exception:
                pass
            nav.close()
    if not datos:
        sys.exit(1)
    try:
        c = leer_cartola(datos)
    except Exception as e:
        sys.exit(f"Banco: no pude leer el Excel ({type(e).__name__}).")
    movs = c["movimientos"]
    if not movs:
        sys.exit("Banco: el Excel no trae movimientos (¿cambió el formato?).")
    cuerpo = {"origen": "Banco de Chile Empresas", "actualizado": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
              "saldo_disponible": c["saldo_disponible"], "saldo_contable": c["saldo_contable"],
              "desde": min(m["fecha"] for m in movs), "hasta": max(m["fecha"] for m in movs),
              "movimientos": movs}
    st = _post(url, token, cuerpo)
    print(f"Banco: {len(movs)} movimientos leídos; Flujo de caja respondió {st}.")
    if st != 200:
        print("::warning::El Flujo de caja todavía no recibe los movimientos (falta el endpoint /api/banco-movimientos).")


def main():
    rut, clave = os.environ.get("BANCO_RUT", "").strip(), os.environ.get("BANCO_CLAVE", "")
    pub = os.environ.get("BANCO_DEBUG_PUB", "").strip()
    if not (rut and clave):
        sys.exit("Faltan los secretos BANCO_RUT / BANCO_CLAVE.")
    if not pub:
        return normal(rut, clave)
    salida = Path(os.environ.get("BANCO_SALIDA", "banco-salida"))
    salida.mkdir(parents=True, exist_ok=True)
    if not (rut and clave):
        sys.exit("Faltan los secretos BANCO_RUT / BANCO_CLAVE.")
    pasos_cfg = json.loads((Path(__file__).parent / "pasos.json").read_text())
    from playwright.sync_api import sync_playwright
    pasos = []
    with sync_playwright() as p:
        nav = p.chromium.launch()
        ctx = nav.new_context(user_agent=UA, viewport={"width": 1366, "height": 900}, locale="es-CL",
                              timezone_id="America/Santiago", accept_downloads=True)
        pag = ctx.new_page()
        descargas = []
        pag.on("download", lambda d: descargas.append(d))
        try:
            entrar(pag, rut, clave)
            print("Login: enviado.")
            foto(pag, "despues-login", pasos)
            for i, a in enumerate(pasos_cfg):
                try:
                    hacer(pag, a)
                    pag.wait_for_timeout(3000)
                    foto(pag, f"{i + 1}-{list(a)[0]}", pasos)
                except Exception as e:
                    print(f"Paso {i + 1}: falló ({type(e).__name__}).")
                    pasos.append({"paso": f"{i + 1}-error", "error": str(e)[:500]})
                    foto(pag, f"{i + 1}-tras-error", pasos)
                    break
            for d in descargas:
                try:
                    pasos.append({"paso": "descarga", "nombre": d.suggested_filename,
                                  "datos": base64.b64encode(Path(d.path()).read_bytes()).decode()})
                    print("Descarga: capturada.")
                except Exception as e:
                    print(f"Descarga: falló ({type(e).__name__}).")
        except Exception as e:
            print(f"Login: falló ({type(e).__name__}).")
            pasos.append({"paso": "error-login", "error": str(e)[:500]})
            try:
                foto(pag, "error-login", pasos)
            except Exception:
                pass
        finally:
            try:   # cerrar sesión si se puede
                pag.get_by_text("Cerrar sesión").first.click(timeout=5000)
            except Exception:
                pass
            nav.close()
    (salida / "sellado.json").write_text(json.dumps(cripto.sellar(pasos, pub)))
    print(f"Listo: {len(pasos)} pasos sellados.")


if __name__ == "__main__":
    main()
