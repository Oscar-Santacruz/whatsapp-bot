// MCP de solo lectura: texto de documentos (lib/documentos.js, en el proceso aparte de lib/documentos-proceso.js),
// partes de un texto largo y el archivo original con descargar_adjunto (lib/mcp-adjuntos.js).
//
// Los archivos de test/fixtures/documentos los armaron programas de verdad (LibreOffice, openpyxl,
// python-docx, python-pptx, reportlab). La descarga del CDN de WhatsApp se reemplaza: no se sale a la red.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateRawSync, crc32 } from 'node:zlib'

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'bot-mcp-docs-'))
process.env.MCP_TOKEN = 'token-de-prueba'
process.env.MCP_ORG_IDS = 'personal'
process.env.PRIVATE_ORG_IDS = 'personal'

const { saveMessage } = await import('../lib/store.js')
const { atenderMensaje } = await import('../lib/mcp.js')
const { __setDepsAdjuntosParaTests, PARTE_CHARS, nombreSeguro } = await import('../lib/mcp-adjuntos.js')
const { extraerTextoAislado, LecturaFallida } = await import('../lib/documentos-proceso.js')
const { esFormatoFecha } = await import('../lib/documentos.js')

const fixture = (nombre) => readFileSync(new URL(`./fixtures/documentos/${nombre}`, import.meta.url))
const ahora = Math.floor(Date.now() / 1000)
const CHAT = '595981000001@s.whatsapp.net'

let n = 0
function documento(id, mimetype, fileName, fileLength) {
    saveMessage('personal', {
        key: { remoteJid: CHAT, id, fromMe: false },
        messageTimestamp: ahora - 100 + n++,
        message: { documentMessage: { mimetype, fileName, fileLength: String(fileLength) } },
    })
}

documento('X1', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Facturas por vencer.xlsx', 8565)
documento('X2', 'application/vnd.ms-excel', 'viejo.xls', 7680)
documento('X3', 'text/csv', 'largo.csv', 200000)
documento('X4', 'application/octet-stream', '../../etc/passwd', 100)
documento('X5', 'application/pdf', 'enorme.pdf', 50 * 1024 * 1024)
documento('X6', 'application/zip', 'fotos.zip', 2000)

async function llamar(name, args) {
    const r = await atenderMensaje({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
    return r.result
}
const cabecera = (r) => JSON.parse(r.content[0].text)

/** Zip mínimo con las entradas dadas ({ nombre: Buffer|string }), comprimidas con deflate. */
function zip(entradas) {
    const locales = []
    const central = []
    let offset = 0
    for (const [nombre, contenido] of Object.entries(entradas)) {
        const datos = Buffer.isBuffer(contenido) ? contenido : Buffer.from(contenido)
        const comprimido = deflateRawSync(datos)
        const nom = Buffer.from(nombre)
        const local = Buffer.alloc(30)
        local.writeUInt32LE(0x04034b50, 0)
        local.writeUInt16LE(20, 4)
        local.writeUInt16LE(8, 8)
        local.writeUInt32LE(crc32(datos), 14)
        local.writeUInt32LE(comprimido.length, 18)
        local.writeUInt32LE(datos.length, 22)
        local.writeUInt16LE(nom.length, 26)
        const cd = Buffer.alloc(46)
        cd.writeUInt32LE(0x02014b50, 0)
        cd.writeUInt16LE(20, 4)
        cd.writeUInt16LE(20, 6)
        cd.writeUInt16LE(8, 10)
        cd.writeUInt32LE(crc32(datos), 16)
        cd.writeUInt32LE(comprimido.length, 20)
        cd.writeUInt32LE(datos.length, 24)
        cd.writeUInt16LE(nom.length, 28)
        cd.writeUInt32LE(offset, 42)
        locales.push(local, nom, comprimido)
        central.push(cd, nom)
        offset += local.length + nom.length + comprimido.length
    }
    const dir = Buffer.concat(central)
    const fin = Buffer.alloc(22)
    fin.writeUInt32LE(0x06054b50, 0)
    fin.writeUInt16LE(central.length / 2, 8)
    fin.writeUInt16LE(central.length / 2, 10)
    fin.writeUInt32LE(dir.length, 12)
    fin.writeUInt32LE(offset, 16)
    return Buffer.concat([...locales, dir, fin])
}

test('Excel: cada hoja como CSV, con fechas, decimales, comas entre comillas y hojas ocultas', async () => {
    const r = await extraerTextoAislado(fixture('planilla.xlsx'))
    assert.equal(r.formato, 'Excel')
    assert.deepEqual(r.hojas, [
        { hoja: 'Clientes', filas: 4 },
        { hoja: 'Fletes', filas: 2 },
        { hoja: 'Notas', filas: 1, oculta: true },
    ])
    assert.match(r.texto, /^## Hoja: Clientes \(4 filas con datos\)\nCliente,Producto,Kg,Precio USD\/kg,Total USD,Vence,Pagado\n/)
    assert.match(r.texto, /Agroalianza S\.A\.,Burlanda húmeda,25000,0\.0425,1062\.5,2026-12-30,FALSO/)
    assert.match(r.texto, /"Alcogreen, ""La Colonia""",Briqueta,12000\.5,0\.11,1320\.055,2027-01-05 14:30,VERDADERO/)
    assert.match(r.texto, /Total,,37000\.5,,2382\.555/)
    assert.match(r.texto, /Richard,2026-12-18,1500000/)
    assert.match(r.texto, /## Hoja: Notas \(oculta\)/)
})

test('Excel sin valores calculados guardados: muestra la fórmula', async () => {
    const r = await extraerTextoAislado(fixture('base.xlsx'))
    assert.match(r.texto, /Agroalianza S\.A\.,Burlanda húmeda,25000,0\.0425,=C2\*D2,2026-12-30,FALSO/)
})

test('formatos de fecha de Excel', () => {
    assert.equal(esFormatoFecha('dd/mm/yyyy'), true)
    assert.equal(esFormatoFecha('[$-409]d-mmm-yy;@'), true)
    assert.equal(esFormatoFecha('#,##0.00 "USD"'), false)
    assert.equal(esFormatoFecha('0.00%'), false)
    assert.equal(esFormatoFecha('General'), false)
    assert.equal(esFormatoFecha('[h]:mm'), true)
})

test('OpenDocument: hoja de cálculo, texto y presentación', async () => {
    const ods = await extraerTextoAislado(fixture('planilla.ods'))
    assert.match(ods.texto, /Agroalianza S\.A\.,Burlanda húmeda,25000,0\.0425,1062\.5,2026-12-30,FALSO/)
    assert.match(ods.texto, /2027-01-05 14:30,VERDADERO/)
    const odt = await extraerTextoAislado(fixture('informe.odt'))
    assert.match(odt.texto, /Pago a 30 días, en dólares\.\nProducto \| Kg \| Precio\nBriqueta \| 12\.000 \| USD 0,11\nFirmas: Ñandutí & Cía <ok>/)
    const odp = await extraerTextoAislado(fixture('presentacion.odp'))
    assert.equal(odp.diapositivas, 2)
    assert.match(odp.texto, /### Diapositiva 2\nPróximos pasos\nFacturación electrónica/)
})

test('Word y PowerPoint', async () => {
    const docx = await extraerTextoAislado(fixture('informe.docx'))
    assert.equal(docx.formato, 'Word')
    assert.equal(docx.texto, 'Contrato de suministro\nAgroTrial vende burlanda a Agroalianza. Pago a 30 días, en dólares.\nProducto | Kg | Precio\nBriqueta | 12.000 | USD 0,11\nFirmas: Ñandutí & Cía <ok>')
    const pptx = await extraerTextoAislado(fixture('presentacion.pptx'))
    assert.equal(pptx.diapositivas, 2)
    assert.equal(pptx.texto, '### Diapositiva 1\nVentas diciembre\nBurlanda: 300 toneladas\nBriqueta: 80 toneladas\n\n### Diapositiva 2\nPróximos pasos\nFacturación electrónica')
})

test('PDF con texto por página; uno escaneado avisa que no tiene texto', async () => {
    const pdf = await extraerTextoAislado(fixture('documento.pdf'))
    assert.equal(pdf.paginas, 2)
    assert.equal(pdf.texto, '--- página 1 ---\nFactura 001-001-0000123\nBurlanda humeda: 25.000 kg x USD 0,0425 = USD 1.062,50\n\n--- página 2 ---\nPagina 2: vence el 30/12/2026. Ñandutí')
    const escaneado = await extraerTextoAislado(fixture('escaneado.pdf'))
    assert.equal(escaneado.sinTexto, true)
})

test('lo que no se lee falla con un motivo para mostrar', async () => {
    await assert.rejects(extraerTextoAislado(fixture('planilla.xls')), (e) => e instanceof LecturaFallida && /formato viejo de Office/.test(e.message))
    await assert.rejects(extraerTextoAislado(Buffer.from('hola')), (e) => e instanceof LecturaFallida && /no reconozco el formato/.test(e.message))
    await assert.rejects(extraerTextoAislado(zip({ 'a.txt': 'x' })), /zip que no es un documento/)
    await assert.rejects(extraerTextoAislado(Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(100)])), /PDF está dañado/)
})

test('un zip bomba corta por el tope de lo descomprimido, sin llenar la memoria', async () => {
    const hoja = Buffer.alloc(30 * 1024 * 1024, 0x20)
    const bomba = zip({ 'xl/workbook.xml': '<workbook><sheets><sheet name="A" r:id="rId1"/></sheets></workbook>', 'xl/worksheets/sheet1.xml': hoja })
    assert.ok(bomba.length < 200 * 1024, `el zip pesa ${bomba.length} bytes`)
    await assert.rejects(extraerTextoAislado(bomba), /descomprimido es demasiado grande/)
})

test('un documento que tarda demasiado se corta', async () => {
    await assert.rejects(extraerTextoAislado(fixture('documento.pdf'), { tiempoMs: 1 }), /tardó demasiado/)
    // Y el siguiente se lee igual.
    assert.equal((await extraerTextoAislado(fixture('informe.docx'))).formato, 'Word')
})

test('ver_adjunto: un Excel vuelve con su formato, sus hojas y el texto', async () => {
    const bajadas = []
    __setDepsAdjuntosParaTests({ descargar: async (_m, max) => (bajadas.push(max), fixture('planilla.xlsx')) })
    try {
        const r = await llamar('ver_adjunto', { id: 'X1' })
        assert.equal(r.isError, false)
        const c = cabecera(r)
        assert.equal(c.formato, 'Excel')
        assert.equal(c.nombreArchivo, 'Facturas por vencer.xlsx')
        assert.equal(c.hojas.length, 3)
        assert.equal(c.parte, undefined)
        assert.match(r.content[1].text, /Agroalianza S\.A\./)
        assert.deepEqual(bajadas, [10 * 1024 * 1024])
    } finally {
        __setDepsAdjuntosParaTests()
    }
})

test('ver_adjunto: un xls viejo dice que no se lee y que se puede bajar', async () => {
    __setDepsAdjuntosParaTests({ descargar: async () => fixture('planilla.xls') })
    try {
        const c = cabecera(await llamar('ver_adjunto', { id: 'X2' }))
        assert.match(c.nota, /formato viejo de Office.*descargar_adjunto/)
    } finally {
        __setDepsAdjuntosParaTests()
    }
})

test('ver_adjunto: un texto largo va por partes y la siguiente no vuelve a bajar el archivo', async () => {
    const lineas = Array.from({ length: 4000 }, (_, i) => `fila ${i},${'x'.repeat(40)}`)
    const csv = lineas.join('\n')
    let bajadas = 0
    __setDepsAdjuntosParaTests({ descargar: async () => (bajadas++, Buffer.from(csv)) })
    try {
        const r1 = await llamar('ver_adjunto', { id: 'X3' })
        const c1 = cabecera(r1)
        assert.equal(c1.parte, 1)
        assert.ok(c1.partes >= 5)
        assert.match(c1.nota, /parte 1 de \d+; pedí la siguiente con parte: 2/)
        assert.ok(r1.content[1].text.length <= PARTE_CHARS)
        assert.ok(r1.content[1].text.endsWith('\n'), 'corta en un salto de línea')
        const textos = [r1.content[1].text]
        for (let p = 2; p <= c1.partes; p++) textos.push((await llamar('ver_adjunto', { id: 'X3', parte: p })).content[1].text)
        assert.equal(textos.join(''), csv, 'las partes juntas son el texto entero')
        assert.equal(bajadas, 1)
        const ultima = cabecera(await llamar('ver_adjunto', { id: 'X3', parte: 999 }))
        assert.equal(ultima.parte, c1.partes)
        assert.match(ultima.nota, /última parte/)
    } finally {
        __setDepsAdjuntosParaTests()
    }
})

test('ver_adjunto: un documento de más de 10 MB no se baja para leer', async () => {
    __setDepsAdjuntosParaTests({ descargar: async () => assert.fail('no tiene que bajar nada') })
    try {
        assert.match(cabecera(await llamar('ver_adjunto', { id: 'X5' })).nota, /Pasa de 10 MB.*descargar_adjunto/)
    } finally {
        __setDepsAdjuntosParaTests()
    }
})

test('ver_adjunto: un zip no se baja para leer', async () => {
    __setDepsAdjuntosParaTests({ descargar: async () => assert.fail('no tiene que bajar nada') })
    try {
        assert.match(cabecera(await llamar('ver_adjunto', { id: 'X6' })).nota, /el contenido no se lee para este formato/)
    } finally {
        __setDepsAdjuntosParaTests()
    }
})

test('descargar_adjunto: el archivo original como recurso embebido', async () => {
    const original = fixture('planilla.xlsx')
    __setDepsAdjuntosParaTests({ descargar: async (_m, max) => (assert.equal(max, 16 * 1024 * 1024), original) })
    try {
        const r = await llamar('descargar_adjunto', { id: 'X1', chat: '595981000001' })
        assert.equal(r.isError, false)
        const c = cabecera(r)
        assert.equal(c.nombreArchivo, 'Facturas por vencer.xlsx')
        assert.equal(c.bytes, original.length)
        const { resource } = r.content[1]
        assert.equal(r.content[1].type, 'resource')
        assert.equal(resource.mimeType, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
        assert.equal(resource.uri, 'whatsapp://adjunto/X1/Facturas%20por%20vencer.xlsx')
        assert.ok(Buffer.from(resource.blob, 'base64').equals(original))
    } finally {
        __setDepsAdjuntosParaTests()
    }
})

test('descargar_adjunto: nombre sin carpetas, tope de tamaño y archivo vencido en WhatsApp', async () => {
    assert.equal(nombreSeguro('../../etc/passwd', 'X4', 'text/plain'), '_.._etc_passwd')
    assert.equal(nombreSeguro('', 'ABC123', 'application/pdf'), 'whatsapp-ABC123.pdf')
    __setDepsAdjuntosParaTests({ descargar: async () => assert.fail('no tiene que bajar nada') })
    try {
        const grande = await llamar('descargar_adjunto', { id: 'X5' })
        assert.match(cabecera(grande).nota, /Pasa de 16 MB/)
        assert.equal(grande.content.length, 1)
    } finally {
        __setDepsAdjuntosParaTests()
    }
    __setDepsAdjuntosParaTests({ descargar: async () => { throw new Error('Request failed with status code 410') } })
    try {
        const vencido = await llamar('descargar_adjunto', { id: 'X4' })
        assert.match(cabecera(vencido).nota, /ya no tiene el archivo/)
        assert.equal(vencido.content.length, 1)
    } finally {
        __setDepsAdjuntosParaTests()
    }
    const sinAdjunto = await llamar('descargar_adjunto', { id: 'NO-EXISTE' })
    assert.equal(sinAdjunto.isError, true)
})

test('el lector corre en un proceso aparte: si pasa el tope de memoria se lo mata y el bot sigue', async () => {
    // Con un tope menor a lo que ocupa un proceso de Node recién arrancado, el vigía lo mata enseguida.
    await assert.rejects(extraerTextoAislado(fixture('documento.pdf'), { memoriaMb: 20 }), /demasiado grande para leerlo/)
    assert.equal((await extraerTextoAislado(fixture('documento.pdf'))).paginas, 2)
})

test('con la fila llena, otro documento espera o recibe "probá en un rato"', async () => {
    const pedidos = Array.from({ length: 6 }, () => extraerTextoAislado(fixture('informe.docx')))
    const r = await Promise.allSettled(pedidos)
    assert.ok(r.some((x) => x.status === 'fulfilled'))
    assert.ok(r.some((x) => x.status === 'rejected' && /probá de nuevo en un rato/.test(x.reason.message)))
})

test('OpenDocument con filas repetidas miles de veces corta por el tope de celdas', async () => {
    const celda = '<table:table-cell office:value-type="string"><text:p>A</text:p></table:table-cell>'
    const fila = `<table:table-row table:number-rows-repeated="1000">${celda}</table:table-row>`
    const contenido = `<office:document-content><office:body><office:spreadsheet><table:table table:name="H">${fila.repeat(2000)}</table:table></office:spreadsheet></office:body></office:document-content>`
    const ods = zip({ mimetype: 'application/vnd.oasis.opendocument.spreadsheet', 'content.xml': contenido })
    const r = await extraerTextoAislado(ods)
    assert.equal(r.cortado, true)
    assert.ok(r.hojas[0].filas <= 300_001, `filas: ${r.hojas[0].filas}`)
})

test('Excel: celdas sin referencia, texto fonético, fechas de 1900, orden de hojas por r:id y muchas hojas', async () => {
    const libro = (hojas) =>
        `<workbook xmlns:r="x"><sheets>${hojas.map((h, i) => `<sheet name="${h}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`
    const rels = (n) =>
        `<Relationships>${Array.from({ length: n }, (_, i) => `<Relationship Id="rId${i + 1}" Type="x/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rIdS" Type="x/styles" Target="styles.xml"/></Relationships>`
    const estilos = '<styleSheet><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>'
    const hoja1 =
        '<worksheet><sheetData>' +
        '<row r="1"><c/><c><v>5</v></c><c><v>6</v></c></row>' +
        '<row r="2"><c t="inlineStr"><is><t>x</t><rPh><t>FON</t></rPh></is></c><c s="1"><v>1</v></c><c s="1"><v>59</v></c><c s="1"><v>61</v></c></row>' +
        '</sheetData></worksheet>'
    const r = await extraerTextoAislado(
        zip({ 'xl/workbook.xml': libro(['H']), 'xl/_rels/workbook.xml.rels': rels(1), 'xl/styles.xml': estilos, 'xl/worksheets/sheet1.xml': hoja1 }),
    )
    assert.match(r.texto, /\n,5,6\nx,1900-01-01,1900-02-28,1900-03-01$/)

    const muchas = Array.from({ length: 120 }, (_, i) => `Hoja ${i} ${'n'.repeat(300)}`)
    const archivos = { 'xl/workbook.xml': libro(muchas), 'xl/_rels/workbook.xml.rels': rels(120) }
    for (let i = 0; i < 120; i++) archivos[`xl/worksheets/sheet${i + 1}.xml`] = '<worksheet><sheetData><row><c><v>1</v></c></row></sheetData></worksheet>'
    const m = await extraerTextoAislado(zip(archivos))
    assert.equal(m.hojas.length, 50)
    assert.equal(m.masHojas, 70)
    assert.ok(m.hojas.every((h) => h.hoja.length <= 100))
})

test('PowerPoint: el orden es el de la presentación aunque r:id venga antes que id', async () => {
    const diapo = (t) => `<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>${t}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`
    const pptx = zip({
        'ppt/presentation.xml': '<p:presentation><p:sldIdLst><p:sldId r:id="rId2" id="256"/><p:sldId r:id="rId1" id="257"/></p:sldIdLst></p:presentation>',
        'ppt/_rels/presentation.xml.rels': '<Relationships><Relationship Id="rId1" Target="slides/slide1.xml"/><Relationship Id="rId2" Target="slides/slide2.xml"/></Relationships>',
        'ppt/slides/slide1.xml': diapo('UNO'),
        'ppt/slides/slide2.xml': diapo('DOS'),
    })
    assert.equal((await extraerTextoAislado(pptx)).texto, '### Diapositiva 1\nDOS\n\n### Diapositiva 2\nUNO')
})

test('XML armado (etiquetas y comentarios sin cerrar) se lee rápido, sin colgarse', async () => {
    const malo = `<w:document><w:body><w:p><w:r><w:t>hola</w:t></w:r></w:p>${'<a'.repeat(200000)}<!--${'<!--'.repeat(100000)}`
    const t = Date.now()
    const r = await extraerTextoAislado(zip({ 'word/document.xml': malo }))
    assert.equal(r.texto, 'hola')
    assert.ok(Date.now() - t < 5000, `tardó ${Date.now() - t} ms`)
})

test('ver_adjunto: un html con "<" sin cerrar no traba el proceso', async () => {
    documento('X7', 'text/html', 'pagina.html', 1024 * 1024)
    __setDepsAdjuntosParaTests({ descargar: async () => Buffer.from(`<p>Hola &amp; chau</p><script>x</script>${'<'.repeat(1024 * 1024 - 40)}`) })
    try {
        const t = Date.now()
        const r = await llamar('ver_adjunto', { id: 'X7' })
        assert.ok(Date.now() - t < 2000, `tardó ${Date.now() - t} ms`)
        assert.match(r.content[1].text, /^Hola & chau/)
        assert.doesNotMatch(r.content[1].text, /\bx\b/)
    } finally {
        __setDepsAdjuntosParaTests()
    }
})

test('descargar_adjunto: nombres con caracteres de Windows o de dirección de texto', () => {
    assert.equal(nombreSeguro('factura:x*?.pdf', 'A', 'application/pdf'), 'factura_x__.pdf')
    assert.equal(nombreSeguro('foto\u202Egpj.exe', 'A', 'image/jpeg'), 'fotogpj.exe')
    assert.equal(nombreSeguro('  informe.docx. ', 'A', 'x'), 'informe.docx')
})
