"""Prueba (una vez): cómo poner una imagen DENTRO del texto de un correo enviado por la API de Zoho.
Manda 3 correos de la casilla Gary a sí misma, cada uno armado de una forma distinta. No imprime direcciones."""
import struct
import zlib

import cripto  # noqa: F401  (mismo entorno que enviar.py)
import sync
from zoho import Zoho


def png(ancho, alto, rgb):
    fila = b"\x00" + bytes(rgb) * ancho
    crudo = fila * alto
    def trozo(t, d):
        return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xffffffff)
    return (b"\x89PNG\r\n\x1a\n" + trozo(b"IHDR", struct.pack(">IIBBBBB", ancho, alto, 8, 2, 0, 0, 0))
            + trozo(b"IDAT", zlib.compress(crudo)) + trozo(b"IEND", b""))


clave = sync.env("CORREO_CLAVE")
for nombre, cid, sec, rt in sync.conexiones(clave):
    if nombre != "taller":
        continue
    z = Zoho(cid, sec, rt)
    acc_id, _, yo = z.cuentas()[0]
    base = z.base.rsplit("/api", 1)[0]
    colores = [(220, 40, 40), (40, 140, 60), (40, 80, 200)]
    for k, color in enumerate(colores, 1):
        up = z.subir_adjunto(acc_id, f"prueba{k}.png", png(300, 120, color), en_linea=True)
        print(f"Prueba {k}: la subida en línea devolvió los campos {sorted(k_ for k_, v in up.items() if v)}")
        item = {x: up[x] for x in ("storeName", "attachmentPath", "attachmentName")}
        if k == 1:      # A: dirección completa de la imagen, sin lista de adjuntos
            src, adj = base + str(up.get("url") or ""), []
        elif k == 2:    # B: dirección tal como la entrega Zoho + la imagen en la lista de adjuntos
            src, adj = str(up.get("url") or ""), [item]
        else:           # C: cid con el nombre del archivo + la imagen en la lista de adjuntos
            src, adj = "cid:" + str(up.get("attachmentName") or ""), [item]
        html = (f"<div>Prueba {k} de imagen dentro del texto. Arriba de la imagen.</div>"
                f'<img src="{src}" width="300" alt="prueba {k}"><div>Abajo de la imagen.</div>')
        try:
            z.enviar_nuevo(acc_id, yo, [yo], [], f"Prueba imagen {k} (puedes borrarlo)", html, adj, "html")
            print(f"Prueba {k}: enviada.")
        except Exception as e:
            print(f"Prueba {k}: Zoho la rechazó: {str(e)[:300]}")
