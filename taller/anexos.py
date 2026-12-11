"""Copias livianas (JPG) de los anexos de las OT de la app del taller Gary, igual que las facturas de Platón.

Lee el documento del taller, y para cada anexo (Excel, Word, PDF o foto) que aún no tiene copia la convierte en
imágenes JPG livianas y las deja en la carpeta ANEXOS_DIR (copia local de la rama `taller-anexos`).
indice.json: {id_del_anexo: [archivo-1.jpg, ...]}. La app del taller muestra esas imágenes al abrir el anexo.
Decisión del dueño: las copias son públicas (igual que las facturas de Platón).
"""
import base64, hashlib, io, json, os, shutil, subprocess, sys, tempfile, urllib.request

TALLER_URL = "https://script.google.com/macros/s/AKfycbwAACl5LecQlRplOQqxINxjcPsoppWspspEyBN3xmsr2o7lrzMFhc6-1m-qydVLUrgP/exec"
TIPOS = {"excel", "word", "pdf", "imagen"}
ANCHO = 1600            # px del ancho de cada imagen
MAX_PAGINAS = 8


def bajar(url, tope=120):
    req = urllib.request.Request(url, headers={"User-Agent": "taller-anexos"})
    return urllib.request.urlopen(req, timeout=tope).read()


def datos_anexo(a):
    du = a.get("dataUrl") or ""
    if not du and a.get("driveFileId"):
        j = json.loads(bajar(TALLER_URL + "?anexoFile=" + urllib.request.quote(a["driveFileId"])))
        if not j.get("ok"):
            raise RuntimeError(j.get("error") or "no se pudo traer")
        du = j.get("dataUrl") or ""
    if "," not in du:
        raise RuntimeError("sin datos")
    return base64.b64decode(du.split(",", 1)[1])


def office():
    """LibreOffice (para Excel y Word). Si no está, lo instala (solo pasa en el servidor de GitHub)."""
    if shutil.which("soffice"):
        return "soffice"
    print("Instalando LibreOffice…", flush=True)
    subprocess.run("sudo apt-get update -qq && sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "
                   "libreoffice-calc-nogui libreoffice-writer-nogui fonts-crosextra-carlito fonts-crosextra-caladea "
                   "fonts-liberation >/dev/null", shell=True, check=True)
    return "soffice"


def a_pdf(datos, ext, tipo):
    with tempfile.TemporaryDirectory() as d:
        ent = os.path.join(d, "anexo" + ext)
        open(ent, "wb").write(datos)
        # Planillas: cada hoja en UNA sola página (se ve como en Excel, sin cortes).
        filtro = 'pdf:calc_pdf_Export:{"SinglePageSheets":{"type":"boolean","value":"true"}}' if tipo == "excel" else "pdf"
        subprocess.run([office(), "--headless", "--convert-to", filtro, "--outdir", d, ent],
                       check=True, timeout=180, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        return open(os.path.join(d, "anexo.pdf"), "rb").read()


def a_jpgs(datos, nombre, tipo, base, carpeta):
    from PIL import Image, ImageOps
    import pypdfium2 as pdfium
    ext = os.path.splitext(nombre or "")[1].lower()
    paginas = []
    if tipo in ("excel", "word") or ext in (".xlsx", ".xls", ".xlsm", ".docx", ".doc", ".ods", ".odt"):
        datos, ext = a_pdf(datos, ext or (".xlsx" if tipo == "excel" else ".docx"), tipo), ".pdf"
    if ext == ".pdf" or datos[:4] == b"%PDF":
        pdf = pdfium.PdfDocument(datos)
        for i in range(min(len(pdf), MAX_PAGINAS)):
            pag = pdf[i]
            esc = min(ANCHO / max(pag.get_width(), 1), 4000 / max(pag.get_height(), 1), 4)
            paginas.append(pag.render(scale=esc).to_pil())
    else:
        paginas.append(ImageOps.exif_transpose(Image.open(io.BytesIO(datos))))
    nombres = []
    for i, im in enumerate(paginas):
        if im.mode in ("RGBA", "LA", "P"):
            fondo = Image.new("RGB", im.size, "white"); im = im.convert("RGBA"); fondo.paste(im, mask=im.split()[-1]); im = fondo
        im = im.convert("RGB")
        im.thumbnail((ANCHO, 4000))
        n = f"{base}-{i + 1}.jpg"
        im.save(os.path.join(carpeta, n), "JPEG", quality=80, optimize=True, progressive=True)
        nombres.append(n)
    return nombres


def main():
    carpeta = os.environ.get("ANEXOS_DIR", "").strip() or sys.exit("Falta ANEXOS_DIR")
    maximo = int(os.environ.get("ANEXOS_MAX", "250"))
    ruta_idx = os.path.join(carpeta, "indice.json")
    try:
        indice = json.load(open(ruta_idx, encoding="utf-8"))
    except Exception:
        indice = {}
    doc = json.loads(bajar(TALLER_URL + "?t=" + str(os.getpid())))
    vivos, nuevas, fallas = set(), 0, 0
    for ot, lista in (doc.get("anexosOT") or {}).items():
        for a in lista or []:
            aid = str(a.get("id") or "")
            if not aid or a.get("tipo") not in TIPOS:
                continue
            vivos.add(aid)
            if aid in indice or nuevas >= maximo:
                continue
            try:
                base = hashlib.sha256((aid + "|" + str(a.get("driveFileId") or "")).encode()).hexdigest()[:20]
                indice[aid] = a_jpgs(datos_anexo(a), a.get("nombre") or "", a.get("tipo"), base, carpeta)
                nuevas += 1
                print(f"OT {ot}: {a.get('nombre')} → {len(indice[aid])} imagen(es)", flush=True)
            except Exception as e:
                fallas += 1
                print(f"OT {ot}: no pude copiar {a.get('nombre')}: {e}", file=sys.stderr, flush=True)
    # Anexos que ya no existen en el taller: se borran sus copias.
    for aid in [k for k in indice if k not in vivos]:
        for n in indice.pop(aid):
            try:
                os.remove(os.path.join(carpeta, n))
            except OSError:
                pass
    json.dump(indice, open(ruta_idx, "w", encoding="utf-8"), ensure_ascii=False)
    print(f"Anexos: {nuevas} copias nuevas, {fallas} con problemas, {len(indice)} en total.")


if __name__ == "__main__":
    main()
