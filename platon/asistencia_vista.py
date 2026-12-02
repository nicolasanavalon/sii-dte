"""Deja lista la asistencia de Remuneraciones para verla en la app (visor de Excel en platon/remuneraciones.html).

La página sube el Excel original por partes (horarios.py, accion remu_archivo). Con todas las partes,
horarios.py lo guarda en  <datos>/asistencia/<AAAA-MM>/original.<ext>.
  - Si es .xlsx, el visor lo abre tal cual y horarios.py escribe indice.json de inmediato.
  - Si es .xls o .xlsm, deja la marca "pendiente" y este script lo pasa a vista.xlsx con LibreOffice
    (el visor solo lee .xlsx) y escribe indice.json.

Uso: python platon/asistencia_vista.py <carpeta-de-datos>
"""
import json
import shutil
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path


def indice(carpeta_mes: Path, nombre: str, original: str, vista: str) -> None:
    (carpeta_mes / "indice.json").write_text(json.dumps({
        "mes": carpeta_mes.name, "archivo": nombre, "original": original, "vista": vista,
        "actualizado": datetime.now(timezone.utc).isoformat(timespec="seconds")}, ensure_ascii=False))


def a_xlsx(carpeta_mes: Path) -> None:
    original = sorted(carpeta_mes.glob("original.*"))[0]
    meta = json.loads((carpeta_mes / "pendiente").read_text() or "{}")
    soffice = shutil.which("soffice") or shutil.which("libreoffice") or "soffice"
    with tempfile.TemporaryDirectory() as tmp:
        copia = Path(tmp) / ("asistencia" + original.suffix.lower())
        shutil.copy(original, copia)
        subprocess.run([soffice, "--headless", "--norestore", "--convert-to", "xlsx", "--outdir", str(Path(tmp) / "x"), str(copia)],
                       check=True, capture_output=True, timeout=180)
        shutil.copy(Path(tmp) / "x" / "asistencia.xlsx", carpeta_mes / "vista.xlsx")
    indice(carpeta_mes, meta.get("nombre") or original.name, original.name, "vista.xlsx")
    (carpeta_mes / "pendiente").unlink()
    print(f"Asistencia {carpeta_mes.name}: convertida a vista.xlsx.")


def main():
    for marca in sorted((Path(sys.argv[1]) / "asistencia").glob("*/pendiente")):
        try:
            a_xlsx(marca.parent)
        except Exception as e:
            print(f"Asistencia {marca.parent.name}: no se pudo convertir ({type(e).__name__}: {e}).")


if __name__ == "__main__":
    main()
