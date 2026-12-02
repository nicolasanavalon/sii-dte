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
  - platon/remu-semilla.json (sellado con la llave pública): meses iniciales; se agregan solo si faltan.
  - accion remu_archivo: PAQUETE = una parte del Excel de asistencia, sin cifrar (se publica igual):
    {"mes", "nombre", "parte", "total", "b64"}. Con todas las partes queda asistencia/<mes>/original.<ext>
    e indice.json (si es .xls, la marca "pendiente": platon/asistencia_vista.py lo pasa a .xlsx).
"""
import base64
import json
import os
import re
import sys
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "correo"))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import cripto  # noqa: E402

from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey  # noqa: E402

FECHA = re.compile(r"^\d{4}-\d{2}-\d{2}$")
MES = re.compile(r"^\d{4}-\d{2}$")
SEMILLA_REMU = Path(__file__).resolve().parent / "remu-semilla.json"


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


def remuneraciones(carpeta, clave, accion):
    archivo = carpeta / "remuneraciones.json"
    datos = cripto.descifrar(json.loads(archivo.read_text())["caja"], clave) if archivo.exists() else {"meses": {}}
    meses = datos.setdefault("meses", {})
    cambio = not archivo.exists()
    if accion == "remu":
        m = mes_valido(cripto.descifrar(json.loads(env("PAQUETE")), clave))
        meses[m["mes"]] = m
        cambio = True
        print(f"Remuneraciones {m['mes']} guardadas ({len(m['filas'])} trabajadores).")
    semilla = []
    if SEMILLA_REMU.exists():
        try:
            semilla = cripto.abrir_sello(json.loads(SEMILLA_REMU.read_text()), llave_importar(clave)).get("meses", [])
        except Exception as e:  # una semilla mala no debe impedir guardar horarios
            print(f"No pude abrir {SEMILLA_REMU.name}: {type(e).__name__}")
    for m in semilla:
        m = mes_valido(m)
        if m["mes"] not in meses:
            meses[m["mes"]] = m
            cambio = True
            print(f"Remuneraciones {m['mes']} importadas.")
    publico = carpeta / "remuneraciones-publico.json"
    if cambio:
        actualizado = datetime.now(timezone.utc).isoformat(timespec="seconds")
        archivo.write_text(json.dumps({"actualizado": actualizado, "caja": cripto.cifrar(datos, clave)}))
    if cambio or not publico.exists():
        # Copia sin cifrar para VER sin contraseña (decisión del dueño, como en horarios). Guardar sí la pide.
        actualizado = json.loads(archivo.read_text())["actualizado"]
        publico.write_text(json.dumps({"meses": meses, "actualizado": actualizado}, ensure_ascii=False))
    print(f"Remuneraciones: {len(meses)} meses guardados.")


EXT_ASIS = {".xlsx", ".xls", ".xlsm"}


def remu_archivo(carpeta):
    """Guarda una parte del Excel de asistencia; con la última, arma el archivo."""
    p = json.loads(env("PAQUETE"))
    mes, nombre = str(p.get("mes", "")), str(p.get("nombre", ""))[:120]
    parte, total = int(p.get("parte", 0)), int(p.get("total", 0))
    ext = Path(nombre).suffix.lower()
    if not MES.match(mes) or ext not in EXT_ASIS or not (1 <= parte <= total <= 12):
        sys.exit("Parte de asistencia inválida.")
    datos = base64.b64decode(str(p.get("b64", "")), validate=True)
    destino = carpeta / "asistencia" / mes
    destino.mkdir(parents=True, exist_ok=True)
    if parte == 1:   # archivo nuevo: se borra lo anterior de ese mes
        for viejo in destino.iterdir():
            viejo.unlink()
    (destino / f"parte-{parte}-de-{total}.bin").write_bytes(datos)
    partes = [destino / f"parte-{i}-de-{total}.bin" for i in range(1, total + 1)]
    print(f"Asistencia {mes}: parte {parte} de {total}.")
    if all(x.exists() for x in partes):
        (destino / f"original{ext}").write_bytes(b"".join(x.read_bytes() for x in partes))
        for x in partes:
            x.unlink()
        if ext == ".xlsx":   # el visor de la app lo abre tal cual
            from asistencia_vista import indice
            indice(destino, nombre, f"original{ext}", f"original{ext}")
        else:                # .xls / .xlsm: asistencia_vista.py lo pasa a .xlsx
            (destino / "pendiente").write_text(json.dumps({"nombre": nombre}, ensure_ascii=False))
        print(f"Asistencia {mes}: archivo completo ({nombre}).")


def main():
    carpeta, accion = Path(sys.argv[1]), sys.argv[2]
    if accion == "remu_archivo":
        return remu_archivo(carpeta)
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
