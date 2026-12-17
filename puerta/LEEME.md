# La puerta (`@santo-y-sena/puerta`)

Proxy inverso que deja usar un sistema web sin que la contraseña ni la cookie de sesión real lleguen al
navegador de la persona. Licencia AGPL-3.0-only.

Estado: entrega 1 en construcción. Reglas y valores del pase, el vale y los subdominios en
`../protocolo/ESPECIFICACION.md` (sección 12).

- `npm test` corre las pruebas; `npm run tipos` revisa los tipos; `npm run construir` compila a `dist/`.
- `test/fijos/sistemas.ts` trae los «sistemas de mentira» contra los que se prueba todo. Las pruebas nunca
  apuntan a servicios reales.
- Las claves de prueba viven fuera del repo, con modo 600 (`src/claves.ts`). Solo cuentas desechables.
