export const AYUDA = `santo: usa credenciales por alias sin ver su valor (nivel Blindado).

Para la persona (piden la frase de la bóveda en tu terminal, nunca dentro de la IA). Escribe la
frase solo con /usr/local/bin/santo (ruta completa) desde una sesión SSH nueva: si algo tomó este
usuario, un «santo» falso en el PATH o un alias podría quedarse con ella.
  santo iniciar                         crea la bóveda (frase de 12 caracteres o más)
  santo desbloquear [--frase]           abre la bóveda (se bloquea sola a las 8 h o tras 2 h sin uso); con
                                        un teléfono emparejado lo apruebas en el teléfono, sin frase
  santo bloquear                        la cierra, borra los permisos y corta los usos en curso
  santo agregar <ssh|mysql|http|web> <alias> [--archivo ruta]
                                        agrega una credencial; el secreto se escribe sin eco o se lee
                                        del archivo (después ofrece borrarlo). «web» (para la puerta)
                                        pide dirección https, usuario, clave y semilla TOTP opcional;
                                        no se usa con santo ssh/mysql/http
  santo agregar [<alias>] [--desde <ruta>[:<entrada>]]
                                        deduce el tipo: --desde ~/.my.cnf[:grupo] (mysql), --desde
                                        ~/.ssh/config:<Host> (ssh con su llave), --desde <llave privada>;
                                        sin --desde pregunta «el destino» (usuario@host, URL https o mysql).
                                        Nunca ofrece borrar ~/.ssh/config ni un my.cnf con otros grupos
  santo generar mysql <alias-cpanel> [<alias-nuevo>] --usuario <nombre> --base <nombre> [--solo-lectura]
                                        crea un usuario MySQL por cPanel con la credencial http cpanel
                                        <alias-cpanel>; lo apruebas en el teléfono y la clave la ves ahí una
                                        sola vez. La bóveda la guarda como <alias-nuevo> o, si no lo dices,
                                        con el --usuario tal como lo escribiste. Permisos: SELECT con
                                        --solo-lectura; si no, SELECT, INSERT, UPDATE, DELETE (nunca ALL).
                                        Los nombres llevan el prefijo de la cuenta (usuario_) si no lo traen
  santo agregar programa <alias> [--archivo ruta]
                                        una clave para que la pida un programa tuyo con la librería
                                        (Secreto::get('alias')). Es el único tipo cuyo valor se entrega:
                                        la puede pedir cualquier programa que corra con tu usuario (también
                                        la IA y un sitio comprometido), sin permiso ni aprobación cada vez.
                                        Muestra ese aviso y hay que confirmarlo antes de escribir el valor
  santo rotar <alias> [--archivo ruta]  cambia el valor de una credencial de programa (frase o teléfono)
  santo pausar <alias>                  deja de entregar una credencial de programa (sin frase)
  santo reanudar <alias>                vuelve a entregarla (pide la frase)
  santo permitir <alias> [duración]     da permiso de uso: 30m, 2h, 90m... (2 h si no dices; máximo 12 h)
  santo politica <alias> [--horario "lun-vie 08:00-18:00"] [--tope N] [--siempre-telefono]
                        [--sin-horario] [--sin-tope] [--sin-siempre] [--quitar]
                                        reglas por credencial: un horario (hora del servidor), un tope de
                                        usos por hora (1 a 1000) o «pedir siempre» (cada uso lo aprueba el
                                        teléfono con su huella; admite un uso cada 20 segundos y no admite
                                        permisos). Sin opciones muestra la política; cambiarla se aprueba en
                                        el teléfono o con la frase; --quitar las quita todas
  santo revocar <alias>                 quita el permiso y corta los usos en curso de ese alias
  santo quitar <alias>                  borra la credencial (de la bóveda o de programa)
  santo lista                           alias, tipo, destino, permiso vigente y política; las de programa, si están
                                        activas o pausadas (nunca valores)
  santo estado                          estado de la bóveda y de los permisos
  santo registro [n]                    los últimos n usos y entregas a programas (20 si no dices)
  santo puerta                          si la puerta está conectada, su dominio y la jornada
                                        vigente (solo lectura, sin frase)

Con un teléfono emparejado y la bóveda abierta, santo agregar y santo rotar se aprueban en el teléfono,
sin frase.

Teléfono aprobador (también piden la frase en tu terminal):
  santo emparejar [nombre]              empareja un teléfono: muestra un código QR, lo escaneas con el
                                        teléfono y escribes aquí el código de 6 dígitos que te muestra
  santo dispositivos                    los teléfonos emparejados y su identificador
  santo olvidar <id>                    quita un teléfono: ya no abre la bóveda (tus respaldos
                                        anteriores todavía lo tienen)

Usos (los puede pedir la IA mientras haya permiso; sin permiso y con un teléfono emparejado, se pide
la aprobación en el teléfono y se espera hasta 60 s; aprobado, vale hasta que la bóveda se bloquee):
  santo ssh <alias> [comando remoto]
  santo mysql <alias> [-e SQL] [-N] [-B] [-t] [-v] [base]      (el SQL también por la entrada: santo mysql x base < consulta.sql)
      El SQL va tal cual al servidor (una o varias sentencias); los comandos del cliente mysql
      (connect, source, \r, \e...) no existen aquí. Salida por lotes con tabuladores;
      -N sin cabecera, -t en tabla, -v con «Query OK».
      La base es solo la base por defecto: el SQL puede tocar cualquier base que permitan los GRANT
      del usuario MySQL. Usa un usuario MySQL por credencial, con GRANT solo sobre lo que haga falta.
  santo mysqldump <alias> [--single-transaction] <base> > respaldo.sql
  santo http <alias> <MÉTODO> <ruta> [--cuerpo archivo|-] [--salida archivo] [--cabecera Nombre:valor]
      <ruta> es la ruta completa en el host, incluido el prefijo de la base: si la base es
      https://api.ejemplo.com/v1, se pide /v1/usuarios, no /usuarios.
      --cuerpo - lee el cuerpo de la entrada estándar. --salida guarda el cuerpo tal cual (sin tachar)
      en el archivo y deja en pantalla solo la línea «HTTP <estado>».

Archivos por SSH con rsync, scp y git (la envoltura ignora el host que le pasen):
  rsync -e "santo ssh-envoltura <alias>" -av carpeta/ servidor:/destino/
  GIT_SSH_COMMAND="santo ssh-envoltura <alias>" GIT_SSH_VARIANT=ssh git pull
      GIT_SSH_VARIANT=ssh hace falta para que git pase el puerto con -p y no con otras opciones.

Otros:
  santo agente                          el servicio (lo corre systemd como el usuario santo)
  santo mcp                             servidor MCP por stdio para la IA
  santo ayuda                           esta ayuda

Códigos de salida: el del uso; 1 si el agente rechaza; 2 si el comando está mal escrito o falta la
terminal; 130 si se corta con Ctrl+C.
`;
