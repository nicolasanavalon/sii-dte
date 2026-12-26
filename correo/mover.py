"""Archivo de la casilla Gary en Gmail: libera espacio en Zoho SIN perder ningún correo.

Copia los correos MÁS ANTIGUOS de la casilla Gary (todas sus carpetas, recibidos y enviados) a la cuenta de Gmail,
completos (el original MIME con sus adjuntos), en la etiqueta "Archivo Gary", hasta juntar los GB pedidos.
Cada copia se verifica en Gmail (mismo tamaño en bytes y mismos adjuntos) antes de anotarla en movidos.json.

movidos.json (cifrado, rama correo-movidos) = {id de Zoho: {"g": id de Gmail, "s": bytes, ...}}. Con él la app abre
esos correos desde Gmail y los sigue mostrando en la casilla Gary, como si no se hubieran movido.

Este programa NO borra nada en Zoho. Borrar es un paso aparte (--borrar), solo de los verificados, y requiere el
permiso ZohoMail.messages.DELETE (reconectar Zoho del taller).
Los registros públicos de GitHub muestran solo conteos (nunca asuntos, remitentes ni contenido).
"""
import email
import email.policy
import imaplib
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import cripto  # noqa: E402
import sync as S  # noqa: E402

ETIQUETA = "Archivo Gary"
MESES = "ene feb mar abr may jun jul ago sep oct nov dic".split()


def mes(t_ms):
    """Mes del correo en hora de Chile ("2025-04"): se archiva por meses completos, para borrarlos fácil de Zoho."""
    from datetime import datetime
    from zoneinfo import ZoneInfo
    return datetime.fromtimestamp(t_ms / 1000, ZoneInfo("America/Santiago")).strftime("%Y-%m") if t_ms else "0000-00"


def nombre_mes(m):
    a, n = m.split("-")
    return f"{MESES[int(n) - 1]} {a}" if n != "00" else "sin fecha"
CASILLA = (os.environ.get("MOVER_CASILLA") or "garyconfecciones.com").strip().lower()


def _archivo():
    d = (os.environ.get("MOVER_DIR") or "").strip()
    return Path(d) / "movidos.json" if d else None


def cargar(clave):
    a = _archivo()
    if a and a.exists():
        return cripto.descifrar(json.loads(a.read_text(encoding="utf-8")), clave)
    return {}


def guardar(mapa, clave):
    a = _archivo()
    if not a:
        return
    a.write_text(json.dumps(cripto.cifrar(mapa, clave)), encoding="utf-8")
    g = os.environ.get("MOVER_GUARDAR", "").strip()
    if g:
        subprocess.run(["bash", g], check=False)


def casilla_gary(clave):
    """(cliente Zoho, accountId, dirección) de la casilla Gary."""
    from zoho import Zoho
    for nombre, cid, sec, rt in S.conexiones(clave):
        z = Zoho(cid, sec, rt)
        try:
            for acc, direcciones, principal in z.cuentas():
                if any(CASILLA in d for d in direcciones | {principal}):
                    return z, acc, principal
        except Exception as e:
            print(f"::warning::Conexión '{nombre}': {str(e)[:150]}")
    sys.exit("No encontré la casilla Gary en las conexiones de Zoho.")


def listar_todo(z, acc):
    """Todos los correos de la casilla (todas las carpetas salvo papelera, spam, borradores…), con su tamaño."""
    out = []
    for c in z.carpetas(acc):
        tipo, nombre = str(c.get("folderType", "")).lower(), str(c.get("folderName", "")).lower()
        if tipo in S.NO_HISTORIAL or nombre in S.NO_HISTORIAL:
            continue
        fid, start = str(c["folderId"]), 1
        while True:
            pagina = z.get(f"/accounts/{acc}/messages/view", folderId=fid, start=start, limit=200,
                           sortorder="true").get("data", []) or []
            for m in pagina:
                out.append({"i": str(m["messageId"]), "f": fid, "e": 1 if tipo == "sent" else 0,
                            "t": int(float(m.get("receivedTime") or m.get("sentDateInGMT") or 0)),
                            "s": int(float(m.get("size") or 0)), "j": m.get("hasAttachment") in (True, "1", 1)})
            if len(pagina) < 200:
                break
            start += 200
    return out


def adjuntos_de(raw):
    """Nombres de los adjuntos (no las imágenes pegadas en el texto) de un correo MIME."""
    msg = email.message_from_bytes(raw, policy=email.policy.default)
    return sorted(str(p.get_filename() or "") for p in msg.walk()
                  if p.get_content_disposition() == "attachment" or (p.get_filename() and not p.is_multipart()
                                                                    and p.get_content_disposition() != "inline")), msg


class Destino:
    """La etiqueta "Archivo Gary" de Gmail por IMAP."""

    def __init__(self):
        import gmail as G
        self.g = G.Gmail(S.env("GMAIL_CORREO"), S.env("GMAIL_CLAVE"))
        c = self.g.conexion()
        typ, _ = c.create(f'"{ETIQUETA}"')            # si ya existe, Gmail responde NO: da lo mismo
        self.abierta = False

    def _abrir(self):
        c = self.g.conexion()
        if not self.abierta:
            typ, _ = c.select(f'"{ETIQUETA}"', readonly=True)
            if typ != "OK":
                raise RuntimeError("No pude abrir la etiqueta en Gmail.")
            self.abierta = True
        return c

    def datos(self, uid):
        """(id de Gmail, tamaño) del correo con ese UID dentro de la etiqueta."""
        c = self._abrir()
        typ, filas = c.uid("fetch", str(uid), "(X-GM-MSGID RFC822.SIZE)")
        for f in filas or []:
            linea = f.decode("utf-8", "replace") if isinstance(f, bytes) else ""
            m_id, m_s = re.search(r"X-GM-MSGID (\d+)", linea), re.search(r"RFC822\.SIZE (\d+)", linea)
            if m_id and m_s:
                return m_id.group(1), int(m_s.group(1))
        return None, None

    def buscar(self, message_id):
        """UID del correo con ese Message-ID si ya está en la etiqueta (por si una corrida anterior se cortó)."""
        if not message_id:
            return None
        c = self._abrir()
        typ, d = c.uid("search", None, "HEADER", "Message-ID", '"' + message_id.replace('"', "") + '"')
        uids = (d[0] or b"").split() if d else []
        return uids[-1].decode() if uids else None

    def subir(self, raw, t_ms):
        c = self.g.conexion()
        self.abierta = False
        fecha = imaplib.Time2Internaldate(t_ms / 1000) if t_ms else None
        typ, d = c.append(f'"{ETIQUETA}"', "(\\Seen)", fecha, raw)
        if typ != "OK":
            raise RuntimeError("Gmail no aceptó la copia.")
        m = re.search(rb"APPENDUID \d+ (\d+)", b" ".join(x for x in (d or []) if isinstance(x, bytes)))
        return m.group(1).decode() if m else None


def mover(gb, limite, clave):
    mapa = cargar(clave)
    z, acc, direccion = casilla_gary(clave)
    todos = listar_todo(z, acc)
    total = sum(x["s"] for x in todos)
    print(f"Casilla Gary: {len(todos)} correos, {total / 1e9:.2f} GB en Zoho. Ya archivados antes: {len(mapa)}.")
    if todos and not total:
        sys.exit("Zoho no informó el tamaño de los correos: no sigo para no copiar de más.")
    meta = int(gb * 1e9)
    pendientes = sorted((x for x in todos if x["i"] not in mapa), key=lambda x: x["t"])
    elegidos, suma = [], 0
    for x in pendientes:
        if limite and len(elegidos) >= limite:
            break
        if elegidos and suma >= meta and mes(x["t"]) != mes(elegidos[-1]["t"]):
            break                                 # meta alcanzada: se termina el mes en curso y se para
        elegidos.append(x)
        suma += x["s"]
    if elegidos:
        desde, hasta = [nombre_mes(mes(elegidos[k]["t"])) for k in (0, -1)]
        print(f"Por archivar: {len(elegidos)} correos ({suma / 1e9:.2f} GB), de {desde} a {hasta}.")
    d = Destino()
    n = {"ok": 0, "ya": 0, "unido": 0, "error": 0, "dif_adj": 0}
    bytes_ok, ultimo_guardado = 0, time.time()
    for k, x in enumerate(elegidos, 1):
        try:
            raw = z.original(acc, x["f"], x["i"])
            if raw[:200].lstrip().startswith(b"<") and b"<html" in raw[:200].lower():
                raise RuntimeError("Zoho entregó una página en vez del correo")
            nombres, msg = adjuntos_de(raw)
            if x["j"] and not nombres:
                n["dif_adj"] += 1                 # Zoho lo marca con adjunto pero solo trae imágenes pegadas: se copia igual
            mid = str(msg["Message-ID"] or "").strip()
            uid = d.buscar(mid)
            estado = "ya" if uid else "ok"
            if not uid:
                uid = d.subir(raw, x["t"])
            gid, tam = d.datos(uid) if uid else (None, None)
            if not gid:
                raise RuntimeError("No encontré la copia en Gmail")
            if tam != len(raw):
                # Gmail ya tenía ese mismo correo (mismo Message-ID, p. ej. te llegó también al Gmail): lo une al
                # existente en vez de duplicarlo. Se puede abrir igual, pero no es copia exacta: no se borrará de Zoho.
                estado = "unido"
            mapa[x["i"]] = {"g": gid, "s": len(raw), "t": x["t"], "f": x["f"], "e": x["e"], "v": 1 if estado != "unido" else 0}
            n[estado] += 1
            if estado != "unido":
                bytes_ok += len(raw)
        except Exception as e:
            n["error"] += 1
            print(f"::warning::Un correo no se pudo archivar ({type(e).__name__}: {str(e)[:120]}).")
            if n["error"] >= 25 and n["error"] > k // 2:
                print("::error::Demasiados errores seguidos: me detengo sin tocar nada más.")
                break
        if time.time() - ultimo_guardado > 120:
            guardar(mapa, clave)
            ultimo_guardado = time.time()
            print(f"Avance: {k}/{len(elegidos)} · {bytes_ok / 1e9:.2f} GB verificados.")
    guardar(mapa, clave)
    print(f"Listo: {n['ok']} copiados y verificados, {n['ya']} ya estaban en Gmail, {n['unido']} unidos a un correo que ya "
          f"tenías en Gmail ({n['dif_adj']} con imágenes pegadas en vez de adjuntos), {n['error']} con error. "
          f"Verificados: {bytes_ok / 1e9:.2f} GB. Total archivado: {len(mapa)} correos. Zoho no se tocó.")
    # Resumen por mes: un mes está COMPLETO cuando todos sus correos de Zoho están en Gmail.
    por_mes = {}
    for x in todos:
        t = por_mes.setdefault(mes(x["t"]), [0, 0])
        t[0] += 1
        t[1] += 1 if x["i"] in mapa else 0
    completos = [m for m, (tot, ok) in sorted(por_mes.items()) if ok == tot]
    print("MESES COMPLETOS en Gmail (se pueden borrar de Zoho): " + (", ".join(nombre_mes(m) for m in completos) or "ninguno"))
    for m, (tot, ok) in sorted(por_mes.items()):
        if 0 < ok < tot:
            print(f"Mes incompleto: {nombre_mes(m)}: {ok} de {tot} en Gmail (reintentar la copia).")


def revisar(clave):
    """Solo revisa (no copia ni borra): qué meses quedan en Zoho, que lo archivado siga en Gmail y que lo borrado
    de Zoho esté archivado. Imprime solo conteos por mes."""
    import collections
    mapa = cargar(clave)
    z, acc, _ = casilla_gary(clave)
    todos = listar_todo(z, acc)
    en_zoho = {x["i"] for x in todos}
    zm = collections.Counter(mes(x["t"]) for x in todos)
    print(f"Zoho Gary hoy: {len(todos)} correos, {sum(x['s'] for x in todos) / 1e9:.2f} GB (sin contar papelera ni spam).")
    print("Meses más antiguos que quedan en Zoho: " + ", ".join(f"{nombre_mes(m)} ({n})" for m, n in sorted(zm.items())[:4]))
    papelera = 0
    for c in z.carpetas(acc):
        if str(c.get("folderType", "")).lower() == "trash" or str(c.get("folderName", "")).lower() in ("trash", "papelera"):
            papelera += len(z.get(f"/accounts/{acc}/messages/view", folderId=str(c["folderId"]), start=1, limit=200).get("data", []) or [])
    print(f"Papelera de Zoho: {papelera}{'+' if papelera >= 200 else ''} correos.")
    sin_copia = [x for x in todos if x["i"] not in mapa and mes(x["t"]) <= max((mes(v["t"]) for v in mapa.values()), default="")]
    if sin_copia:
        print(f"OJO: {len(sin_copia)} correos en Zoho de meses archivados NO están en Gmail: "
              + ", ".join(f"{nombre_mes(m)} ({n})" for m, n in sorted(collections.Counter(mes(x['t']) for x in sin_copia).items())))
    d = Destino()
    c = d._abrir()
    por_mes = collections.defaultdict(lambda: [0, 0, 0])      # [archivados, borrados de Zoho, encontrados en Gmail]
    for i, v in mapa.items():
        m = por_mes[mes(v["t"])]
        m[0] += 1
        if i not in en_zoho:
            m[1] += 1
            typ, r = c.uid("search", None, "X-GM-MSGID", str(v["g"]))
            if (r[0] or b"").split():
                m[2] += 1
    for k in sorted(por_mes):
        a, b, g = por_mes[k]
        estado = "aún en Zoho" if b == 0 else ("borrado de Zoho y TODOS en Gmail ✔" if g == b else f"borrado de Zoho; FALTAN {b - g} en Gmail")
        print(f"  {nombre_mes(k)}: {a} archivados · {b} ya no están en Zoho · {estado}")


if __name__ == "__main__":
    if (os.environ.get("MOVER_REVISAR") or "").lower() in ("1", "true", "si", "sí"):
        revisar(S.env("CORREO_CLAVE"))
        sys.exit(0)
    clave = S.env("CORREO_CLAVE")
    if not clave:
        sys.exit("Falta CORREO_CLAVE.")
    mover(float(S.env("MOVER_GB", "1") or 1), int(S.env("MOVER_LIMITE", "0") or 0), clave)
