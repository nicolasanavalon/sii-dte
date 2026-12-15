"""Busca en el correo (Zoho y Gmail) el PDF de una factura por su folio y lo deja en el repositorio PRIVADO
flujo-caja-datos (carpeta facturas/<folio>/). Nunca escribe el archivo en este repositorio público ni en los
registros: solo cuenta cuántos encontró.

Uso: FOLIO=3807005 [RUT=76111152-3] python correo/buscar_factura.py
"""
import base64
import email
import json
import os
import re
import sys
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import sync  # noqa: E402  (conexiones y tokens de Zoho)
import zoho  # noqa: E402

FOLIO = re.sub(r"\D", "", os.environ.get("FOLIO", ""))
RUT = os.environ.get("RUT", "").replace(".", "").strip().upper()
TOKEN = os.environ.get("FLUJO_DATOS_TOKEN", "")
DESTINO = "https://api.github.com/repos/nicolasanavalon/flujo-caja-datos/contents/facturas/"


def subir(nombre, datos):
    nombre = re.sub(r"[^\w.\-]+", "_", nombre)[:120] or "factura.pdf"
    ruta = f"{DESTINO}{FOLIO}/{nombre}"
    cuerpo = {"message": f"Factura {FOLIO}: copia desde el correo", "branch": "main",
              "content": base64.b64encode(datos).decode()}
    req = urllib.request.Request(ruta, method="GET", headers={"Authorization": "Bearer " + TOKEN,
                                                               "Accept": "application/vnd.github+json", "User-Agent": "flujo"})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            cuerpo["sha"] = json.load(r)["sha"]
    except urllib.error.HTTPError:
        pass
    req = urllib.request.Request(ruta, method="PUT", data=json.dumps(cuerpo).encode(), headers={
        "Authorization": "Bearer " + TOKEN, "Accept": "application/vnd.github+json",
        "Content-Type": "application/json", "User-Agent": "flujo"})
    with urllib.request.urlopen(req, timeout=60):
        pass


def sirve(nombre):
    return nombre.lower().endswith((".pdf", ".xml"))


def buscar_zoho(vistos):
    n = 0
    clave = os.environ.get("CORREO_CLAVE", "")
    for _nombre, cid, sec, rt in sync.conexiones(clave):
        z = zoho.Zoho(cid, sec, rt)
        for acc, _correos, _p in z.cuentas():
            try:
                res = z.get(f"/accounts/{acc}/messages/search", searchKey=f"entire:{FOLIO}", limit=50).get("data", [])
            except zoho.ZohoError as e:
                print("Zoho: búsqueda no disponible:", str(e)[:120])
                continue
            for m in res:
                fid, mid = m.get("folderId"), m.get("messageId")
                if not fid or not mid or mid in vistos:
                    continue
                vistos.add(mid)
                for a in z.adjuntos(acc, fid, mid):
                    nom = a.get("attachmentName", "")
                    if sirve(nom):
                        subir(nom, z.descargar_adjunto(acc, fid, mid, a["attachmentId"]))
                        n += 1
    return n


def buscar_gmail(vistos):
    correo, clave = os.environ.get("GMAIL_CORREO", ""), os.environ.get("GMAIL_CLAVE", "")
    if not correo or not clave:
        return 0
    import gmail
    g = gmail.Gmail(correo, clave)
    c = g.conexion()
    c.select(f'"{g.carpeta_todos()}"', readonly=True)
    typ, datos = c.uid("search", None, "X-GM-RAW", f'"{FOLIO}"')
    n = 0
    for uid in (datos[0] or b"").split()[:30]:
        typ, partes = c.uid("fetch", uid, "(RFC822)")
        msg = email.message_from_bytes(partes[0][1])
        for p in msg.walk():
            nom = gmail._dec(p.get_filename() or "")
            if nom and sirve(nom):
                subir(nom, p.get_payload(decode=True) or b"")
                n += 1
    return n


if __name__ == "__main__":
    if not FOLIO or not TOKEN:
        sys.exit("Falta FOLIO o FLUJO_DATOS_TOKEN.")
    vistos = set()
    total = buscar_zoho(vistos)
    try:
        total += buscar_gmail(vistos)
    except Exception as e:  # Gmail es opcional
        print("Gmail: no se pudo buscar:", type(e).__name__)
    print(f"Factura {FOLIO}: {total} archivo(s) copiados al repositorio privado.")
