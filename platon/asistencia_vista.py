"""Arma la vista del archivo de asistencia de Remuneraciones (tal como se ve en Excel).

La página platon/remuneraciones.html sube el Excel original por partes (horarios.py, accion
remu_archivo). Cuando están todas, horarios.py deja el archivo en
  <datos>/asistencia/<AAAA-MM>/original.<ext>  y una marca  pendiente
Este script, para cada mes pendiente:
  1. ajusta cada hoja para que quepa a lo ancho de la página (horizontal, sin cortar columnas),
  2. la convierte a PDF con LibreOffice (respeta colores, bordes y formato),
  3. pasa cada página a imagen (p1.png, p2.png, …) y escribe indice.json.

Uso: python platon/asistencia_vista.py <carpeta-de-datos>
"""
import json
import shutil
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path

import pypdfium2 as pdfium

MAX_PAGINAS = 12
ANCHO_PX = 2200


def soffice():
    return shutil.which("soffice") or shutil.which("libreoffice") or "soffice"


def convertir(origen: Path, formato: str, destino: Path) -> Path:
    subprocess.run([soffice(), "--headless", "--norestore", "--convert-to", formato, "--outdir", str(destino), str(origen)],
                   check=True, capture_output=True, timeout=180)
    salida = destino / (origen.stem + "." + formato.split(":")[0])
    if not salida.exists():
        raise RuntimeError(f"LibreOffice no produjo {salida.name}")
    return salida


def ajustar_ancho(xlsx: Path) -> None:
    """Cada hoja: horizontal y 1 página de ancho (las filas siguen en las páginas que hagan falta)."""
    from openpyxl import load_workbook
    try:
        wb = load_workbook(xlsx)
    except Exception as e:  # si openpyxl no puede, se convierte tal cual
        print(f"No pude ajustar el ancho ({type(e).__name__}); se convierte tal cual.")
        return
    for ws in wb.worksheets:
        ws.page_setup.orientation = "landscape"
        ws.sheet_properties.pageSetUpPr.fitToPage = True
        ws.page_setup.fitToWidth = 1
        ws.page_setup.fitToHeight = 0
        ws.page_margins.left = ws.page_margins.right = 0.25
        ws.page_margins.top = ws.page_margins.bottom = 0.35
    wb.save(xlsx)


def recortar(img):
    """Quita el margen blanco de la página (deja un borde chico)."""
    from PIL import ImageChops, Image
    caja = ImageChops.difference(img, Image.new("RGB", img.size, (255, 255, 255))).point(lambda v: 255 if v > 12 else 0).getbbox()
    if not caja:
        return img
    m = 24
    return img.crop((max(0, caja[0] - m), max(0, caja[1] - m), min(img.width, caja[2] + m), min(img.height, caja[3] + m)))


def armar(carpeta_mes: Path) -> None:
    originales = sorted(carpeta_mes.glob("original.*"))
    if not originales:
        print(f"{carpeta_mes.name}: falta el archivo original.")
        return
    original = originales[0]
    meta = json.loads((carpeta_mes / "pendiente").read_text() or "{}")
    with tempfile.TemporaryDirectory() as tmp:
        tmp = Path(tmp)
        copia = tmp / ("asistencia" + original.suffix.lower())
        shutil.copy(original, copia)
        if copia.suffix != ".xlsx":                       # .xls / .xlsm → .xlsx para poder ajustar el ancho
            try:
                copia = convertir(copia, "xlsx", tmp / "x")
            except Exception as e:
                print(f"No pude pasar a xlsx ({e}); se convierte el original.")
        if copia.suffix == ".xlsx":
            ajustar_ancho(copia)
        pdf = convertir(copia, "pdf", tmp / "pdf")
        for viejo in carpeta_mes.glob("p*.png"):
            viejo.unlink()
        doc = pdfium.PdfDocument(str(pdf))
        n = min(len(doc), MAX_PAGINAS)
        for i in range(n):
            pagina = doc[i]
            escala = ANCHO_PX / pagina.get_width()
            img = recortar(pagina.render(scale=escala).to_pil().convert("RGB"))
            img.save(carpeta_mes / f"p{i + 1}.png", optimize=True)
        total = len(doc)
        doc.close()
    (carpeta_mes / "indice.json").write_text(json.dumps({
        "mes": carpeta_mes.name, "archivo": meta.get("nombre") or original.name, "original": original.name,
        "paginas": n, "paginas_total": total,
        "actualizado": datetime.now(timezone.utc).isoformat(timespec="seconds")}, ensure_ascii=False))
    (carpeta_mes / "pendiente").unlink()
    print(f"Asistencia {carpeta_mes.name}: {n} página(s).")


def main():
    base = Path(sys.argv[1]) / "asistencia"
    for marca in sorted(base.glob("*/pendiente")):
        try:
            armar(marca.parent)
        except Exception as e:
            print(f"Asistencia {marca.parent.name}: no se pudo armar la vista ({type(e).__name__}: {e}).")


if __name__ == "__main__":
    main()
