"""Guarda los horarios (turnos) de Platón cifrados con la contraseña de siempre (CORREO_CLAVE).

Los datos viven en la rama `platon-datos`:
  - publico.json: los horarios sin cifrar, para verlos en la app sin contraseña.
  - horarios.json: lo mismo + la llave para pedir cambios (_envio), cifrado (AES-GCM + PBKDF2).
La página platon/horarios.html lee publico.json; para guardar o borrar una semana pide la
contraseña (una vez por dispositivo), descifra horarios.json para obtener la llave y lanza este workflow.

Uso (lo corre .github/workflows/platon_horarios.yml):
  python platon/horarios.py <carpeta-de-datos> <accion>
  accion = iniciar | guardar | borrar | importar | remu
  Entradas por variables de entorno: CORREO_CLAVE, GH_TOKEN_ENVIO, GITHUB_REPOSITORY,
  PAQUETE (guardar: semana cifrada con la contraseña; importar: sellada con la llave pública),
  SEMANA (borrar: fecha AAAA-MM-DD de inicio de la semana).

Remuneraciones (página platon/remuneraciones.html) usan la misma rama y la misma llave:
  - remuneraciones.json: {"actualizado", "caja"}; caja = los meses, cifrados con la contraseña.
  - remuneraciones-publico.json: los meses sin cifrar, para verlos en la app sin contraseña.
  - accion remu: PAQUETE = un mes cifrado con la contraseña; se guarda o reemplaza ese mes.
  - platon/remu-semilla.json (sellado con la llave pública): datos iniciales; se agregan solo si faltan.
  - accion remu con un "estado" (la planilla actual: trabajadores + asistencia, como la página de
    Remuneraciones): se guarda en datos["estado"]. En la copia pública los RUT van tapados
    (09.338.•••-•) y con una huella (ruth) para reconocer a cada trabajador; los RUT completos
    quedan solo en la copia cifrada y se recuperan por esa huella al guardar.
"""
import hashlib
import unicodedata
import json
import os
import re
import sys
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "correo"))
import cripto  # noqa: E402

from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey  # noqa: E402

FECHA = re.compile(r"^\d{4}-\d{2}-\d{2}$")
MES = re.compile(r"^\d{4}-\d{2}$")
SEMILLA_REMU = Path(__file__).resolve().parent / "remu-semilla.json"
# Liquidaciones de la contadora (selladas con la llave pública). Se agregan a la planilla solo si ese mes
# todavía no tiene liquidaciones, así no pisan lo que se haya editado en la página.
LIQ_REMU = Path(__file__).resolve().parent / "remu-liquidaciones.json"
# Liquidaciones que faltaban en un mes ya cargado (se agregan solo las personas que no están; una sola vez).
LIQ_EXTRA = Path(__file__).resolve().parent / "remu-liquidaciones-extra.json"
# Datos bancarios para Transferencias (TEF), sellados con la llave pública; se cargan una sola vez.
BANCOS_REMU = Path(__file__).resolve().parent / "remu-bancos.json"


def env(n):
    return (os.environ.get(n) or "").strip()


def llave_importar(clave):
    """Llave para recibir datos sellados (migraciones). Solo se publica la parte pública."""
    return X25519PrivateKey.from_private_bytes(cripto._llave(clave, b"platon-horarios-v1"))


def semana_valida(s):
    if not isinstance(s, dict) or not FECHA.match(str(s.get("desde", ""))) or not FECHA.match(str(s.get("hasta", ""))):
        raise ValueError("La semana no tiene fechas válidas.")
    if not isinstance(s.get("trabajadores"), list) or not s["trabajadores"]:
        raise ValueError("La semana no tiene trabajadores.")
    return s


def mes_valido(m):
    if not isinstance(m, dict) or not MES.match(str(m.get("mes", ""))):
        raise ValueError("El mes no tiene una fecha válida.")
    if not isinstance(m.get("filas"), list):
        raise ValueError("El mes no tiene trabajadores.")
    return m


def norm_rut(r):
    return re.sub(r"[^0-9K]", "", str(r or "").upper())


def huella(r):
    n = norm_rut(r)
    return hashlib.sha256(n.encode()).hexdigest()[:16] if n else ""


def tapar(r):
    r = str(r or "")
    return r[:6] + re.sub(r"[0-9kK]", "•", r[6:]) if r else r


def clave_nombre(s):
    """Igual que sinTildes() de la página: mayúsculas, sin tildes, solo letras y espacios."""
    s = unicodedata.normalize("NFD", str(s or "").upper())
    s = "".join(c for c in s if unicodedata.category(c) != "Mn")
    return re.sub(r"\s+", " ", re.sub(r"[^A-Z ]", " ", s)).strip()


def estado_valido(e):
    if not isinstance(e, dict) or not isinstance(e.get("trabajadores"), list):
        raise ValueError("La planilla no tiene trabajadores.")
    return e


def restaurar(nuevo, viejo):
    """Los RUT tapados que vienen de la página se reemplazan por los completos guardados."""
    viejo = viejo or {}
    por_huella = {huella(t.get("rut")): t.get("rut") for t in viejo.get("trabajadores", []) if t.get("rut")}
    for t in nuevo["trabajadores"]:
        if "•" in str(t.get("rut", "")) and t.get("ruth") in por_huella:
            t["rut"] = por_huella[t["ruth"]]
        t.pop("ruth", None)
    a, va = nuevo.get("asistencia") or {}, viejo.get("asistencia") or {}
    if a.get("tapada") and va and a.get("archivo") == va.get("archivo") and a.get("cargado") == va.get("cargado"):
        nuevo["asistencia"] = va   # misma asistencia: se mantiene la guardada (con RUT completos)
    if (nuevo.get("tef") or {}).get("tapado"):
        # La página no abrió las transferencias (datos bancarios): se mantienen las guardadas.
        if viejo.get("tef"):
            nuevo["tef"] = viejo["tef"]
        else:
            nuevo.pop("tef", None)
    return nuevo


def publico_estado(e):
    if not e:
        return None
    e = json.loads(json.dumps(e))
    for t in e.get("trabajadores", []):
        t["ruth"] = huella(t.get("rut"))
        t["rut"] = tapar(t.get("rut"))
    a = e.get("asistencia")
    if a and isinstance(a.get("filas"), list):
        ini = int(a.get("hdr") or 0) + 2
        for i, f in enumerate(a["filas"]):
            if i >= ini and isinstance(f, list) and len(f) > 1:
                f[1] = tapar(f[1])
        a["tapada"] = True
    if e.get("tef"):
        e["tef"] = {"tapado": True}   # datos bancarios: solo en la copia cifrada
    return e


def remuneraciones(carpeta, clave, accion):
    archivo = carpeta / "remuneraciones.json"
    datos = cripto.descifrar(json.loads(archivo.read_text())["caja"], clave) if archivo.exists() else {"meses": {}}
    meses = datos.setdefault("meses", {})
    cambio = not archivo.exists()
    if accion == "remu":
        obj = cripto.descifrar(json.loads(env("PAQUETE")), clave)
        if isinstance(obj, dict) and "trabajadores" in obj:
            datos["estado"] = restaurar(estado_valido(obj), datos.get("estado"))
            print(f"Remuneraciones guardadas ({len(obj['trabajadores'])} trabajadores).")
        else:
            m = mes_valido(obj)
            meses[m["mes"]] = m
            print(f"Remuneraciones {m['mes']} guardadas ({len(m['filas'])} trabajadores).")
        cambio = True
    semilla = {}
    if SEMILLA_REMU.exists():
        try:
            semilla = cripto.abrir_sello(json.loads(SEMILLA_REMU.read_text()), llave_importar(clave))
        except Exception as e:  # una semilla mala no debe impedir guardar horarios
            print(f"No pude abrir {SEMILLA_REMU.name}: {type(e).__name__}")
    if semilla.get("estado") and not datos.get("estado"):
        datos["estado"] = estado_valido(semilla["estado"])
        cambio = True
        print("Remuneraciones: planilla inicial importada.")
    for m in semilla.get("meses", []):
        m = mes_valido(m)
        if m["mes"] not in meses:
            meses[m["mes"]] = m
            cambio = True
            print(f"Remuneraciones {m['mes']} importadas.")
    if LIQ_REMU.exists() and datos.get("estado"):
        try:
            liq = cripto.abrir_sello(json.loads(LIQ_REMU.read_text()), llave_importar(clave))
        except Exception as e:
            liq = {}
            print(f"No pude abrir {LIQ_REMU.name}: {type(e).__name__}")
        dest = datos["estado"].setdefault("liquidaciones", {})
        for mes, filas in (liq.get("liquidaciones") or {}).items():
            if isinstance(filas, list) and filas and not dest.get(mes):
                dest[mes] = filas
                cambio = True
                print(f"Liquidaciones de {mes} importadas ({len(filas)} trabajadores).")
    if LIQ_EXTRA.exists() and datos.get("estado"):
        try:
            extra = cripto.abrir_sello(json.loads(LIQ_EXTRA.read_text()), llave_importar(clave))
        except Exception as e:
            extra = {}
            print(f"No pude abrir {LIQ_EXTRA.name}: {type(e).__name__}")
        marca = hashlib.sha256(json.dumps(extra, sort_keys=True).encode()).hexdigest()[:16] if extra else ""
        if marca and datos["estado"].get("liq_extra_importadas") != marca:
            dest = datos["estado"].setdefault("liquidaciones", {})
            for mes, filas in (extra.get("liquidaciones") or {}).items():
                actuales = dest.setdefault(mes, [])
                hay = {clave_nombre(f.get("nombre")) for f in actuales}
                nuevas = [f for f in filas if clave_nombre(f.get("nombre")) not in hay]
                actuales.extend(nuevas)
                if nuevas:
                    print(f"Liquidaciones de {mes}: {len(nuevas)} personas agregadas.")
            datos["estado"]["liq_extra_importadas"] = marca
            cambio = True
    if BANCOS_REMU.exists() and datos.get("estado"):
        try:
            ban = cripto.abrir_sello(json.loads(BANCOS_REMU.read_text()), llave_importar(clave))
        except Exception as e:
            ban = {}
            print(f"No pude abrir {BANCOS_REMU.name}: {type(e).__name__}")
        marca = hashlib.sha256(json.dumps(ban, sort_keys=True).encode()).hexdigest()[:16] if ban else ""
        tef = datos["estado"].setdefault("tef", {"personas": [], "meses": {}})
        if marca and tef.get("bancos_importados") != marca:
            personas = tef.setdefault("personas", [])
            for nueva in ban.get("personas", []):
                k = clave_nombre(nueva.get("nombre"))
                p = next((x for x in personas if x.get("trab") == k or clave_nombre(x.get("nombre")) == k), None)
                if p is None:
                    p = {"id": "p" + hashlib.sha256(k.encode()).hexdigest()[:10]}   # la página lo enlaza al trabajador por nombre
                    personas.append(p)
                for campo in ("nombre", "rut", "banco", "tipo", "cuenta", "email"):
                    if nueva.get(campo) and not p.get(campo):   # solo completa lo que falta
                        p[campo] = nueva[campo]
            tef["bancos_importados"] = marca
            cambio = True
            print(f"Transferencias: datos bancarios de {len(ban.get('personas', []))} personas importados.")
    publico = carpeta / "remuneraciones-publico.json"
    if cambio:
        actualizado = datetime.now(timezone.utc).isoformat(timespec="seconds")
        archivo.write_text(json.dumps({"actualizado": actualizado, "caja": cripto.cifrar(datos, clave)}))
    if cambio or not publico.exists():
        # Copia sin cifrar para VER sin contraseña (decisión del dueño, como en horarios). Guardar sí la pide.
        actualizado = json.loads(archivo.read_text())["actualizado"]
        publico.write_text(json.dumps({"meses": meses, "estado": publico_estado(datos.get("estado")),
                                       "actualizado": actualizado}, ensure_ascii=False))
    print(f"Remuneraciones: {len(meses)} meses guardados.")


def main():
    carpeta, accion = Path(sys.argv[1]), sys.argv[2]
    clave = env("CORREO_CLAVE")
    if not clave:
        sys.exit("Falta el secreto CORREO_CLAVE.")
    archivo = carpeta / "horarios.json"
    datos = cripto.descifrar(json.loads(archivo.read_text()), clave) if archivo.exists() else {"semanas": {}}
    semanas = datos.setdefault("semanas", {})

    if accion == "guardar":
        s = semana_valida(cripto.descifrar(json.loads(env("PAQUETE")), clave))
        semanas[s["desde"]] = s
        print(f"Semana {s['desde']} guardada ({len(s['trabajadores'])} trabajadores).")
    elif accion == "borrar":
        sem = env("SEMANA")
        if not FECHA.match(sem):
            sys.exit("Semana inválida.")
        print(f"Semana {sem} borrada." if semanas.pop(sem, None) else f"La semana {sem} no existía.")
    elif accion == "importar":
        paquete = cripto.abrir_sello(json.loads(env("PAQUETE")), llave_importar(clave))
        for s in paquete.get("semanas", []):
            s = semana_valida(s)
            if s["desde"] not in semanas:
                semanas[s["desde"]] = s
                print(f"Semana {s['desde']} importada.")
    elif accion not in ("iniciar", "remu"):
        sys.exit(f"Acción desconocida: {accion}")

    # La página usa esta llave (dentro de los datos cifrados) para pedir guardar/borrar semanas.
    datos["_envio"] = {"token": env("GH_TOKEN_ENVIO"), "repo": env("GITHUB_REPOSITORY") or "nicolasanavalon/sii-dte"}
    datos["actualizado"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
    archivo.write_text(json.dumps(cripto.cifrar(datos, clave)))
    # Copia sin cifrar para VER los horarios sin contraseña (decisión del dueño: los horarios son visibles
    # para quien tenga el link). La llave para guardar (_envio) queda solo en horarios.json, cifrada.
    (carpeta / "publico.json").write_text(json.dumps(
        {"semanas": semanas, "actualizado": datos["actualizado"]}, ensure_ascii=False))
    (carpeta / "llave.json").write_text(json.dumps({"publica": cripto.llave_publica_b64(llave_importar(clave))}))
    print(f"Horarios: {len(semanas)} semanas guardadas.")
    remuneraciones(carpeta, clave, accion)


if __name__ == "__main__":
    main()
