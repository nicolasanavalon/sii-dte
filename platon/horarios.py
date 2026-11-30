"""Guarda los horarios (turnos) de Platón cifrados con la contraseña de siempre (CORREO_CLAVE).

Los datos viven en la rama `platon-datos`:
  - publico.json: los horarios sin cifrar, para verlos en la app sin contraseña.
  - horarios.json: lo mismo + la llave para pedir cambios (_envio), cifrado (AES-GCM + PBKDF2).
La página platon/horarios.html lee publico.json; para guardar o borrar una semana pide la
contraseña (una vez por dispositivo), descifra horarios.json para obtener la llave y lanza este workflow.

Uso (lo corre .github/workflows/platon_horarios.yml):
  python platon/horarios.py <carpeta-de-datos> <accion>
  accion = iniciar | guardar | borrar | importar
  Entradas por variables de entorno: CORREO_CLAVE, GH_TOKEN_ENVIO, GITHUB_REPOSITORY,
  PAQUETE (guardar: semana cifrada con la contraseña; importar: sellada con la llave pública),
  SEMANA (borrar: fecha AAAA-MM-DD de inicio de la semana).
"""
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
    elif accion != "iniciar":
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


if __name__ == "__main__":
    main()
