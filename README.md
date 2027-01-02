# Santo y Seña

> **Credenciales que viajan sin viajar.** Por ningún medio viaja el valor de una clave: solo una referencia.
> La persona, o la inteligencia artificial que trabaja para ella, **usa** la credencial sin llegar a **verla**.

| | |
|---|---|
| **Sitio** | [santoysena.app](https://santoysena.app) |
| **Estado** | En servicio (al 1/1/2027): el agente, el relevo y la app del teléfono; los enlaces, también con archivos adjuntos; las claves para programas y sus librerías; las políticas para la IA y la extensión de equipos. Probado en teléfonos Android; falta en iPhone. «La puerta»: construida y probada de punta a punta, **sin instalar** |
| **Para quién** | Hoy: una persona técnica que trabaja con una IA en su servidor. Mañana: equipos de pymes que se pasan claves por WhatsApp |
| **Idioma** | Español de Venezuela en todo lo visible |
| **Repositorio** | Público: [github.com/neracosu/santo-y-sena](https://github.com/neracosu/santo-y-sena) |

---

## Índice

1. [Qué es y para qué](#qué-es-y-para-qué)
2. [La idea en una imagen](#la-idea-en-una-imagen)
3. [Qué se puede hacer hoy](#qué-se-puede-hacer-hoy)
4. [Cómo funciona un uso, paso a paso](#cómo-funciona-un-uso-paso-a-paso)
5. [Las piezas del repositorio](#las-piezas-del-repositorio)
6. [Uso diario](#uso-diario)
7. [El teléfono aprobador](#el-teléfono-aprobador)
8. [Conectar la IA](#conectar-la-ia)
9. [Seguridad: qué protege y qué no](#seguridad-qué-protege-y-qué-no)
10. [Hoja de ruta](#hoja-de-ruta)
11. [La puerta](#la-puerta)
12. [Enlaces (fase 2)](#enlaces-fase-2)
13. [Equipos y aprobadores de respaldo (fase 3)](#equipos-y-aprobadores-de-respaldo-fase-3)
14. [Librería para tus programas (fase 4)](#librería-para-tus-programas-fase-4)
15. [Desarrollo](#desarrollo)
16. [Instalación](#instalación)
17. [Documentos](#documentos)
18. [Licencia](#licencia)

---

## Qué es y para qué

### El problema

En la mayoría de los equipos, las claves viajan por donde viaja todo lo demás:

- **Por WhatsApp.** Alguien pega en un grupo la clave del hosting, la del banco o la de la API de producción. Después
  nadie sabe quién la tiene. Cuando una persona se va del equipo, nadie cambia las claves.
- **Por el chat de una IA.** Se le pega la clave al asistente «para que se conecte y lo arregle». Esa clave queda en
  el historial de la conversación y en los servidores del proveedor.

El proyecto nació el 16/12/2026 de un caso real: las claves de producción de diez empresas se publicaron por error
en un grupo de WhatsApp y hubo que regenerarlas todas.

### La respuesta

Un enlace que «se ve una sola vez» no resuelve el caso de la IA: si la IA abre el enlace y lee la clave, la clave ya
quedó en la conversación. Lo que sí funciona es que **quien usa la clave nunca la vea**:

| En vez de… | Santo y Seña hace… |
|---|---|
| Pegar la clave en el chat de la IA | La IA pide «usa `ssh-prod`» y un programa aparte pone la clave en la conexión |
| Guardar claves en archivos del proyecto | Una bóveda cifrada, en manos de un servicio con su propio usuario de sistema |
| Dar acceso para siempre | Permisos cortos, por credencial, que se aprueban con la huella en el teléfono |
| Confiar en que nadie abusó | Un registro de cada uso: qué credencial, cuándo y desde dónde |

El nombre viene del **santo y seña** militar: la contraseña que se da de palabra para dejar pasar a alguien, sin
entregarle la llave del cuartel.

---

## La idea en una imagen

```mermaid
flowchart LR
    subgraph T["Tu usuario en el servidor"]
        IA["🤖 La IA<br/>(Claude Code)"]
        CLI["⌨️ Tú en la terminal<br/>(comando santo)"]
    end

    subgraph A["Servicio aparte (usuario santo)"]
        AG["🛡️ El agente"]
        BOV[("🔐 Bóveda cifrada")]
    end

    subgraph N["app.santoysena.app"]
        REL["📮 El relevo<br/>(solo transporta<br/>mensajes cifrados)"]
    end

    TEL["📱 Tu teléfono<br/>(huella · passkey)"]

    subgraph S["Sistemas reales"]
        SSH["SSH"]
        SQL["MySQL"]
        HTTP["API / cPanel"]
    end

    IA -- "usa ssh-prod<br/>(solo el alias)" --> AG
    CLI -- "alias y órdenes" --> AG
    AG <--> BOV
    AG -- "¿apruebas?" --> REL --> TEL
    TEL -- "sí, con huella" --> REL --> AG
    AG -- "conecta con la clave" --> SSH & SQL & HTTP
    AG -. "solo el resultado" .-> IA
```

**Lo que hay que mirar:** la clave sale de la bóveda hacia el sistema real y nunca cruza hacia la izquierda. A la IA
y a tu propia terminal solo les llega el resultado.

---

## Qué se puede hacer hoy

| Capacidad | Cómo | Desde |
|---|---|---|
| Guardar credenciales SSH, MySQL y HTTP sin que queden en archivos | `santo agregar` | 1a |
| Que la IA las use sin verlas | Servidor MCP `santo mcp` | 1a |
| Dar permisos cortos por credencial y cortarlos al instante | `santo permitir` · `santo revocar` · `santo bloquear` | 1a |
| Ver quién usó qué | `santo registro` | 1a |
| Abrir la bóveda y aprobar usos con la huella, sin escribir la frase | Teléfono emparejado | 1b |
| Importar lo que ya existe (`~/.my.cnf`, `~/.ssh/config`, una llave privada) | `santo agregar --desde` | 1b |
| Que la IA cree un usuario MySQL sin conocer su clave | `santo generar mysql` | 1b |
| Revocar un permiso o bloquear la bóveda desde el teléfono | App en `app.santoysena.app/app/` | 1b |
| Pasarle a otra persona una clave, o un archivo cifrado, con un enlace que solo se abre si lo apruebas | «Enviar una clave» en la app | 2 |
| Que un programa tuyo (PHP, Node) pida su clave por alias en vez de tenerla en un `.env` | `santo agregar programa` · `Secreto::get('alias')` | 4 |

---

## Cómo funciona un uso, paso a paso

Ejemplo: la IA necesita correr un comando en producción y `ssh-prod` todavía no tiene permiso.

```mermaid
sequenceDiagram
    autonumber
    participant IA as 🤖 IA
    participant AG as 🛡️ Agente
    participant REL as 📮 Relevo
    participant TEL as 📱 Teléfono
    participant SRV as Servidor de producción

    IA->>AG: usa «ssh-prod» para correr «df -h»
    AG->>AG: ¿tiene permiso vigente? No
    AG->>REL: solicitud cifrada para el teléfono
    REL-->>TEL: aviso: «Hay algo que aprobar»
    TEL->>TEL: muestra qué se pide y de dónde dice venir
    Note over TEL: Tú apruebas con la huella (passkey)
    TEL->>REL: aprobación firmada y cifrada
    REL->>AG: la entrega sin poder leerla
    AG->>AG: verifica la firma de la passkey
    AG->>SRV: abre SSH con la clave de la bóveda
    SRV->>AG: salida del comando
    AG->>IA: solo la salida (con las claves tachadas, si aparecieran)
```

Detalles que importan:

- **El relevo no puede aprobar nada.** Solo lleva sobres cifrados. La firma la verifica el agente.
- **Si la aprobación no llega en 60 segundos**, el uso falla con un mensaje claro y se puede reintentar.
- **El permiso aprobado dura hasta que la bóveda se bloquee**: 8 horas desde que se abrió, o 2 horas sin uso.
- **Contra el cansancio de aprobar:** máximo 3 solicitudes pendientes, 20 segundos entre dos del mismo alias y, tras 3
  rechazos seguidos, 10 minutos sin pedir nada.

---

## Las piezas del repositorio

```
santo-y-sena/
├── nucleo/        Criptografía y reglas compartidas (sin red, sin disco)
├── protocolo/     La especificación escrita, los vectores de prueba y el modelo formal
├── local/         El agente, la bóveda, el comando «santo» y el servidor MCP para la IA
├── relevo/        El transportista de mensajes cifrados y de avisos al teléfono
├── pwa/           La app del teléfono (una página web instalable)
├── puerta/        La puerta: entrar a un sistema web sin conocer la clave
├── librerias/     Las librerías para tus programas: PHP y Node (fase 4)
├── e2e/           Pruebas de punta a punta con teléfonos simulados
└── docs/          Diseños aprobados y planes de construcción
```

| Carpeta | Qué es | Dónde corre | Paquete |
|---|---|---|---|
| [`nucleo/`](nucleo) | Primitivas (HPKE, X25519, ChaCha20-Poly1305, P-256), el protocolo de apertura aprobada y la verificación de WebAuthn | Dentro de las demás piezas | `@santo-y-sena/nucleo` |
| [`protocolo/`](protocolo) | [`ESPECIFICACION.md`](protocolo/ESPECIFICACION.md), `vectores-v1.json` y los modelos de [ProVerif](protocolo/proverif/LEEME.md) | No corre: es la referencia | — |
| [`local/`](local) | Agente (servicio `santo-agente`), bóveda, CLI `santo`, usos (SSH, MySQL, HTTP) y servidor MCP | En el servidor, con el usuario `santo` | `@santo-y-sena/local` |
| [`relevo/`](relevo) | Buzones de mensajes opacos, Web Push, servidor de la PWA y servidor de los enlaces de la fase 2 (servicio `santo-relevo`, `127.0.0.1:3050`) | Detrás de Apache, en `app.santoysena.app/api/` | `@santo-y-sena/relevo` |
| [`pwa/`](pwa) | Emparejar, ver solicitudes, aprobar con la huella, revocar y bloquear; enviar una clave por un enlace y la página de quien la recibe | En el teléfono, desde `app.santoysena.app/app/` | `@santo-y-sena/pwa` |
| [`puerta/`](puerta) | Proxy inverso con subdominios opacos, entrada con Chromium, reglas, portal con QR y la API de la app del miembro (servicio `santo-puerta`, `127.0.0.1:3060`; sin instalar) | Detrás de Apache, en el dominio de la puerta | `@santo-y-sena/puerta` |
| [`librerias/`](librerias) | `php/Secreto.php` y `node/secreto.mjs`: piden al agente una credencial de tipo `programa` por su alias. Sin dependencias; sus pruebas están en `local/test/` | En tus programas, cargadas desde `/opt/santo/librerias` | — (no son paquetes) |
| [`e2e/`](e2e) | Agente, relevo, PWA y puerta reales, con un Chromium que hace de teléfonos y de computadora | Solo en desarrollo | `@santo-y-sena/e2e` |

Cada carpeta es un paquete de Node independiente, con su propio `package.json` y `package-lock.json` (salvo
`protocolo/` y `librerias/`, que no son paquetes). No hay un `package.json` en la raíz.

### Quién confía en quién

| Pieza | Ve las claves | Puede aprobar | Si la comprometen… |
|---|:---:|:---:|---|
| La IA y tu usuario | No | No | Puede **usar** las credenciales con permiso vigente, no leerlas. Queda en el registro |
| El agente | Sí, al usarlas | Verifica | Es la pieza que hay que cuidar: por eso corre con su propio usuario y endurecida |
| El relevo | No | No | Ve cuándo hay mensajes, de qué tipo y tamaño, desde qué IP, y qué teléfonos son de qué servidor ([lista completa, §11.10](protocolo/ESPECIFICACION.md#1110-lo-que-ve-el-relevo-y-lo-que-no-cubre)). No puede leerlos ni fabricar aprobaciones |
| El teléfono | No | **Sí** | Hace falta el teléfono desbloqueado con tu huella |

---

## Uso diario

> **La frase de la bóveda se escribe solo en tu propia terminal SSH, con la ruta completa `/usr/local/bin/santo`,
> desde una sesión nueva.** Nunca dentro de la IA: lo que escribes ahí lo ve la IA.

```bash
santo iniciar                         # una sola vez: crea la bóveda (frase de 12 caracteres o más)
santo desbloquear                     # con teléfono emparejado: se aprueba con la huella
santo desbloquear --frase             # el respaldo de siempre
santo agregar ssh ssh-prod            # guarda una credencial (el secreto se escribe sin eco)
santo agregar --desde ~/.my.cnf       # o la importa de lo que ya tienes
santo permitir ssh-prod 2h            # permiso de uso: 2 h si no dices, 12 h como máximo
santo revocar ssh-prod                # lo quita y corta los usos en curso
santo bloquear                        # cierra la bóveda y corta todo
santo lista                           # alias, tipo, destino y permiso (nunca valores)
santo estado                          # cómo está la bóveda
santo registro                        # los últimos usos
```

No existe un comando para **revelar** una clave. Es a propósito.

La ayuda completa sale con `santo ayuda`. La guía larga está en
[`local/instalar/LEEME.md`](local/instalar/LEEME.md).

---

## El teléfono aprobador

Con un teléfono emparejado, la frase deja de hacer falta en el día a día: se aprueba con la huella.

```mermaid
flowchart LR
    A["1 · En tu terminal SSH<br/>santo emparejar<br/>y escribes la frase"] --> B["2 · Aparece un código QR"]
    B --> C["3 · Lo escaneas<br/>con el teléfono"]
    C --> D["4 · Pones la huella<br/>(se crea la passkey)"]
    D --> E["5 · El teléfono muestra<br/>6 dígitos"]
    E --> F["6 · Los escribes<br/>en la terminal"]
    F --> G["✅ Emparejado"]
```

| Dato | Valor |
|---|---|
| Navegadores | Chrome en Android · Safari en iOS 18 o superior |
| Avisos en iPhone | Solo con la app agregada a la pantalla de inicio |
| Tiempo para terminar | 10 minutos desde que sale el QR |
| Varios teléfonos | Sí, cada uno con su propia ranura en la bóveda |
| Quitar uno | `santo dispositivos` y `santo olvidar <id>` (piden la frase) |

**Por qué emparejar pide la frase y un código escrito a mano:** es la única prueba de que lo pide la persona. Si
bastara un «sí», una IA que maneja tu terminal podría emparejar un teléfono falso y aprobarse sola.

> Pendiente conocido: para alguien sin conocimiento técnico, emparejar desde la terminal no es intuitivo. La
> propuesta es que la terminal se use solo para el primer teléfono de una instalación y que todo lo demás (segundo
> teléfono, personas del equipo, sistemas) se haga desde la app del teléfono.

---

## Conectar la IA

Una sola vez, con tu usuario:

```bash
claude mcp add santo -- /usr/local/bin/santo mcp
```

Desde ahí la IA ve las herramientas de Santo y puede usar las credenciales que tengan permiso vigente. Si no lo
tienen, la solicitud llega a tu teléfono.

Cada solicitud muestra de dónde **dice** venir («de la terminal» o «de la IA»). Eso lo declara quien pide: si no
esperabas una solicitud, recházala.

---

## Seguridad: qué protege y qué no

| ✅ Protege | ⚠️ No protege |
|---|---|
| El **valor** de las claves: ni la IA ni un sitio comprometido de tu usuario pueden leer la bóveda ni la memoria del agente | El **uso** durante un permiso vigente: cualquier programa de tu usuario puede usar esa credencial mientras dure |
| Que el relevo comprometido lea solicitudes, claves o fabrique aprobaciones | Que te roben la frase si tu usuario ya está comprometido (un `santo` falso en el `PATH`) |
| Que una passkey restaurada en otro aparato abra la bóveda sin emparejar ese aparato | La cuenta de Google tomada **junto con** un teléfono emparejado |
| Con la librería (fase 4): que la clave de un programa quede en el repositorio, en el respaldo de la carpeta, en un archivo leído por error o en el historial | Las credenciales de tipo `programa` frente a **código plantado en tu mismo usuario**: cualquier programa que corra con tu usuario (también la IA y un sitio comprometido) puede pedirlas, y `santo` y root pueden leerlas sin la frase. Son el único tipo cuyo valor se entrega |
| Que una aprobación vieja se repita | Una app del teléfono alterada por quien tome **root** o el servicio del relevo. La app vive en su propio origen (`app.santoysena.app`), que Apache publica con una configuración de root: tu usuario normal (un sitio comprometido, la IA) no puede cambiarla ni poner otra página en ese origen. El HASH publicado solo cubre `app.js`, `sw.js` y `recibir.js` y se compara a mano |

La lista completa, sin rodeos, está en
[Riesgos que quedan](local/instalar/LEEME.md#riesgos-que-quedan).

El tachado de las claves en la salida es **contra descuidos** (una clave que aparece en un registro, en un error,
dentro de un JSON o de una página HTML):
quien controla el comando que se ejecuta puede esquivarlo (partir la clave, comprimirla, invertirla), y `--salida`
lo apaga para el uso http. No cuentes con él frente a un atacante.

### Cómo está cuidado

- **Bóveda cifrada con varias ranuras.** El contenido se cifra con una llave de datos que abren, cada una por su
  lado, la frase y cada teléfono emparejado.
- **Servicios aparte y endurecidos.** `santo-agente` y `santo-relevo` corren con su propio usuario de sistema,
  bajo systemd.
- **Protocolo escrito antes que el código.** Todo lo criptográfico está en
  [`protocolo/ESPECIFICACION.md`](protocolo/ESPECIFICACION.md), con vectores de prueba fijos.
- **Verificado formalmente.** Los protocolos están modelados en ProVerif, tratando al relevo **y a la IA** como
  atacantes. Los «mutantes» (versiones a las que se les quita una defensa) comprueban que el modelo sí detecta el
  fallo. Se corre con `protocolo/proverif/verificar.sh`.
- **Nunca un secreto** por argumentos de la línea de comandos, en claro en disco, en el registro ni hacia el cliente.
  La única excepción, declarada, son las credenciales de tipo `programa` de la fase 4: su valor sí se entrega al
  programa que lo pide (ver [Librería para tus programas](#librería-para-tus-programas-fase-4)).

---

## Hoja de ruta

```mermaid
flowchart LR
    F0["Fase 0<br/>Protocolo"]:::hecho --> F1a["Fase 1a<br/>Programa local"]:::hecho
    F1a --> F1b["Fase 1b<br/>Teléfono aprobador"]:::hecho
    F1b --> P["La puerta<br/>entrar sin conocer la clave"]:::curso
    P --> F2["Fase 2<br/>Enlaces persona a persona"]:::curso
    F2 --> F3["Fase 3<br/>Equipos y respaldos"]:::hecho
    F3 --> F4["Fase 4<br/>Librería para código"]:::hecho
    classDef hecho fill:#1f7a3a,color:#fff,stroke:#145226
    classDef curso fill:#b7791f,color:#fff,stroke:#7a5114
    classDef pend fill:#4a5568,color:#fff,stroke:#2d3748
```

| Fase | Qué entrega | Estado |
|---|---|---|
| **0 · Protocolo** | «Apertura aprobada» v1: especificación, vectores y modelo formal | ✅ Hecha |
| **1a · Programa local** | Agente, bóveda, CLI `santo` y servidor MCP (nivel *Blindado*) | ✅ Instalada |
| **1b · Teléfono aprobador** | Passkey con PRF, relevo, app del teléfono, `--desde` y `generar` | ✅ Instalada el 17/12/2026. Probada en teléfonos Android; falta en iPhone |
| **La puerta** | Que una persona use cPanel, WordPress u otro sistema web sin conocer la contraseña | 🟡 Entregas 1 y 2 construidas, revisadas y probadas de punta a punta. Sin instalar: faltan el dominio, la instalación, la campaña con sistemas reales y las pruebas en teléfonos reales |
| **2 · Enlaces** | Pasar un secreto de persona a persona con aprobación; archivos adjuntos | 🟡 Texto: construido y probado de punta a punta (servidor, app de quien envía y página de quien recibe). Archivos adjuntos: en servicio. Falta lo demás de la segunda entrega. Ver [Enlaces (fase 2)](#enlaces-fase-2) |
| **3 · Equipos y respaldos** | Varias personas en un equipo y aprobadores de respaldo para los enlaces | ✅ En servicio: protocolo (especificación, vectores y modelo formal), la app y un servidor de equipos de código cerrado, instalado como extensión del relevo. Los equipos usan el plan gratis y no se cobra nada. El cobro, los precios y el alojamiento no están decididos. Ver [Equipos y aprobadores de respaldo (fase 3)](#equipos-y-aprobadores-de-respaldo-fase-3) |
| **4 · Librería** | Usar Santo y Seña desde el código de una aplicación: `Secreto::get('alias')` | ✅ En servicio (agente, línea de comandos, librerías PHP y Node, instalador). No depende de la fase 3. Ver [Librería para tus programas (fase 4)](#librería-para-tus-programas-fase-4) |
| **Políticas para la IA** | Por credencial: horario permitido, tope de usos por hora y pedir siempre al teléfono (`santo politica`) | ✅ En servicio. Ver la sección 18 de la [especificación](protocolo/ESPECIFICACION.md) |

Regla del proyecto: **nada nuevo se construye sin un diseño aprobado.**

---

## La puerta

**El caso:** en casi todas las empresas el personal se pasa por WhatsApp las contraseñas de los sistemas de trabajo,
y muchos de esos sistemas solo aceptan usuario y contraseña.

**La idea:** un intermediario por el que pasa la persona. La puerta inicia sesión con la clave guardada y se queda
con la sesión real. Al navegador de la persona solo le llega un pase propio, corto y revocable.

```mermaid
flowchart LR
    P["👤 Persona del equipo<br/>(su navegador)"] -- "pase de 15 minutos" --> PU["🚪 La puerta"]
    PU -- "sesión real<br/>(cookies guardadas en la puerta)" --> SIS["cPanel · WHM · WordPress · …"]
    PU -. "pide la clave<br/>solo para entrar" .-> BOV[("🔐 Bóveda")]
    D["📱 Dueño"] -. "da y quita accesos" .-> PU
```

| | Lo barato (4 a 9 USD por persona) | **La puerta** | Lo caro (unos 85 USD por persona) |
|---|---|---|---|
| ¿La clave llega al navegador? | Sí, solo se esconde | **No** | No |
| ¿Memoria por persona? | — | **1 a 5 MB (estimado, sin medir)** | 1 a 2 GB (navegador remoto) |
| ¿Para quién? | Cualquiera | **Pymes, en español** | Grandes empresas |

Se construyó en **dos entregas**:

1. **Proxy y entrada:** subdominios opacos, el frasco de cookies, la reescritura y el tachado, la entrada con
   Chromium.
2. **Personas, panel del dueño, reglas y la prueba diaria:** el dueño agrega sistemas, invita personas y les da
   sistemas desde la app del teléfono (dar acceso pide su huella; cortar, no). La persona entra desde una computadora
   escaneando un QR con su propio teléfono y tocando el número que ve. La primera entrada del día le pide al dueño
   el permiso de hoy.

Las dos están construidas (carpeta [`puerta/`](puerta)) y la prueba de punta a punta
([`e2e/test/equipo.test.ts`](e2e/test/equipo.test.ts)) recorre todo con el agente, el relevo, la app y la puerta
reales. Cada tarea pasó su revisión, y al final hubo una revisión de todo el conjunto con una tanda de arreglos
(18/12/2026). El código está en `main`, pero **nada de la puerta está instalado todavía**.

Las dos fallas que encontró esa revisión se arreglaron el 19/12/2026, con sus pruebas:

- **«Cortar ahora» ya no espera detrás del buzón.** El agente verifica cada mensaje en orden de llegada y solo
  ejecuta aparte lo aprobado, así que un corte (o un bloqueo) no se retrasa por una acción aprobada que sigue en
  marcha ni por un envío que reintenta ante el tope del relevo.
- **Sistemas con CAPTCHA (la persona llena la entrada y la puerta pone la clave):** una redirección tras el envío
  ya no cuenta como entrada. Se espera la página que el navegador pide después: si es la de entrada y vuelve a
  pedir la clave, es un rechazo, con su espera y su aviso. Salir ya no borra esa espera. Esta forma de
  entrar **sigue sin deber usarse con sistemas reales** hasta decidir qué hacer con los sistemas que entregan su
  sesión en una cookie legible o en un token.

Y falta:

- comprar el dominio de la puerta y apuntar el DNS comodín;
- instalar con root (`instalar.sh --puerta <dominio>`), el include de Apache en el subdominio comodín de cPanel y
  el certificado comodín; la guía está en [`puerta/instalar/LEEME.md`](puerta/instalar/LEEME.md) y ningún script
  se ha ejecutado;
- comprobar que Chromium arranca con su sandbox bajo el servicio (todavía no se ha probado en ningún servidor);
- la campaña con sistemas reales (cPanel, WHM, WordPress) en un servidor de pruebas aparte, con su informe;
- las pruebas de la puerta en teléfonos reales: dar de alta a una persona y entrar desde un iPhone y un Android
  (las pantallas de la app no tienen prueba automática);
- decidir si la bóveda se puede abrir desde el teléfono (hoy el panel solo explica que se abre en el servidor).

Cómo funciona, sus reglas y los huecos que quedan: [`puerta/LEEME.md`](puerta/LEEME.md).

**No se promete «funciona con todo».** Quedan fuera Google Workspace, Microsoft 365, Shopify, QuickBooks y los
bancos, que bloquean los navegadores automatizados o atan la sesión al equipo.

---

## Enlaces (fase 2)

**Qué es.** Pasarle una clave a otra persona con un enlace que solo se abre cuando quien la envía lo aprueba. Es el
protocolo «apertura aprobada» de [`protocolo/ESPECIFICACION.md`](protocolo/ESPECIFICACION.md) (§1 a §10) con su
transporte (§14). El secreto se cifra en el aparato de quien envía; el servidor guarda solo el cifrado, y para
abrirlo hacen falta dos mitades de la llave: una va en el enlace y la otra la entrega el aparato de quien envía,
cifrada para el navegador que aprobó.

**Estado.** Construido y probado de punta a punta con texto de hasta 64 KiB. Los archivos adjuntos están en servicio; el resto
de la segunda entrega no está hecho.

**Archivos adjuntos.** El mismo enlace puede llevar un archivo, con una nota opcional. Se cifra por trozos en el
aparato de quien envía y el servidor no ve el contenido, el nombre ni el tipo; sí ve que hay un archivo y su tamaño
aproximado. Solo lo puede bajar quien fue aprobado: su página lo comprueba entero antes de ofrecer guardarlo y nunca lo
abre. El servidor no puede revisarlo en busca de virus. El tope de tamaño lo fija cada servidor (1 MiB por omisión).
El detalle está en la §19 de la especificación.

**Cómo se usa.**

1. Quien envía abre la app (`/app/`) y toca **«Enviar una clave»**. No hace falta tener la caja ni un teléfono
   emparejado: la app crea una identidad en ese navegador la primera vez. Escribe la clave, una nota para sí (se
   queda en su teléfono) y cuánto dura el enlace (24 horas, 3 días o 7 días).
2. La app muestra el enlace **una sola vez** (no lo guarda) para compartirlo o copiarlo.
3. Quien recibe abre el enlace (`/i/<id>#…`). Su página comprueba que el servidor le sirve lo de quien creó el
   enlace y le muestra un **código de 4 dígitos**.
4. Quien recibe **llama** a quien envía y le dicta el código. Quien envía lo teclea en «Mis enlaces» y aprueba. El
   código prueba qué aparato abrió el enlace: por eso se pide por llamada y no por el mismo chat del enlace.
5. La clave aparece en la página de quien recibe y el servidor borra el cifrado. Con cinco intentos fallidos el
   enlace se destruye; quien envía puede cancelarlo cuando quiera.

Si alguien más intenta abrir el enlace mientras hay una solicitud esperando, la app avisa («puede que el enlace se
haya filtrado») y deja descartar la solicitud o cancelar el enlace.

**Qué no cubre.** Lo de la §9 de la especificación (quien recibe puede copiar la clave; un aparato tomado; los
metadatos que ve el servidor; una llamada en la que suplantan la voz; la disponibilidad; el largo del secreto; un
enlace reemplazado entero antes de llegar), y además:

- **El código de la página de quien recibe lo sirve el servidor.** Un servidor malicioso (o quien tome root) puede
  servir otra página que robe la mitad de la llave que va en el enlace o la clave ya abierta. `pwa/HASH` publica el
  hash de `recibir.js` para compararlo a mano, pero el navegador no lo comprueba solo.
- **El navegador que ve quien envía lo dice el servidor** («Chrome en Android»): es una pista, no un hecho.
- **El servidor puede calcular el código de 4 dígitos.** La seguridad no depende de que sea secreto, sino de que
  quien envía lo reciba por la llamada, de la voz de quien espera la clave.
- **Los enlaces viven en el navegador de quien envía.** Si borra los datos de ese navegador, pierde los enlaces
  pendientes (nadie más puede aprobarlos).

---

## Equipos y aprobadores de respaldo (fase 3)

**Qué es.** Un equipo es una lista de personas que se conocen. Sirve para una cosa: que al mandar una clave por un
enlace puedas marcar **«Un compañero puede aprobar por mí»** y elegir a quién. Si alguien abre el enlace y tú no
estás, ese compañero (tu *respaldo*) recibe la llamada, teclea el código y aprueba con su propia llave. Quien recibe
ve **«Aprobado por un respaldo de quien te lo envió»**. La opción va apagada y se decide enlace por enlace. Es el
protocolo de las §16 y §17 de [`protocolo/ESPECIFICACION.md`](protocolo/ESPECIFICACION.md).

**Estado.** En servicio, como una extensión del relevo. Todos los equipos usan el plan gratis y no se cobra nada.

**Cómo se usa.**

1. Alguien toca **«Crear un equipo»** en la app y escribe su nombre: queda como administrador.
2. Para invitar toca **«Invitar a alguien»**. La invitación viaja por un enlace de Santo y Seña como cualquier clave:
   el compañero lo abre, dicta el código, copia lo que recibe y lo pega en su app («Unirme con la invitación»).
3. El administrador ve la solicitud con el nombre, confirma con esa persona que fue ella y toca **«Incorporar»**.
4. Desde ahí cada miembro, al enviar una clave, puede nombrar respaldos de entre sus compañeros. A cada respaldo le
   aparece en **«Enlaces de mis compañeros»**; cuando alguien abre el enlace toca **«Atender»** y aprueba en la misma
   pantalla y con las mismas reglas que quien envía (el código por llamada, cinco intentos).
5. Los administradores quitan miembros, cambian roles y leen la **auditoría**: quién hizo qué y cuándo, nunca qué se
   envió. Se puede exportar como CSV.

**Cómo está cuidado.**

- **La lista del equipo la firman los administradores, no el servidor.** Cada versión va firmada y encadenada a la
  anterior. Cada teléfono fija la llave de administración que venía en su invitación, verifica la cadena entera y
  nunca acepta una versión más vieja que la que ya vio. Los respaldos se eligen solo de esa lista verificada.
- **El servidor no ve los nombres**: viajan cifrados con una llave que solo tienen los miembros. Tampoco ve claves
  ni notas.
- **El respaldo aprueba con una delegación firmada** por quien envía («esta persona puede aprobar este enlace»). El
  navegador de quien recibe la verifica contra la huella que va en el enlace: el servidor no puede inventar un
  respaldo.
- **La auditoría va firmada y encadenada.** Cada anotación la firma el teléfono que hizo la acción; el teléfono del
  administrador comprueba la cadena completa antes de mostrarla, exige que cada firma sea de alguien que estuvo en
  la lista del equipo y recuerda hasta dónde leyó. El servidor no puede inventar anotaciones de un miembro ni
  cambiar lo que un administrador ya vio; sí puede omitir anotaciones que ningún administrador ha visto todavía.
- **Salir del equipo lo firma quien sale.** El servidor no puede hacer que un administrador quite a alguien
  diciendo que «pidió salir».
- **Junto a cada nombre va la huella corta de su llave**, y la app avisa si dos personas del equipo tienen el mismo
  nombre.

**Qué es abierto y qué es cerrado.**

| Pieza | Dónde está |
|---|---|
| El protocolo: lista del equipo, invitación y alta, delegación y custodia, formato de la auditoría, pase de plan | **Abierto**: `nucleo/src` (`@santo-y-sena/nucleo/equipos`), la especificación, los vectores (`protocolo/vectores-fase-3.json`) y el modelo formal |
| Todo lo que corre en el teléfono y en el navegador de quien recibe | **Abierto**: `pwa/src` (`equipos.ts`, `respaldos.ts`, `pantallas-equipos.ts`) |
| El punto de enganche del servidor (`/api/equipos/…`) | **Abierto**: `relevo/src/extensiones.ts` |
| El servidor de equipos: guardar la lista, las solicitudes, las custodias, la auditoría, y los planes con sus topes | **Cerrado**: no está en este repositorio |

Lo cerrado no puede romper lo que promete lo abierto: ese servidor nunca tiene una llave que abra algo, y todo lo
que entrega lo verifica la app con código que está aquí. Un relevo sin ese servidor funciona igual que siempre y la
app, contra él, no muestra nada de equipos (lo sabe por `GET /api/salud`, que solo dice `"equipos": true` cuando el
servidor de equipos está cargado).

**Planes.** El servidor de equipos dice qué plan tiene el equipo y sus topes (miembros, respaldos por enlace, días
de auditoría), y la app los muestra tal cual: en este repositorio no hay ningún número de ningún plan. Un tope nunca
quita lo que ya existe, solo frena añadir más. El plan no limita mandar enlaces ni archivos pequeños; da
capacidad para archivos grandes. Un plan mayor se activa pegando un *pase* (un documento firmado) en «Mi equipo».
**Cómo se cobra, cuánto cuesta y dónde se aloja no está decidido.**

**Qué no cubre.**

- **Un respaldo es una persona más que puede aprobar.** Quien lo elige confía en él. Una delegación ya entregada no
  se puede retirar; sí se puede cancelar el enlace.
- **Con respaldos, el tope de cinco intentos depende en parte del servidor.** Cada teléfono cuenta los suyos y el
  servidor cuenta el total. Un servidor malicioso podría dejar pasar hasta 5 × (1 + respaldos) intentos de código.
  Por eso la opción va apagada, tiene tope y se dice en la pantalla.
- **El servidor ve quién pertenece a qué equipo** (llaves, no nombres) y cuándo se aprueba cada cosa.
- **Una lista vieja para quien nunca vio la nueva.** La cadena impide retroceder a quien ya vio una versión, pero el
  servidor puede mostrarle una lista vieja a un teléfono que todavía no vio la nueva, o dos ramas a personas
  distintas.
- **En los administradores se confía.** Son quienes dicen qué nombre va con qué llaves: un administrador (o quien
  le tome el teléfono) puede incorporar identidades que nadie pidió, con el nombre que quiera, y puede cambiarle a
  un miembro la llave con la que se le cifran las custodias. La huella junto al nombre ayuda a notarlo si se
  compara por otro canal; es corta, no es una prueba.
- **La auditoría puede estar incompleta por el final.** El servidor puede callarse anotaciones que ningún
  administrador ha visto todavía, y a un administrador que la lee por primera vez (o en un teléfono nuevo) puede
  mostrarle solo una parte.
- **Quien sale del equipo conserva la llave de los nombres**: no se cambia al salir alguien.
- **Un equipo por teléfono**, y la pertenencia vive en ese navegador: si se borran sus datos hay que pedir otra
  invitación.

---

## Librería para tus programas (fase 4)

**Qué es.** Un programa tuyo (un sitio PHP, un servicio Node) necesita una clave para trabajar: la de su base de
datos, la de una pasarela, un token. Hoy esa clave vive en un `.env` o en el código, y se filtra con el
repositorio, con un respaldo de la carpeta o con un `cat`. Con la librería, en el archivo queda solo un **nombre**;
el valor lo pide el programa a la caja al arrancar y lo recibe en memoria.

```php
require '/opt/santo/librerias/php/Secreto.php';
use SantoYSena\Secreto;

$pdo = Secreto::pdo($dsn, $usuario, 'tienda-db');   // la clave no pasa por tu código
$token = Secreto::get('pasarela');                  // o el valor; lanza SantoYSena\ErrorSecreto si no se puede
```

```js
import { secreto } from '/opt/santo/librerias/node/secreto.mjs';
const clave = await secreto('tienda-db');
```

**Cómo se usa.** La persona crea la credencial en su terminal; el programa solo puede leerla.

```bash
santo agregar programa tienda-db     # muestra el aviso, lo confirmas y escribes el valor sin eco
santo pausar tienda-db               # deja de entregarla al instante (sin frase)
santo reanudar tienda-db             # vuelve a entregarla (pide la frase)
santo rotar tienda-db                # valor nuevo; los programas lo reciben en su siguiente petición
santo lista                          # las muestra como «programa», activas o pausadas; nunca el valor
```

**Cómo funciona.**

- Hay un tipo nuevo de credencial, `programa`, y es **el único que la caja entrega con su valor**. Los de siempre
  (`ssh`, `mysql`, `http`) siguen sin revelarse nunca: no hay forma de pedir su valor, y pedirlo responde lo mismo
  que pedir un alias que no existe.
- Las credenciales `programa` viven en una **caja de programas** aparte de la bóveda: un archivo cifrado
  (XChaCha20-Poly1305) con una llave que está en la carpeta de estado del agente (usuario `santo`, modo 600). El
  agente la abre solo al arrancar: un sitio tiene que arrancar después de un reinicio sin que nadie apruebe nada.
- El programa pide por el socket local del agente (`{"op":"entregar","alias":"…"}`) y recibe el valor. Las
  librerías lo guardan en la memoria del proceso: un servicio Node pide una vez por proceso; un sitio PHP, una vez
  por petición web (PHP empieza de cero en cada una). Por eso **no hay tope de entregas**: tumbaría el sitio con
  visitas y a quien roba le basta una.
- Agregar, rotar, reanudar y quitar piden a la persona (la frase o el teléfono). Pausar no. Las entregas quedan en
  `santo registro`, sin el valor, agrupadas por alias y por minuto; el registro rota solo al llegar a 5 MiB.
- El proceso que pide tiene que tener el grupo `santo-uso`, y un proceso que ya corría antes de instalar (un
  gestor de procesos, PHP-FPM) no lo adquiere hasta reiniciarse entero: ver
  [`librerias/LEEME.md`](librerias/LEEME.md).
- No hay herramienta MCP ni subcomando que imprima el valor.

**Qué protege y qué NO.** Dicho sin adornos:

- Protege contra el repositorio publicado, el respaldo de la carpeta, el archivo leído por error y el historial.
- **No** protege contra código plantado en el mismo usuario: una credencial `programa` la puede pedir
  **cualquier programa que corra con tu usuario**, incluida la IA y un sitio comprometido de esa cuenta. Por eso lo
  que solo usa una persona o la IA se guarda con los otros tipos.
- Quien sea `santo` o root en el servidor puede leerlas: la llave de la caja de programas está en el servidor, y
  la frase de la bóveda y el teléfono no la protegen. Tu usuario normal no puede leer el archivo, solo pedir por
  el socket.
- Tampoco evita que el programa escriba la clave en un registro propio.
- Pausar no pide frase: código plantado en tu usuario puede pausar la credencial de un sitio y dejarlo sin clave
  hasta que una persona la reanude con la frase.
- El registro de entregas no dice qué proceso pidió (ver
  [Riesgos que quedan](local/instalar/LEEME.md#riesgos-que-quedan)).

**Estado.** Construida y probada: el agente, la línea de comandos, las dos librerías (PHP 8.2 o superior, y un
módulo ESM de Node; las dos sin dependencias) y el instalador, que las deja en `/opt/santo/librerias`. **En
servicio.** La guía de uso está en [`librerias/LEEME.md`](librerias/LEEME.md) y lo normativo en
[`protocolo/ESPECIFICACION.md`](protocolo/ESPECIFICACION.md), sección 15.

---

## Desarrollo

### Requisitos

| Qué | Versión |
|---|---|
| Node | 20 |
| TypeScript | 6.0.3 |
| vitest | 4.1.12 |
| ProVerif (solo para el modelo formal) | 2.05 |
| Chromium de Playwright (solo para `e2e/`) | `~/.cache/ms-playwright/chromium-1243` |

### Probar un paquete

```bash
cd nucleo            # o local, relevo, pwa, puerta
npm ci
npx tsc --noEmit     # tipos
npx vitest run       # pruebas
```

### La prueba de punta a punta

```bash
cd pwa && node construir.mjs          # la prueba usa pwa/dist tal cual
cd ../e2e && npm ci && npx vitest run
```

Cuatro pruebas: el teléfono del dueño (emparejar, desbloquear y aprobar un permiso), la puerta con un navegador real,
el equipo entrando por la puerta de punta a punta (`npm run test:equipo`; necesita también
`cd puerta && node calce/construir.mjs`) y los enlaces persona a persona con dos navegadores (`npm run test:enlaces`). Una quinta, `test/respaldo.test.ts` (equipos y aprobadores de respaldo con tres navegadores), necesita el servidor de
equipos, que no está en este repositorio: solo corre si la variable `SANTO_EQUIPOS` apunta a su carpeta, y si no se
salta. Detalle en [`e2e/LEEME.md`](e2e/LEEME.md).

### El modelo formal

```bash
protocolo/proverif/verificar.sh       # imprime OK o FALLA por archivo
```

### Reglas de la casa

- **Versiones exactas** en `package.json`, sin `^`.
- **Comentarios del código sin acentos**; todo lo visible, en español de Venezuela.
- **Un build a la vez** en el servidor.
- **La especificación manda:** si cambia algo criptográfico, primero cambia `protocolo/ESPECIFICACION.md`, sus
  vectores y su modelo.
- **`pwa/HASH`** tiene los hashes publicados del build de la app del teléfono (`app.js`, `sw.js`) y de la página de
  quien recibe un enlace (`recibir.js`). Si cambia la PWA, cambia el HASH.
- Los diseños y planes de construcción de cada fase son documentos internos y no están en este repositorio; lo
  que el programa cumple está en `protocolo/ESPECIFICACION.md` y en los LEEME.

---

## Instalación

La guía completa, con cada paso y su porqué, está en [`local/instalar/LEEME.md`](local/instalar/LEEME.md). En corto:

```mermaid
flowchart LR
    A["preparar.sh<br/>como tu usuario<br/>compila y arma la carpeta"] --> B["Copiar los scripts<br/>a una carpeta de root<br/>y leerlos"]
    B --> C["instalar.sh<br/>como root<br/>usuarios, /opt/santo, servicios"]
    C --> D["Apache (root)<br/>app.santoysena.app<br/>entero hacia el relevo"]
    D --> E["santo iniciar<br/>santo emparejar"]
```

| Queda instalado | Dónde |
|---|---|
| El programa | `/opt/santo` |
| El comando | `/usr/local/bin/santo` |
| El agente | servicio `santo-agente`, usuario `santo` |
| El relevo | servicio `santo-relevo`, usuario `santo-relevo`, `127.0.0.1:3050` |
| La app del teléfono | `https://app.santoysena.app/app/` (un `include` de Apache de root: [`relevo/instalar/LEEME-apache.md`](relevo/instalar/LEEME-apache.md)) |

Los scripts de root se niegan a correr si no están en una carpeta de root: así un usuario comprometido no puede
cambiarlos justo antes de que root los use.

---

## Documentos

| Documento | Para qué |
|---|---|
| [`protocolo/ESPECIFICACION.md`](protocolo/ESPECIFICACION.md) | El protocolo, byte por byte |
| [`protocolo/proverif/LEEME.md`](protocolo/proverif/LEEME.md) | Qué demuestra el modelo formal y qué no |
| [`local/instalar/LEEME.md`](local/instalar/LEEME.md) | Instalar, usar a diario y los riesgos que quedan |
| [`puerta/LEEME.md`](puerta/LEEME.md) | La puerta: cómo funciona, sus reglas y sus huecos |
| [`librerias/LEEME.md`](librerias/LEEME.md) | Las librerías PHP y Node: cómo se usan, qué protegen y qué no |
| [`e2e/LEEME.md`](e2e/LEEME.md) | Las pruebas de punta a punta |

---

## Licencia

Todo el repositorio se publica bajo **AGPL-3.0-only**: el texto está en [`LICENSE`](LICENSE) y cada paquete lo
declara en su `package.json`.
