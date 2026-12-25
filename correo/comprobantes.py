"""Comprobantes de transferencia del Banco de Chile -> PDF en OneDrive.

El Banco de Chile manda un correo "Comprobante de Transferencia" por cada pago (el Mensaje trae el N° de factura).
Aquí cada uno se convierte en un PDF (con el mismo aspecto que el correo) y se sube a OneDrive:

    Anasep 2/Comprobantes/<RUT beneficiario>_<N° factura>.pdf        ej.  76934499-3_7917.pdf

El panel de DTE lee esa carpeta y pone un "Ver" en la columna Comprobante de la factura que calza por RUT + folio.
"""
import re

BASE_COMP = "Anasep 2/Comprobantes"
REMITENTE = "serviciodetransferencias@bancochile.cl"


def es_comprobante(m):
    """Correo recibido del servicio de transferencias del banco que trae un comprobante."""
    if m.get("enviado") or (m.get("de") or "").strip().lower() != REMITENTE:
        return False
    t = (m.get("asunto") or "") + " " + (m.get("texto") or "") + " " + (m.get("vista_previa") or "")
    return bool(re.search(r"comprobante de transferencia|transferencias? de fondos|pago factura", t, re.I))


def _valor(texto, etiqueta):
    """Texto que sigue a una etiqueta del comprobante (misma línea o la siguiente)."""
    m = re.search(etiqueta + r"\s*[:\-]?\s*([^\n\r]{1,80})", texto, re.I)
    if not m:
        return ""
    v = m.group(1).strip()
    return v


def rut_norm(r):
    """76.934.499-3 -> 76934499-3"""
    r = re.sub(r"[^0-9Kk]", "", str(r or "")).upper()
    return (r[:-1] + "-" + r[-1]) if len(r) >= 2 else ""


def datos(texto):
    """Del texto del comprobante: RUT del beneficiario y N° de factura(s) del Mensaje."""
    texto = re.sub(r"[ \t\xa0]+", " ", texto or "")
    rut = rut_norm(_valor(texto, r"RUT\s+Beneficiario"))
    msg = _valor(texto, r"\bMensaje")
    folios = []
    for f in re.findall(r"\d{3,}", msg):
        f = f.lstrip("0") or f
        if f not in folios:
            folios.append(f)
    return {"rut": rut, "folios": folios, "mensaje": msg}


def nombres(d):
    """Un archivo por cada folio del Mensaje (casi siempre es uno)."""
    if not d["rut"] or not d["folios"]:
        return []
    return [f"{d['rut']}_{f}.pdf" for f in d["folios"]]


def _envolver(html, texto):
    cuerpo = html or "<pre style='font:14px sans-serif;white-space:pre-wrap'>%s</pre>" % (
        (texto or "").replace("&", "&amp;").replace("<", "&lt;"))
    return ("<!doctype html><html><head><meta charset='utf-8'><style>@page{size:A4;margin:12mm}"
            "body{margin:0;font-family:Arial,Helvetica,sans-serif}</style></head><body>%s</body></html>" % cuerpo)


def a_pdf(html, texto=""):
    """Dibuja el correo tal cual se ve y lo guarda como PDF (Chromium sin JavaScript; de internet solo baja las imágenes)."""
    from playwright.sync_api import sync_playwright
    with sync_playwright() as p:
        nav = p.chromium.launch()
        try:
            ctx = nav.new_context(java_script_enabled=False)
            # Solo se dejan pasar IMÁGENES (logo del banco, íconos); nada de scripts, estilos externos ni páginas.
            ctx.route("**/*", lambda ruta: ruta.continue_() if ruta.request.url.startswith(("data:", "about:")) or (
                ruta.request.resource_type == "image" and ruta.request.url.startswith("https://")) else ruta.abort())
            pag = ctx.new_page()
            pag.set_content(_envolver(html, texto), wait_until="load", timeout=45000)
            return pag.pdf(format="A4", print_background=True, margin={"top": "12mm", "bottom": "12mm", "left": "12mm", "right": "12mm"})
        finally:
            nav.close()
