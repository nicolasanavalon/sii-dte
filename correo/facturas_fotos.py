"""Lee con Gemini las FOTOS de las facturas de compra (las copias livianas que ya usa la página de Facturas) y
saca el detalle de productos. Guarda solo en el repositorio PRIVADO flujo-caja-datos el archivo
facturas-detalle/fotos.json (mismo formato que detalle.json, con "fuente": "foto"). Es incremental: no vuelve a
leer las facturas que ya están. En los registros (públicos) solo se imprimen cantidades.

Uso: MESES=202610,202611,202612 MINUTOS=50 python correo/facturas_fotos.py
"""
import base64
import csv
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

AQUI = Path(__file__).resolve().parent
sys.path.insert(0, str(AQUI))
import ia  # noqa: E402

MESES = [m.strip() for m in os.environ.get("MESES", "202611,202612").split(",") if m.strip()]
MINUTOS = float(os.environ.get("MINUTOS", "50"))
TOKEN = os.environ.get("FLUJO_DATOS_TOKEN", "")
DESTINO = "https://api.github.com/repos/nicolasanavalon/flujo-caja-datos/contents/facturas-detalle/fotos.json"
PROMPT = """Esta es la foto de una factura (o guía) de compra de un restaurante en Chile. Extrae el detalle de productos.
Responde SOLO un JSON: {"rut_emisor": "", "folio": "", "fecha": "AAAA-MM-DD", "items": [
 {"nombre": "descripción tal cual aparece", "codigo": "", "cantidad": 0, "unidad": "KG/UN/CJ/LT...",
  "precio": 0, "descuento": 0, "monto": 0}]}
precio = precio unitario NETO (sin IVA) tal como aparece; monto = total neto de la línea. Números sin puntos de miles,
con punto decimal. Si un dato no se lee, déjalo vacío o 0. No inventes productos."""


def registro():
    filas = []
    for mes in MESES:
        f = AQUI.parent / "data" / f"{mes}.csv"
        if not f.exists():
            continue
        with open(f, encoding="utf-8", errors="replace") as fh:
            for r in csv.DictReader(fh, delimiter=";"):
                folio = re.sub(r"\D", "", r.get("Folio") or "")
                if folio:
                    filas.append({"rut": (r.get("RUT Proveedor") or "").replace(".", "").upper().strip(),
                                  "razon": r.get("Razon Social", ""), "folio": folio, "tipo": r.get("Tipo Doc", ""),
                                  "fecha": r.get("Fecha Docto", ""), "neto": r.get("Monto Neto", "")})
    return filas


def fotos():
    html = (AQUI.parent / "index.html").read_text(encoding="utf-8")
    m = re.search(r"const IMGV = (\{.*?\});", html, re.S)
    return json.loads(m.group(1)) if m else {}


def _gh(metodo, cuerpo=None):
    req = urllib.request.Request(DESTINO, method=metodo, data=json.dumps(cuerpo).encode() if cuerpo else None, headers={
        "Authorization": "Bearer " + TOKEN, "Accept": "application/vnd.github+json",
        "Content-Type": "application/json", "User-Agent": "flujo"})
    with urllib.request.urlopen(req, timeout=90) as r:
        return json.load(r)


SIN_PENSAR = set()
NO_COMPRAS = re.compile(r"MERCADOLIBRE|DELIVERY HERO|UBER|MALL|BOXHOSTING|WORLDQUERY|MULTICAJA|VESPUCI|AUTOPISTA|ENTEL|"
                        r"MOVISTAR|CLARO|ENEL|AGUAS|METROGAS|TRANSBANK|GETNET|BANCO|SEGUROS|INMOBILIARIA", re.I)


def leer_foto(modelo, imagenes):
    partes = [{"text": PROMPT}] + [{"inline_data": {"mime_type": "image/jpeg", "data": base64.b64encode(b).decode()}}
                                   for b in imagenes]
    gen = {"temperature": 0, "responseMimeType": "application/json"}
    if modelo not in SIN_PENSAR:
        gen["thinkingConfig"] = {"thinkingBudget": 0} if "2.5" in modelo else {"thinkingLevel": "minimal"}
    cuerpo = {"contents": [{"role": "user", "parts": partes}], "generationConfig": gen}
    req = urllib.request.Request(f"{ia.GEMINI_API}/models/{modelo}:generateContent", data=json.dumps(cuerpo).encode(),
                                 headers={"x-goog-api-key": ia._clave_gemini(), "Content-Type": "application/json"},
                                 method="POST")
    try:
        with urllib.request.urlopen(req, timeout=120) as r:
            d = json.load(r)
    except urllib.error.HTTPError as e:
        if e.code == 400 and modelo not in SIN_PENSAR:
            SIN_PENSAR.add(modelo)
            return leer_foto(modelo, imagenes)
        raise
    txt = "".join(p.get("text", "") for p in ((d.get("candidates") or [{}])[0].get("content") or {}).get("parts", [])
                  if not p.get("thought"))
    return json.loads(txt)


def guardar(lista, sha):
    cuerpo = {"message": "Detalle de facturas desde las fotos", "branch": "main",
              "content": base64.b64encode(json.dumps(lista, ensure_ascii=False).encode()).decode()}
    if sha:
        cuerpo["sha"] = sha
    return _gh("PUT", cuerpo)["content"]["sha"]


if __name__ == "__main__":
    if not TOKEN or not ia._clave_gemini():
        sys.exit("Falta FLUJO_DATOS_TOKEN o GEMINI_API_KEY.")
    inicio = time.time()
    lista, sha = [], None
    try:
        a = _gh("GET")
        sha, lista = a["sha"], json.loads(base64.b64decode(a["content"]))
    except urllib.error.HTTPError:
        pass
    hechos = {(d["rut"], d["folio"]) for d in lista}
    mapa = fotos()
    pend = [r for r in registro() if (r["rut"], r["folio"]) not in hechos and mapa.get(r["folio"])
            and not NO_COMPRAS.search(r["razon"])]
    pend.sort(key=lambda r: "/".join(reversed(r["fecha"].split("/"))), reverse=True)   # lo más reciente primero
    todos = ia._modelos_gemini()
    modelos = [m for m in todos if "lite" in m] + [m for m in todos if "flash" in m and "lite" not in m]
    print(f"Facturas con foto por leer: {len(pend)}; ya leídas: {len(lista)}; modelos: {modelos}", flush=True)
    nuevas = errores = 0
    for r in pend:
        if time.time() - inicio > MINUTOS * 60:
            break
        try:
            imgs = []
            for grupo in mapa[r["folio"]][:1]:
                for u in grupo[:3]:
                    with urllib.request.urlopen(urllib.request.Request(u, headers={"User-Agent": "flujo"}), timeout=60) as f:
                        imgs.append(f.read())
            res = None
            for m in modelos:
                try:
                    res = leer_foto(m, imgs)
                    break
                except urllib.error.HTTPError as e:
                    print("Gemini", m, "HTTP", e.code, flush=True)
                    if e.code == 429:
                        time.sleep(20)
                    continue
                except Exception as e:
                    print("Gemini", m, type(e).__name__, flush=True)
                    continue
            if not isinstance(res, dict):
                errores += 1
                continue
            lista.append({**r, "fuente": "foto", "foto": mapa[r["folio"]][0][0],
                          "leido": {"rut": res.get("rut_emisor", ""), "folio": str(res.get("folio", ""))},
                          "items": [i for i in res.get("items", []) if isinstance(i, dict)]})
            nuevas += 1
            print("ok", nuevas, round(time.time() - inicio), "s", flush=True)
            if nuevas % 20 == 0:
                sha = guardar(lista, sha)
            time.sleep(3)
        except Exception as e:
            errores += 1
            print("Error en una factura:", type(e).__name__)
    if nuevas:
        guardar(lista, sha)
    print(f"Leídas ahora: {nuevas}; errores: {errores}; total guardadas: {len(lista)}")
