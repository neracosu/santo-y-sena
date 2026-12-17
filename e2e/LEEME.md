# Prueba de punta a punta (teléfono simulado)

`test/telefono.test.ts` junta las piezas reales de la fase 1b en una sola prueba:

- el **agente** (`local/src`, en el mismo proceso, con su socket en un directorio temporal);
- el **relevo** (`relevo/src`) en `127.0.0.1` con un puerto al azar, sirviendo la **PWA construida** (`pwa/dist`);
- un **Chromium sin ventana** con un **autenticador WebAuthn virtual** (CDP) que hace de teléfono en
  `https://santoysena.app/app/`.

Los ejecutores del agente (ssh, mysql, http) son de mentira: anotan el uso y responden `hecho-<alias>`.
Los avisos push no se prueban; la PWA sondea su buzón mientras está a la vista.

## Cómo correrla

```
cd pwa && node construir.mjs     # la prueba usa pwa/dist tal cual
cd ../e2e && npm install && npx vitest run
```

Necesita `openssl` y el Chromium de Playwright en
`~/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome` (Chrome for Testing 153). Tarda unos 20 s.

## Qué recorre

1. **Emparejar**: corre `santo emparejar` (la `principal()` de la CLI con una terminal de mentira),
   abre en Chromium el enlace que imprime, toca «Crear la llave», lee el código de 6 dígitos de la
   página y lo escribe en la CLI. Comprueba la ranura `tel:<id>`, que la passkey del agente es la del
   autenticador virtual (residente, `rpId = santoysena.app`) y que el `#p=…` sale de la barra.
2. **Desbloquear**: con la bóveda bloqueada, `santo desbloquear` sin frase; la página aprueba con la huella.
3. **Permiso**: la IA usa `api` por el servidor MCP del agente; la página muestra «Dice venir de la IA (…)» y el aviso de que el origen lo declara quien pide, y aprueba.
4. **Rechazo**: la IA usa `web`; la página rechaza (sin tocar la passkey: el contador no sube).
5. **Revocar** el permiso de `api` desde la página; un uso nuevo de `api` vuelve a pedir aprobación,
   no corre mientras espera y, rechazado, falla.
6. **Bloquear** la bóveda desde la página; un uso de `web` pide abrir la bóveda, no corre y, rechazado,
   falla con la bóveda todavía bloqueada.

El reloj del agente se adelanta 21 s antes de esos dos usos para no esperar los 20 s de la antifatiga
entre pedidos del mismo alias.
7. La página no tuvo errores de consola ni violaciones de la CSP.

## Origen y certificado

WebAuthn exige `rp.id = santoysena.app` y un contexto seguro. La prueba:

- genera un certificado propio de un día para `santoysena.app` (`openssl req -x509 … -days 1`);
- levanta un proxy https mínimo en `127.0.0.1:<puerto>` hacia el relevo http;
- arranca Chromium con
  - `--host-resolver-rules=MAP santoysena.app 127.0.0.1:<puerto>`
  - `--ignore-certificate-errors-spki-list=<sha256 base64 de la llave pública del certificado>`

Con la huella de la llave, Chromium da el certificado por bueno (no queda «sitio con error de
certificado»). También se probó `--ignore-certificate-errors` a secas y en Chromium 1243 WebAuthn y PRF
funcionan igual; se prefiere la huella porque no relaja nada más.

## PRF

El autenticador virtual de Chromium 1243 (`ctap2_1`, `hasPrf: true`) **sí da PRF**: en `create` trae
`prf.enabled` y `prf.results`, y en `get` trae los 32 bytes. Por eso la página pasa directo a
«Listo: este teléfono ya aprueba» (sin «Falta un paso») y el desbloqueo abre la ranura del teléfono con
la K_tel guardada bajo el PRF. No hizo falta el autenticador de software de la Task 2.
