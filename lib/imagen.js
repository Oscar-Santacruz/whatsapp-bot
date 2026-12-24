// Lleva un JPEG a las medidas que acepta Jev (280 a 1568 px por lado). WhatsApp manda las fotos con el lado largo en
// 1600: sin esto casi ninguna entraría. Corre solo dentro del proceso aparte de lib/documentos-proceso.js: decodificar
// bloquea y el archivo lo manda cualquiera.

import jpeg from 'jpeg-js'

const LADO_MIN = 280
const LADO_MAX = 1568
/** Las fotos normales de WhatsApp llegan a 2,6 MP. Una en HD no entra en la memoria del proceso: mejor un "es muy grande". */
const MAX_MP = 3

export class ImagenIlegible extends Error {}

/** Ancho y alto finales, o tira si ni achicada entra. */
function medidas(ancho, alto) {
    const escala = Math.min(1, LADO_MAX / Math.max(ancho, alto))
    const [w, h] = [Math.round(ancho * escala), Math.round(alto * escala)]
    if (Math.min(w, h) < LADO_MIN) throw new ImagenIlegible(`mide ${ancho} x ${alto}: es muy chica o muy angosta`)
    return [w, h]
}

/** El JPEG, tal cual si ya entra o achicado. Cada píxel nuevo es el promedio de los que cubre: el texto chico sigue legible. */
export function paraJev(buf) {
    let img
    try {
        img = jpeg.decode(buf, { useTArray: true, formatAsRGBA: false, maxResolutionInMP: MAX_MP, maxMemoryUsageInMB: 120 })
    } catch (e) {
        throw new ImagenIlegible(/limit|exceeded/i.test(e?.message ?? '') ? 'es muy grande' : 'no es un JPEG que se pueda leer')
    }
    const { width, height, data } = img
    const [w, h] = medidas(width, height)
    if (w === width && h === height) return buf
    const salida = Buffer.alloc(w * h * 4)
    const [px, py] = [width / w, height / h]
    for (let y = 0; y < h; y++) {
        const [y0, y1] = [y * py, Math.min(height, (y + 1) * py)]
        for (let x = 0; x < w; x++) {
            const [x0, x1] = [x * px, Math.min(width, (x + 1) * px)]
            let r = 0, g = 0, b = 0, peso = 0
            for (let j = Math.floor(y0); j < y1; j++) {
                const pj = Math.min(y1, j + 1) - Math.max(y0, j)
                for (let i = Math.floor(x0); i < x1; i++) {
                    const p = pj * (Math.min(x1, i + 1) - Math.max(x0, i))
                    const o = (j * width + i) * 3
                    r += data[o] * p
                    g += data[o + 1] * p
                    b += data[o + 2] * p
                    peso += p
                }
            }
            const d = (y * w + x) * 4
            salida[d] = r / peso
            salida[d + 1] = g / peso
            salida[d + 2] = b / peso
            salida[d + 3] = 255
        }
    }
    return jpeg.encode({ data: salida, width: w, height: h }, 85).data
}
