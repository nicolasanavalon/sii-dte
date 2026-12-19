"""Junta el DETALLE de productos de las facturas de compra: busca en el correo (Zoho y Gmail) los XML de DTE que
mandan los proveedores, se queda con los que están en el registro de compras del SII (data/AAAAMM.csv) y guarda
solo en el repositorio PRIVADO flujo-caja-datos el archivo facturas-detalle/detalle.json:
  [{rut, razon, folio, tipo, fecha, neto, items:[{nombre, codigo, cantidad, unidad, precio, monto, descuento}]}]
En los registros (públicos) solo se imprimen cantidades.

Uso: DESDE=2026-08-01 python correo/facturas_xml.py
"""
import base64
import csv
import email
import glob
import json
import os
import re
import sys
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from pathlib import Path

AQUI = Path(__file__).resolve().parent
sys.path.insert(0, str(AQUI))
import sync  # noqa: E402
import zoho  # noqa: E402

DESDE = os.environ.get("DESDE", "2026-08-01")
DESDE_MS = int(datetime.fromisoformat(DESDE).replace(tzinfo=timezone.utc).timestamp() * 1000)
TOKEN = os.environ.get("FLUJO_DATOS_TOKEN", "")
DESTINO = "https://api.github.com/repos/nicolasanavalon/flujo-caja-datos/contents/facturas-detalle/detalle.json"


def registro():
    """{(rut sin puntos, folio, tipo)} de las compras registradas en el SII."""
    reg = {}
    for f in glob.glob(str(AQUI.parent / "data" / "2*.csv")):
        with open(f, encoding="utf-8", errors="replace") as fh:
            for r in csv.DictReader(fh, delimiter=";"):
                rut = (r.get("RUT Proveedor") or "").replace(".", "").upper().strip()
                folio = re.sub(r"\D", "", r.get("Folio") or "")
                if rut and folio:
                    reg[(rut, folio)] = r.get("Tipo Doc", "")
    return reg


def _sin_ns(raiz):
    for el in raiz.iter():
        if isinstance(el.tag, str) and "}" in el.tag:
            el.tag = el.tag.split("}", 1)[1]
    return raiz


def _t(el, ruta):
    x = el.find(ruta)
    return (x.text or "").strip() if x is not None and x.text else ""


def _n(txt):
    try:
        return float(txt)
    except (TypeError, ValueError):
        return None


def leer_dte(datos):
    """Lista de documentos dentro de un XML (DTE suelto o EnvioDTE)."""
    if b"<DTE" not in datos and b":DTE" not in datos:
        return []
    try:
        raiz = _sin_ns(ET.fromstring(datos))
    except ET.ParseError:
        return []
    docs = []
    for doc in raiz.iter("Documento"):
        enc = doc.find("Encabezado")
        if enc is None:
            continue
        items = []
        for d in doc.findall("Detalle"):
            cod = ""
            for c in d.findall("CdgItem"):
                cod = cod or _t(c, "VlrCodigo")
            items.append({"nombre": _t(d, "NmbItem"), "descripcion": _t(d, "DscItem")[:200], "codigo": cod,
                          "cantidad": _n(_t(d, "QtyItem")), "unidad": _t(d, "UnmdItem"),
                          "precio": _n(_t(d, "PrcItem")), "descuento": _n(_t(d, "DescuentoMonto")),
                          "monto": _n(_t(d, "MontoItem"))})
        docs.append({"rut": _t(enc, "Emisor/RUTEmisor").replace(".", "").upper(),
                     "razon": _t(enc, "Emisor/RznSoc"), "folio": _t(enc, "IdDoc/Folio"),
                     "tipo": _t(enc, "IdDoc/TipoDTE"), "fecha": _t(enc, "IdDoc/FchEmis"),
                     "neto": _n(_t(enc, "Totales/MntNeto")), "items": items})
    return docs


def zoho_xml():
    n_corr = 0
    for _nombre, cid, sec, rt in sync.conexiones(os.environ.get("CORREO_CLAVE", "")):
        z = zoho.Zoho(cid, sec, rt)
        for acc, _c, _p in z.cuentas():
            for car in z.carpetas(acc):
                nombre = (car.get("folderName") or "").lower()
                if any(x in nombre for x in ("sent", "enviad", "draft", "borrador", "trash", "papelera", "spam")):
                    continue
                start = 1
                while True:
                    try:
                        pag = z.listar(acc, car["folderId"], start=start, limit=200)
                    except zoho.ZohoError:
                        break
                    viejo = False
                    for m in pag:
                        if int(m.get("receivedTime") or 0) < DESDE_MS:
                            viejo = True
                            continue
                        if str(m.get("hasAttachment")) in ("0", "False", "false", "None"):
                            continue
                        try:
                            adj = z.adjuntos(acc, car["folderId"], m["messageId"])
                        except zoho.ZohoError:
                            continue
                        for a in adj:
                            if a.get("attachmentName", "").lower().endswith(".xml"):
                                n_corr += 1
                                try:
                                    yield z.descargar_adjunto(acc, car["folderId"], m["messageId"], a["attachmentId"])
                                except zoho.ZohoError:
                                    pass
                    if viejo or len(pag) < 200:
                        break
                    start += 200
    print("Zoho: adjuntos XML revisados:", n_corr)


def gmail_xml():
    correo, clave = os.environ.get("GMAIL_CORREO", ""), os.environ.get("GMAIL_CLAVE", "")
    if not correo or not clave:
        return
    import gmail
    g = gmail.Gmail(correo, clave)
    c = g.conexion()
    c.select(f'"{g.carpeta_todos()}"', readonly=True)
    desde = DESDE.replace("-", "/")
    _typ, datos = c.uid("search", None, "X-GM-RAW", f'"filename:xml after:{desde}"')
    uids = (datos[0] or b"").split()
    print("Gmail: correos con XML:", len(uids))
    for uid in uids:
        _typ, partes = c.uid("fetch", uid, "(RFC822)")
        msg = email.message_from_bytes(partes[0][1])
        for p in msg.walk():
            nom = gmail._dec(p.get_filename() or "")
            if nom.lower().endswith(".xml"):
                yield p.get_payload(decode=True) or b""


def _gh(metodo, cuerpo=None):
    req = urllib.request.Request(DESTINO, method=metodo, data=json.dumps(cuerpo).encode() if cuerpo else None, headers={
        "Authorization": "Bearer " + TOKEN, "Accept": "application/vnd.github+json",
        "Content-Type": "application/json", "User-Agent": "flujo"})
    with urllib.request.urlopen(req, timeout=90) as r:
        return json.load(r)


if __name__ == "__main__":
    if not TOKEN:
        sys.exit("Falta FLUJO_DATOS_TOKEN.")
    reg = registro()
    previo, sha = {}, None
    try:
        actual = _gh("GET")
        sha = actual["sha"]
        for d in json.loads(base64.b64decode(actual["content"])):
            previo[(d["rut"], d["folio"], d["tipo"])] = d
    except urllib.error.HTTPError:
        pass
    antes, fuera = len(previo), 0

    def fuentes():
        yield from zoho_xml()
        try:
            yield from gmail_xml()
        except Exception as e:  # Gmail es opcional
            print("Gmail: no se pudo buscar:", type(e).__name__)

    for datos in fuentes():
        for d in leer_dte(datos):
            if (d["rut"], d["folio"]) in reg:
                previo[(d["rut"], d["folio"], d["tipo"])] = d
            else:
                fuera += 1
    lista = sorted(previo.values(), key=lambda d: (d["fecha"], d["rut"], d["folio"]))
    cuerpo = {"message": "Detalle de facturas desde el correo", "branch": "main",
              "content": base64.b64encode(json.dumps(lista, ensure_ascii=False).encode()).decode()}
    if sha:
        cuerpo["sha"] = sha
    _gh("PUT", cuerpo)
    print(f"Facturas con detalle: {len(lista)} (antes {antes}); registradas en el SII: {len(reg)}; "
          f"XML que no son del registro: {fuera}.")
