# Campaña de medición de la puerta

Mide la puerta contra sistemas reales para decidir «seguir o parar». El código está escrito y probado solo contra
sistemas de mentira (`test/campana.test.ts`).

## Dónde se corre (importante)

- **La campaña no acepta `permitirInternos` en su archivo de configuración** (ni en el de nivel superior ni en un
  sistema): si aparece, se rechaza con un mensaje claro y no corre nada (salida 2). Esa opción, que deja conectar a
  direcciones internas y usar `http`, existe solo como argumento programático de `correrCampana(cfg, deps, opciones)`,
  que usan las pruebas contra sistemas de mentira en 127.0.0.1. La campaña es para un servidor aparte y nunca debe poder
  apuntar al servidor donde está instalado Santo y Seña.
- **Solo contra un servidor de pruebas aparte**, con cuentas desechables.
- **Nunca contra tu servidor de uso real**: ni su cPanel (2083), ni su WHM (2087), ni su webmail (2096), ni ninguno de
  los sitios que viven en él. La puerta se niega a apuntar al servidor donde corre, pero la regla es más simple: la
  campaña no se lanza desde un servidor contra sí mismo.
- Los secretos **nunca** van en la línea de comandos (`ps` los muestra). Van en archivos con permisos `600` fuera del
  repositorio; los dos programas se niegan a leerlos con otro modo.

## Cómo correrla

1. Construir la puerta una vez: `cd puerta && npm run construir && node calce/construir.mjs`.
2. Crear, fuera del repo y con `chmod 600`:
   - `~/.config/santo-puerta/claves-prueba.json`: `{ "<alias>": { "usuario": "...", "clave": "...", "totp": "(opcional)" } }`
   - `~/.config/santo-puerta/campana.json`:

```json
{
  "chromium": "/ruta/a/chrome",
  "claves": "/home/micuenta/.config/santo-puerta/claves-prueba.json",
  "salida": "/home/micuenta/campana-tabla.txt",
  "peticiones": 30,
  "sesiones": 10,
  "sistemas": [
    {
      "id": "cpanel", "nombre": "cPanel de pruebas", "inicio": "https://prueba.ejemplo.net:2083/", "alias": "cpanel",
      "selectores": {
        "textoAdentro": "Herramientas",
        "evitar": "logout|reset",
        "formulario": { "pagina": "/ruta", "selector": "form#x", "campos": { "input[name=a]": "valor" }, "enviar": "button[type=submit]" },
        "subir": { "pagina": "/ruta", "entrada": "input[type=file]", "enviar": "button.subir" },
        "bajar": { "pagina": "/ruta", "enlace": "a.descargar" }
      }
    }
  ]
}
```

3. `node campana/correr.mjs ~/.config/santo-puerta/campana.json` (la ruta del archivo es el único argumento).

Qué enlace o formulario usar en cada sistema va **solo** en `selectores` de `campana.json`, nunca en el código de
`puerta/src`. Un control sin selectores configurados da `n/a` («No aplica»): cuenta como bien, pero se ve en la tabla.

## Qué hace

La campaña levanta la puerta en el mismo proceso, con un terminador TLS mínimo (certificado propio de un día,
`openssl` hace falta) y un Chromium propio que ve los subdominios opacos. Por cada sistema:

**Los cinco controles** (`pasos.mjs`, cada uno `(page, sistema) => { ok, nota }`): entró sola; navegó 10 pantallas por
enlaces internos sin errores de página ni peticiones directas al origen real (si no hay más enlaces, cuenta las que
abrió); guardó un cambio (un `POST` de formulario que responde 2xx o 3xx); subió y bajó un archivo; la parte en vivo
(si la página abrió un WebSocket o SSE, que haya recibido un mensaje).

**Las cinco medidas** (`correr.mjs`): segundos de la entrada con Chromium y memoria pico del navegador; segundos de la
reentrada por receta; mediana de milisegundos que la puerta agrega por petición (contra la misma petición directa, con la
cookie real); `rss` de la puerta en reposo, con 1 y con 10 sesiones simuladas navegando.

Cada sistema corre aislado: si uno no deja entrar o falla en cualquier paso, su fila sale con sus controles en `FALLA`,
sus medidas en `-` y una nota, los demás sistemas se miden igual, la tabla se escribe siempre y el código de salida del
script es 1 (0 si todos se midieron). Un `navego10` con menos de 10 pantallas se ve como `ok (7 de 10)`.

Se imprime una tabla con una fila por sistema y se guarda en `salida` (más un `.json` al lado; si `salida` ya termina en `.json`, las filas van a `<nombre>.filas.json` para no pisar la tabla). Las notas y la tabla
nunca llevan claves, cookies ni direcciones con vale.

Límites de las medidas: el `rss` (reposo, con 1 y con 10 sesiones) es el **`rss` absoluto del proceso de la campaña**,
no un delta: incluye Node, los módulos cargados y el cliente de Playwright, además de la puerta (que va dentro). Por eso
la columna dice «RSS reposo» y es el valor que se compara con el umbral de ≤ 150 MB; sobrestima un poco la puerta sola,
nunca la subestima. «Cada persona activa ≤ 5 MB más» sale de restar `RSS 1 ses.` a `RSS 10 ses.` y dividir entre 9. La memoria del navegador suma el `rss` de todos sus procesos, así que cuenta dos veces las
páginas compartidas. «Reentrada por receta» mide la petición que provoca una reentrada: si pasa de unos segundos es que
no había receta y entró con Chromium otra vez.

## Umbrales propuestos (decisión abierta del proyecto)

Propuestos en la entrega 1; **no los aplica el código**, solo la tabla los hace comparables:

| Medida | Umbral |
|---|---|
| Controles | los tres sistemas (cPanel, WHM, WordPress) pasan los cinco sin código por sistema |
| Puerta en reposo | ≤ 150 MB |
| Cada persona activa | ≤ 5 MB más |
| Entrada con Chromium | ≤ 15 s |
| Reentrada por receta | ≤ 2 s |
| Mediana agregada por petición | ≤ 50 ms |

Después de correr: comprobar a mano en el registro que no hay claves ni cookies, y anotar lo que falló y qué escalón lo
resolvería.
