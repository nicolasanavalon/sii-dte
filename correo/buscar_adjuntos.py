"""Busca en el correo (Zoho y Gmail) todos los correos de un remitente y copia al repositorio PRIVADO
flujo-caja-datos los adjuntos cuyo nombre calza con un patrón (por ejemplo los "CUADRO DE GESTION ... .xlsx").
También deja allí un índice con fecha, asunto y nombre de cada adjunto de ese remitente.
En los registros (públicos) solo se imprimen cantidades, nunca nombres ni datos.

Uso: REMITENTE=correo@remitente.cl PATRON='cuadro.*gesti' CARPETA=cuadro-gestion python correo/buscar_adjuntos.py
"""
import base64
import email
import email.utils
import json
import os
import re
import sys
import unicodedata
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import sync  # noqa: E402
import zoho  # noqa: E402

REMITENTE = os.environ.get("REMITENTE", "").strip().lower()
PATRON = re.compile(os.environ.get("PATRON", "cuadro.*gesti"), re.I)
CARPETA = re.sub(r"[^\w\-]+", "-", os.environ.get("CARPETA", "cuadro-gestion")).strip("-") or "adjuntos"
TOKEN = os.environ.get("FLUJO_DATOS_TOKEN", "")
SALTAR = os.environ.get("SALTAR_EXISTENTES", "") == "1"
# revisión programada: solo los correos de los últimos días (es rápida y puede correr seguido)
DIAS = int(os.environ.get("DIAS", "0") or 0)
DESDE_MS = (datetime.now(timezone.utc).timestamp() - DIAS * 86400) * 1000 if DIAS else 0
DESTINO = f"https://api.github.com/repos/nicolasanavalon/flujo-caja-datos/contents/{CARPETA}/"


def plano(t):
    return unicodedata.normalize("NFKD", t or "").encode("ascii", "ignore").decode()


def _req(ruta, metodo="GET", cuerpo=None):
    req = urllib.request.Request(ruta, method=metodo, data=json.dumps(cuerpo).encode() if cuerpo else None, headers={
        "Authorization": "Bearer " + TOKEN, "Accept": "application/vnd.github+json",
        "Content-Type": "application/json", "User-Agent": "flujo"})
    with urllib.request.urlopen(req, timeout=90) as r:
        return json.load(r)


def subir(nombre, datos, mensaje):
    ruta = DESTINO + nombre
    cuerpo = {"message": mensaje, "branch": "main", "content": base64.b64encode(datos).decode()}
    try:
        cuerpo["sha"] = _req(ruta)["sha"]
        if SALTAR and nombre != "indice.json":
            return  # ya estaba copiado: no se vuelve a subir (cada subida es un commit)
    except urllib.error.HTTPError:
        pass
    _req(ruta, "PUT", cuerpo)


def archivo(fecha, nombre):
    return f"{fecha[:10]}_{re.sub(r'[^\w.\-]+', '_', plano(nombre))[:110]}"


def buscar_zoho(indice, vistos):
    n = 0
    for _nombre, cid, sec, rt in sync.conexiones(os.environ.get("CORREO_CLAVE", "")):
        z = zoho.Zoho(cid, sec, rt)
        for acc, _correos, _p in z.cuentas():
            inicio = 1
            while True:
                try:
                    res = z.get(f"/accounts/{acc}/messages/search", searchKey=f"sender:{REMITENTE}",
                                start=inicio, limit=200).get("data", [])
                except zoho.ZohoError as e:
                    print("Zoho: búsqueda no disponible:", str(e)[:80])
                    break
                for m in res:
                    fid, mid = m.get("folderId"), m.get("messageId")
                    de = (m.get("fromAddress") or m.get("sender") or "").lower()
                    if not fid or not mid or REMITENTE not in de:
                        continue
                    ms = int(m.get("receivedTime") or m.get("sentDateInGMT") or 0)
                    if DESDE_MS and ms and ms < DESDE_MS:
                        continue
                    fecha = datetime.fromtimestamp(ms / 1000, timezone.utc).astimezone().isoformat() if ms else ""
                    clave = (m.get("subject", ""), ms // 60000)
                    if clave in vistos:
                        continue
                    vistos.add(clave)
                    adj = []
                    try:
                        lista = z.adjuntos(acc, fid, mid) if m.get("hasAttachment") not in ("0", 0, False) else []
                    except zoho.ZohoError:
                        lista = []
                    for a in lista:
                        nom = a.get("attachmentName", "")
                        item = {"nombre": nom}
                        if PATRON.search(plano(nom)):
                            item["archivo"] = archivo(fecha, nom)
                            subir(item["archivo"], z.descargar_adjunto(acc, fid, mid, a["attachmentId"]), "Copia desde el correo")
                            n += 1
                        adj.append(item)
                    indice.append({"fecha": fecha, "asunto": m.get("subject", ""), "origen": "zoho", "adjuntos": adj})
                if len(res) < 200:
                    break
                inicio += 200
    return n


def buscar_gmail(indice, vistos):
    correo, clave = os.environ.get("GMAIL_CORREO", ""), os.environ.get("GMAIL_CLAVE", "")
    if not correo or not clave:
        return 0
    import gmail
    g = gmail.Gmail(correo, clave)
    c = g.conexion()
    c.select(f'"{g.carpeta_todos()}"', readonly=True)
    filtro = f"from:{REMITENTE}" + (f" newer_than:{DIAS}d" if DIAS else "")
    _typ, datos = c.uid("search", None, "X-GM-RAW", f'"{filtro}"')
    n = 0
    for uid in (datos[0] or b"").split():
        _typ, partes = c.uid("fetch", uid, "(RFC822)")
        msg = email.message_from_bytes(partes[0][1])
        try:
            dt = email.utils.parsedate_to_datetime(msg.get("Date"))
            fecha, ms = dt.isoformat(), int(dt.timestamp() * 1000)
        except Exception:
            fecha, ms = "", 0
        asunto = gmail._dec(msg.get("Subject") or "")
        if (asunto, ms // 60000) in vistos:
            continue
        vistos.add((asunto, ms // 60000))
        adj = []
        for p in msg.walk():
            nom = gmail._dec(p.get_filename() or "")
            if not nom:
                continue
            item = {"nombre": nom}
            if PATRON.search(plano(nom)):
                item["archivo"] = archivo(fecha, nom)
                subir(item["archivo"], p.get_payload(decode=True) or b"", "Copia desde el correo")
                n += 1
            adj.append(item)
        indice.append({"fecha": fecha, "asunto": asunto, "origen": "gmail", "adjuntos": adj})
    return n


if __name__ == "__main__":
    if not REMITENTE and TOKEN:
        # ejecución programada: el remitente se guarda en el repositorio privado (no en este, que es público)
        try:
            REMITENTE = base64.b64decode(_req(DESTINO + "remitente.txt")["content"]).decode().strip().lower()
        except Exception:
            REMITENTE = ""
    if not REMITENTE or not TOKEN:
        sys.exit("Falta REMITENTE o FLUJO_DATOS_TOKEN.")
    indice, vistos = [], set()
    total = buscar_zoho(indice, vistos)
    try:
        total += buscar_gmail(indice, vistos)
    except Exception as e:  # Gmail es opcional
        print("Gmail: no se pudo buscar:", type(e).__name__)
    indice.sort(key=lambda x: x["fecha"])
    if DIAS:  # revisión rápida: el índice completo solo lo rehace la búsqueda manual
        print(f"{len(indice)} correo(s) reciente(s); {total} adjunto(s) nuevo(s) copiados al repositorio privado.")
        sys.exit(0)
    subir("indice.json", json.dumps(indice, ensure_ascii=False, indent=1).encode(), "Índice de correos")
    print(f"{len(indice)} correo(s) del remitente; {total} adjunto(s) copiados al repositorio privado.")
