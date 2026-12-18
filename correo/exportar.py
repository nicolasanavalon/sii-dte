"""EXPORTADOR (workflow "Correo: exportar contacto"): junta TODOS los correos enviados y recibidos con una persona
o dominio, en todas las casillas (Zoho y Gmail), desde el primero hasta hoy, y los deja en OneDrive en ZIP:

  01 - Correos electrónicos/   cada correo en .eml ORIGINAL (tal cual lo guarda el servidor)
  02 - Archivos adjuntos/      una carpeta por correo con sus adjuntos byte a byte (sin convertir)
  03 - Índice general/         indice.csv + indice.xlsx

Solo LEE: nunca marca, mueve ni borra correos (Gmail con BODY.PEEK y carpetas en solo lectura; Zoho solo GET).
El repositorio es público: la dirección llega como hash (sha256) y los registros solo muestran cantidades.
"""
import csv
import email
import email.policy
import email.utils
import hashlib
import io
import json
import os
import re
import sys
import time
import unicodedata
import urllib.error
import urllib.request
import zipfile
from datetime import datetime
from pathlib import Path

import historial as H
import sync as S

C1, C2, C3 = "01 - Correos electrónicos", "02 - Archivos adjuntos", "03 - Índice general"
MAX_ZIP = 1800 * 1024 * 1024


def _h(x):
    return hashlib.sha256(str(x or "").strip().lower().encode()).hexdigest()


def _addrs(texto):
    return {a.lower() for a in re.findall(r"[\w.+'-]+@[\w-]+(?:\.[\w-]+)+", str(texto or ""))}


def _coincide(direcciones, hashes):
    for a in direcciones:
        if _h(a) in hashes or _h(a.split("@")[-1]) in hashes:
            return True
    return False


def _limpio(t, n=60):
    t = unicodedata.normalize("NFC", str(t or "")).strip()
    t = re.sub(r'[\\/:*?"<>|\r\n\t]+', " ", t)
    t = re.sub(r"\s+", " ", t).strip(" .")
    return (t[:n].rstrip(" .") or "sin asunto")


def _nombre_unico(carpeta: Path, nombre: str):
    nombre = _limpio(nombre, 120) or "archivo"
    p = carpeta / nombre
    if not p.exists():
        return p
    base, ext = os.path.splitext(nombre)
    k = 2
    while (carpeta / f"{base} ({k}){ext}").exists():
        k += 1
    return carpeta / f"{base} ({k}){ext}"


# ---------------------------------------------------------------- lectura cruda (sin tocar el correo)

def zoho_original(z, acc, fid, mid):
    """MIME original de Zoho. Devuelve bytes o None."""
    for ruta in (f"/accounts/{acc}/messages/{mid}/originalmessage",
                 f"/accounts/{acc}/folders/{fid}/messages/{mid}/originalmessage"):
        for intento in range(3):
            req = urllib.request.Request(f"{z.base}{ruta}", headers={"Authorization": f"Zoho-oauthtoken {z._access()}"})
            try:
                with urllib.request.urlopen(req, timeout=300) as r:
                    datos = r.read()
                break
            except urllib.error.HTTPError as e:
                e.read()
                if e.code in (429, 500, 502, 503, 504) and intento < 2:
                    time.sleep(5 * (intento + 1))
                    continue
                datos = None
                break
            except Exception:
                if intento < 2:
                    time.sleep(5)
                    continue
                datos = None
        if not datos:
            continue
        s = datos.lstrip()[:1]
        if s == b"{":
            try:
                d = json.loads(datos.decode("utf-8"))
                cont = (d.get("data") or {}).get("content") if isinstance(d.get("data"), dict) else d.get("data")
                if isinstance(cont, str) and cont.strip():
                    return cont.encode("utf-8")
            except Exception:
                pass
            continue
        return datos
    return None


def zoho_reconstruido(z, e):
    """Si Zoho no entrega el original: se arma un .eml con las cabeceras, el HTML completo y los adjuntos."""
    from email.message import EmailMessage
    m = EmailMessage()
    m["From"] = e.get("de") or ""
    if e.get("pa"):
        m["To"] = e["pa"]
    if e.get("cc"):
        m["Cc"] = e["cc"]
    m["Subject"] = e.get("s") or ""
    m["Date"] = email.utils.format_datetime(datetime.fromtimestamp(e.get("t", 0) / 1000, S.TZ))
    m["X-Exportacion"] = "Reconstruido desde Zoho (el servidor no entregó el original)"
    html = z.contenido(e["a"], e["f"], e["i"]) or ""
    m.set_content("Ver versión HTML.")
    m.add_alternative(html, subtype="html")
    for a in z.adjuntos(e["a"], e["f"], e["i"]):
        datos = _zoho_bajar(z, e["a"], e["f"], e["i"], a["attachmentId"])
        m.add_attachment(datos, maintype="application", subtype="octet-stream", filename=str(a.get("attachmentName") or "archivo"))
    return m.as_bytes()


def _zoho_bajar(z, acc, fid, mid, aid):
    req = urllib.request.Request(f"{z.base}/accounts/{acc}/folders/{fid}/messages/{mid}/attachments/{aid}",
                                 headers={"Authorization": f"Zoho-oauthtoken {z._access()}", "Accept": "application/octet-stream"})
    with urllib.request.urlopen(req, timeout=300) as r:
        return r.read()


def gmail_crudo(g, gid):
    c = g.conexion()
    for carpeta in [g.carpeta_todos(), "INBOX", g.carpeta_enviados()]:
        if not carpeta:
            continue
        g._sel(carpeta)
        typ, datos = c.uid("search", None, "X-GM-MSGID", str(gid))
        for uid in (datos[0] or b"").split():
            typ, d = c.uid("fetch", uid.decode(), "(BODY.PEEK[])")
            for x in d or []:
                if isinstance(x, tuple):
                    return x[1]
    return None


# ---------------------------------------------------------------- búsqueda

def buscar_zoho(z, acc, direcciones_):
    """Búsqueda en vivo en Zoho (por si el índice no tuviera algo)."""
    vistos = {}
    for d in direcciones_:
        for clave in (f"sender:{d}", f"to:{d}", f"cc:{d}", f"entire:{d}"):
            start = 1
            while start < 20000:
                try:
                    r = z.get(f"/accounts/{acc}/messages/search", searchKey=clave, start=start, limit=200, includeto="true")
                except Exception:
                    break
                datos = r.get("data") or []
                for m in datos:
                    vistos[str(m.get("messageId"))] = m
                if len(datos) < 200:
                    break
                start += 200
    return vistos


def buscar_gmail(g, direcciones_):
    out = set()
    c = g.conexion()
    carpeta = g.carpeta_todos()
    if not carpeta:
        return out
    g._sel(carpeta)
    for d in direcciones_:
        q = f"from:{d} OR to:{d} OR cc:{d} OR bcc:{d}"
        try:
            typ, datos = c.uid("search", "CHARSET", "UTF-8", "X-GM-RAW", f'"{q}"')
        except Exception:
            continue
        uids = (datos[0] or b"").split()
        for i in range(0, len(uids), 300):
            typ, filas = c.uid("fetch", b",".join(uids[i:i + 300]).decode(), "(X-GM-MSGID)")
            for f in filas or []:
                lin = f.decode("utf-8", "replace") if isinstance(f, bytes) else (f[0].decode("utf-8", "replace") if isinstance(f, tuple) else "")
                m = re.search(r"X-GM-MSGID (\d+)", lin)
                if m:
                    out.add(m.group(1))
    return out


# ---------------------------------------------------------------- principal

def adjuntos_de(crudo: bytes):
    """[(nombre, bytes)] exactamente como vienen en el correo."""
    msg = email.message_from_bytes(crudo, policy=email.policy.default)
    out = []
    for p in msg.walk():
        if p is msg:
            continue
        nombre = p.get_filename()
        if p.get_content_type() == "message/rfc822":
            try:
                interno = p.get_payload()[0]
                out.append(((nombre or f"correo adjunto - {_limpio(interno.get('Subject'), 50)}.eml"), interno.as_bytes()))
            except Exception:
                pass
            continue
        if p.is_multipart():
            continue
        if nombre or (p.get_content_disposition() or "") == "attachment":
            try:
                out.append((str(nombre or "archivo"), p.get_payload(decode=True) or b""))
            except Exception:
                pass
    return out


def main():
    clave = S.env("CORREO_CLAVE")
    hashes = {x.strip().lower() for x in S.env("EXPORTAR_HASH").split(",") if re.fullmatch(r"[0-9a-fA-F]{64}", x.strip())}
    if not hashes:
        sys.exit("Falta EXPORTAR_HASH (sha256 de la dirección o del dominio).")
    H.cargar(clave)
    estado = S.cargar_estado(clave)
    from zoho import Zoho
    for nombre, cid, sec, rt in S.conexiones(clave):
        try:
            z = Zoho(cid, sec, rt)
            for acc_id, _, principal in z.cuentas():
                S.CUENTAS_Z[acc_id] = (z, principal)
        except Exception as ex:
            print(f"::warning::No pude conectar una casilla Zoho ({type(ex).__name__}).")
    g = None
    if S.env("GMAIL_CORREO") and S.env("GMAIL_CLAVE"):
        import gmail as G
        g = G.Gmail(S.env("GMAIL_CORREO"), S.env("GMAIL_CLAVE"))
    print(f"Casillas: {len(S.CUENTAS_Z)} Zoho + {'1 Gmail' if g else 'sin Gmail'}. Índice: {len(H.HIST)} correos.")

    # 1) índice completo
    elegidos, dirs_obj = {}, set()
    for e in H.HIST.values():
        ds = _addrs(e.get("de")) | _addrs(e.get("pa")) | _addrs(e.get("cc"))
        if _coincide(ds, hashes):
            elegidos[e["i"]] = dict(e)
            dirs_obj |= {a for a in ds if _h(a) in hashes or _h(a.split("@")[-1]) in hashes}
    print(f"En el índice: {len(elegidos)} correos; direcciones distintas: {len(dirs_obj)}.")

    # 2) búsqueda en vivo (completa lo que falte)
    extra = 0
    for acc, (z, principal) in S.CUENTAS_Z.items():
        for mid, m in buscar_zoho(z, acc, sorted(dirs_obj)).items():
            ds = _addrs(m.get("fromAddress")) | _addrs(m.get("sender")) | _addrs(m.get("toAddress")) | _addrs(m.get("ccAddress"))
            if mid in elegidos or not _coincide(ds, hashes):
                continue
            elegidos[mid] = {"i": mid, "a": acc, "c": principal, "f": str(m.get("folderId") or ""), "fn": "",
                             "t": int(m.get("receivedTime") or m.get("sentDateInGMT") or 0),
                             "de": m.get("fromAddress") or m.get("sender") or "", "pa": m.get("toAddress") or "",
                             "cc": m.get("ccAddress") or "", "s": m.get("subject") or ""}
            extra += 1
    if g:
        for gid in buscar_gmail(g, sorted(dirs_obj)):
            if "g" + gid not in elegidos:
                elegidos["g" + gid] = {"i": "g" + gid, "a": "gmail:" + S.env("GMAIL_CORREO").lower(), "c": S.env("GMAIL_CORREO").lower(),
                                       "f": "", "fn": "Gmail", "t": 0, "de": "", "pa": "", "cc": "", "s": ""}
                extra += 1
    print(f"Búsqueda en vivo: {extra} correos más que no estaban en el índice.")

    # 3) descargar
    base = Path(S.env("RUNNER_TEMP") or "/tmp") / "exportacion"
    raiz = base / "contenido"
    for c in (C1, C2, C3):
        (raiz / c).mkdir(parents=True, exist_ok=True)
    filas, errores, reconstruidos, n_adj, vistos_mid = [], 0, 0, 0, set()
    lista = sorted(elegidos.values(), key=lambda e: e.get("t", 0))
    crudos = []
    for e in lista:
        crudo, nota = None, ""
        try:
            if e["i"].startswith("g"):
                crudo = gmail_crudo(g, e["i"][1:]) if g else None
            elif e["a"] in S.CUENTAS_Z:
                z = S.CUENTAS_Z[e["a"]][0]
                crudo = zoho_original(z, e["a"], e["f"], e["i"])
                if not crudo:
                    crudo, nota = zoho_reconstruido(z, e), "reconstruido"
                    reconstruidos += 1
        except Exception as ex:
            nota = f"error {type(ex).__name__}"
        if not crudo:
            errores += 1
            crudos.append((e, None, nota or "no disponible"))
            continue
        msg = email.message_from_bytes(crudo, policy=email.policy.default)
        mid = str(msg.get("Message-ID") or "").strip()
        if mid and mid in vistos_mid and not nota:
            nota = "copia (mismo correo en otra casilla/carpeta)"
        if mid:
            vistos_mid.add(mid)
        try:
            from email.utils import parsedate_to_datetime
            t = int(parsedate_to_datetime(str(msg["Date"])).timestamp() * 1000)
        except Exception:
            t = e.get("t", 0)
        e["t"] = t or e.get("t", 0)
        crudos.append((e, crudo, nota))
    crudos.sort(key=lambda x: x[0].get("t", 0))

    for k, (e, crudo, nota) in enumerate(crudos, 1):
        fecha = datetime.fromtimestamp(e.get("t", 0) / 1000, S.TZ) if e.get("t") else None
        casilla = e.get("c") or ""
        if crudo is None:
            filas.append([k, fecha.strftime("%Y-%m-%d %H:%M") if fecha else "", casilla, e.get("fn", ""), "",
                          e.get("de", ""), e.get("pa", ""), e.get("cc", ""), e.get("s", ""), "", "", f"NO DESCARGADO: {nota}"])
            continue
        msg = email.message_from_bytes(crudo, policy=email.policy.default)
        de, pa, cc, asunto = (str(msg.get(x) or "") for x in ("From", "To", "Cc", "Subject"))
        de, asunto = de or e.get("de", ""), asunto or e.get("s", "")
        propio = _addrs(de) & {casilla.lower()}
        pref = f"{k:04d}_{fecha.strftime('%Y-%m-%d_%H%M') if fecha else 'sin-fecha'}_{_limpio(asunto, 50)}"
        (raiz / C1 / f"{pref}.eml").write_bytes(crudo)
        rutas = []
        adj = adjuntos_de(crudo)
        if adj:
            dest = raiz / C2 / pref
            dest.mkdir(parents=True, exist_ok=True)
            for nombre, datos in adj:
                p = _nombre_unico(dest, nombre)
                p.write_bytes(datos)
                rutas.append(f"{C2}/{pref}/{p.name}")
                n_adj += 1
        filas.append([k, fecha.strftime("%Y-%m-%d %H:%M") if fecha else "", casilla, e.get("fn", ""),
                      "Enviado" if propio or e.get("e") else "Recibido", de, pa, cc, asunto,
                      f"{C1}/{pref}.eml", " | ".join(rutas), nota])
    print(f"Descargados: {len(crudos) - errores} correos ({reconstruidos} reconstruidos), {n_adj} adjuntos, {errores} sin descargar.")

    cab = ["N°", "Fecha", "Casilla", "Carpeta", "Tipo", "Remitente", "Destinatarios", "CC", "Asunto",
           "Archivo del correo", "Adjuntos (ubicación)", "Observación"]
    with open(raiz / C3 / "indice.csv", "w", encoding="utf-8-sig", newline="") as f:
        w = csv.writer(f, delimiter=";")
        w.writerow(cab)
        w.writerows(filas)
    try:
        from openpyxl import Workbook
        wb = Workbook()
        ws = wb.active
        ws.title = "Índice"
        ws.append(cab)
        for fila in filas:
            ws.append([re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f]", "", str(x)) if isinstance(x, str) else x for x in fila])
        ws.freeze_panes = "A2"
        for col, ancho in zip("ABCDEFGHIJKL", (6, 17, 26, 14, 10, 34, 40, 30, 50, 60, 80, 24)):
            ws.column_dimensions[col].width = ancho
        wb.save(raiz / C3 / "indice.xlsx")
    except Exception as ex:
        print(f"::warning::No pude crear el Excel ({type(ex).__name__}); queda el CSV.")

    # 4) ZIP (partidos por fecha si son muy grandes; el índice va en cada parte)
    archivos = sorted(p for p in (raiz / C1).iterdir())
    grupos, actual, tam = [], [], 0
    for p in archivos:
        pref = p.stem
        extra_dir = raiz / C2 / pref
        peso = p.stat().st_size + (sum(x.stat().st_size for x in extra_dir.iterdir()) if extra_dir.exists() else 0)
        if actual and tam + peso > MAX_ZIP:
            grupos.append(actual)
            actual, tam = [], 0
        actual.append(p)
        tam += peso
    if actual or not grupos:
        grupos.append(actual)
    dominio = sorted({a.split("@")[-1] for a in dirs_obj})[0] if dirs_obj else "contacto"
    hoy = datetime.now(S.TZ).strftime("%Y-%m-%d")
    zips = []
    for n, grupo in enumerate(grupos, 1):
        nombre = f"Correos {dominio} {hoy}" + (f" - parte {n} de {len(grupos)}" if len(grupos) > 1 else "") + ".zip"
        ruta = base / nombre
        with zipfile.ZipFile(ruta, "w", zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
            for c in (C1, C2, C3):
                zf.writestr(c + "/", "")
            for x in (raiz / C3).iterdir():
                zf.write(x, f"{C3}/{x.name}")
            for p in grupo:
                zf.write(p, f"{C1}/{p.name}")
                d = raiz / C2 / p.stem
                if d.exists():
                    for x in sorted(d.iterdir()):
                        zf.write(x, f"{C2}/{p.stem}/{x.name}")
        zips.append(ruta)
    print(f"ZIP: {len(zips)} archivo(s), {sum(z.stat().st_size for z in zips) // 1024 // 1024} MB en total.")

    # 5) OneDrive
    od = estado.get("onedrive") or {}
    if not od.get("token"):
        sys.exit("OneDrive no está conectado en la bandeja: no hay dónde dejar los ZIP.")
    import onedrive
    cli = onedrive.OneDrive(od)
    carpeta = f"Exportaciones correo/{dominio} {hoy}"
    for z in zips:
        cli.rc("copyto", str(z), f"od:{carpeta}/{z.name}", timeout=3600)
    cli.rc("copyto", str(raiz / C3 / "indice.xlsx") if (raiz / C3 / "indice.xlsx").exists() else str(raiz / C3 / "indice.csv"),
           f"od:{carpeta}/Índice (para mirar rápido){'.xlsx' if (raiz / C3 / 'indice.xlsx').exists() else '.csv'}", timeout=600)
    print(f"Listo: {len(zips)} ZIP subido(s) a OneDrive, carpeta 'Exportaciones correo'.")


if __name__ == "__main__":
    main()
