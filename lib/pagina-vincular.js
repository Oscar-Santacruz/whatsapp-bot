// Página para vincular un número a una sesión desde el navegador (GET /vincular).
//
// La página no trae ningún secreto: pide el API_TOKEN en un campo y con él llama a los endpoints que ya
// existen (`POST /api/connect`, `GET /api/status/:orgId`, `POST /api/pair`) con `Authorization: Bearer`.
// El token queda solo en la memoria de la pestaña: no va en la URL ni se guarda.

import crypto from 'crypto'

function plantilla(nonce) {
    return `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Vincular WhatsApp</title>
<style nonce="${nonce}">
  body { font-family: system-ui, sans-serif; max-width: 460px; margin: 2rem auto; padding: 0 1rem; color: #1a1a1a; }
  label { display: block; margin-top: 1rem; font-weight: 600; }
  input { width: 100%; padding: .6rem; font-size: 1rem; box-sizing: border-box; margin-top: .3rem; }
  button { margin-top: 1rem; padding: .7rem 1rem; font-size: 1rem; cursor: pointer; }
  #qr { margin-top: 1.5rem; text-align: center; }
  #qr img { width: 280px; height: 280px; image-rendering: pixelated; }
  #estado { margin-top: 1rem; white-space: pre-wrap; }
  .codigo { font-size: 2rem; letter-spacing: .3rem; font-weight: 700; }
  details { margin-top: 1.5rem; }
  small { color: #555; }
</style>
</head>
<body>
<h1>Vincular WhatsApp</h1>
<p><small>Abrí esta página en una computadora y escaneá el QR desde el teléfono: WhatsApp → Dispositivos vinculados → Vincular un dispositivo. Si solo tenés el teléfono, usá la opción de código de abajo.</small></p>

<label for="org">Sesión (orgId)</label>
<input id="org" autocomplete="off" placeholder="ej: oscar-personal">
<small>Letras, números, guion y guion bajo. Si es para leer con el MCP, tiene que estar en PRIVATE_ORG_IDS y MCP_ORG_IDS antes de vincular.</small>

<label for="token">API token del bot</label>
<input id="token" type="password" autocomplete="off">

<button id="btnQr" type="button">Mostrar QR</button>

<details>
  <summary>Vincular con código en vez de QR</summary>
  <label for="tel">Número con código de país, sin +</label>
  <input id="tel" inputmode="numeric" placeholder="595981123456">
  <button id="btnCodigo" type="button">Pedir código</button>
</details>

<div id="qr"></div>
<div id="estado"></div>

<script nonce="${nonce}">
(function () {
  var $ = function (id) { return document.getElementById(id) }
  var org0 = new URLSearchParams(location.search).get('org')
  if (org0) $('org').value = org0
  var timer = null

  function estado(t) { $('estado').textContent = t }
  function datos() {
    var org = $('org').value.trim()
    var token = $('token').value
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(org)) { estado('La sesión solo puede tener letras, números, guion y guion bajo.'); return null }
    if (!token) { estado('Falta el token.'); return null }
    return { org: org, token: token }
  }
  function api(d, metodo, ruta, cuerpo) {
    return fetch(ruta, {
      method: metodo,
      headers: Object.assign({ 'Authorization': 'Bearer ' + d.token }, cuerpo ? { 'Content-Type': 'application/json' } : {}),
      body: cuerpo ? JSON.stringify(cuerpo) : undefined,
      cache: 'no-store'
    }).then(function (r) {
      return r.json().catch(function () { return {} }).then(function (j) { return { status: r.status, json: j } })
    })
  }
  function mostrarQr(dataUrl) {
    var cont = $('qr')
    cont.textContent = ''
    if (!dataUrl) return
    var img = document.createElement('img')
    img.alt = 'Código QR para vincular'
    img.src = dataUrl
    cont.appendChild(img)
  }
  function mostrarCodigo(codigo) {
    var cont = $('qr')
    cont.textContent = ''
    var p = document.createElement('p')
    p.className = 'codigo'
    p.textContent = codigo
    cont.appendChild(p)
  }
  function seguir(d) {
    if (timer) clearInterval(timer)
    var vuelta = function () {
      api(d, 'GET', '/api/status/' + encodeURIComponent(d.org)).then(function (r) {
        if (r.status === 401) { estado('Token incorrecto.'); clearInterval(timer); return }
        var s = r.json || {}
        if (s.connected) {
          mostrarQr(null)
          estado('Conectado' + (s.phone ? ': ' + String(s.phone).split(':')[0].split('@')[0] : '') + '. Ya podés cerrar esta página.')
          clearInterval(timer)
          return
        }
        if (s.pairingCode) { mostrarCodigo(s.pairingCode); estado('En WhatsApp: Dispositivos vinculados → Vincular un dispositivo → Vincular con número de teléfono, y escribí este código.'); return }
        if (s.qr) { mostrarQr(s.qr); estado('Escaneá el QR. Se renueva solo cada unos segundos.'); return }
        if (s.error) { estado('Esperando… (' + s.error + ')'); return }
        estado('Esperando el QR…')
      }).catch(function () { estado('No pude consultar el estado. Reintento…') })
    }
    vuelta()
    timer = setInterval(vuelta, 3000)
  }

  $('btnQr').addEventListener('click', function () {
    var d = datos(); if (!d) return
    estado('Conectando…')
    api(d, 'POST', '/api/connect', { orgId: d.org }).then(function (r) {
      if (r.status === 401) { estado('Token incorrecto.'); return }
      if (r.status >= 400) { estado('Error: ' + (r.json.error || r.status)); return }
      seguir(d)
    }).catch(function () { estado('No pude conectar con el bot.') })
  })

  $('btnCodigo').addEventListener('click', function () {
    var d = datos(); if (!d) return
    var tel = $('tel').value.replace(/\\D/g, '')
    if (tel.length < 8) { estado('Poné el número con código de país, por ejemplo 595981123456.'); return }
    estado('Pidiendo código…')
    api(d, 'POST', '/api/pair', { orgId: d.org, phone: tel }).then(function (r) {
      if (r.status === 401) { estado('Token incorrecto.'); return }
      if (r.status >= 400) { estado('Error: ' + (r.json.error || r.status)); return }
      mostrarCodigo(r.json.code)
      estado('En WhatsApp: Dispositivos vinculados → Vincular un dispositivo → Vincular con número de teléfono, y escribí este código.')
      seguir(d)
    }).catch(function () { estado('No pude conectar con el bot.') })
  })
})()
</script>
</body>
</html>`
}

export function servirPaginaVincular(_req, res) {
    const nonce = crypto.randomBytes(16).toString('base64')
    res.set({
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    })
    res.status(200).send(plantilla(nonce))
}
