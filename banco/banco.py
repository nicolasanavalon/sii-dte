"""Banco de Chile Empresas: entrar con BANCO_RUT / BANCO_CLAVE (secretos de GitHub) y bajar los movimientos.

Modo exploración (mientras se arma): sigue los pasos de banco/pasos.json y en cada uno guarda una captura,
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


def main():
    rut, clave = os.environ.get("BANCO_RUT", "").strip(), os.environ.get("BANCO_CLAVE", "")
    pub = os.environ.get("BANCO_DEBUG_PUB", "").strip()
    salida = Path(os.environ.get("BANCO_SALIDA", "banco-salida"))
    salida.mkdir(parents=True, exist_ok=True)
    if not (rut and clave):
        sys.exit("Faltan los secretos BANCO_RUT / BANCO_CLAVE.")
    if not pub:
        sys.exit("Falta BANCO_DEBUG_PUB: sin llave para sellar, no se guarda nada del banco.")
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
