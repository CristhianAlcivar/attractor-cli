# attractor-cli

Crea y mantiene agentes de [Attractor Agents](https://attractoragents.com) desde un archivo
`spec.json`, desde la terminal.

- **La spec es la fuente de verdad.** Si el agente no existe, lo crea; si existe, compara y
  solo cambia lo distinto: herramientas, base de conocimiento, tablas de datos, integraciones
  (Google Maps, web scraping), instrucciones y modelo. Después relee el agente y confirma que
  todo quedó enlazado.
- **Pruebas que verifican.** Cada spec trae casos con lo que se espera de la respuesta. Si uno
  falla, el comando termina con código 2, así que sirve en CI.
- **Perfiles como la CLI de Genesys.** Te conectas una vez con `attractor login` y eliges la
  empresa con `--profile`.
- **Incluye un plugin para Claude** (y el skill para Kiro o ChatGPT) que te ayuda a diseñar el
  agente y escribe la spec por ti. Ver **Usarlo con Claude**.

Sin dependencias. Requiere Node.js 18 o superior.

## Instalación

```bash
npm install -g github:CristhianAlcivar/attractor-cli
attractor help
```

O clonando el repositorio:

```bash
git clone https://github.com/CristhianAlcivar/attractor-cli.git
cd attractor-cli
npm install -g .
```

Para desinstalar: `npm uninstall -g attractor-cli`.

## 1. Crea una aplicación API en Attractor

En el panel: **Configuración → Usuarios y permisos → Aplicaciones API → Crear**. Asígnale un
rol con estos permisos:

| Módulo | Permisos |
|---|---|
| SERVICE, PROMPT, CONFIGURATION, DATA ACTION | leer, crear, editar |
| KNOWLEDGE | leer, crear |
| PROVIDER, MODEL, WORKSPACES | leer |
| DATA TABLES | leer, crear, editar (si la spec usa `data_tables` o `testing.reset_tables`; leer también para comprobar `query_data_table`/`upsert_data_table_row` en el lienzo) |
| TOOL LOGS | leer (`expect.called_tool`/`not_called_tool`, `attractor logs`, `chat --tools`, las herramientas de cada turno en las pruebas y los timeouts en `doctor`) |
| ANALYTICS | leer (`attractor trace` y `chat --trace`: la ruta elegida y el motivo técnico cuando falla un trabajador. Imprescindible para depurar un agente con lienzo) |
| AGENT ERRORS | leer (opcional: `attractor errors`, el resumen de dónde se equivoca el agente. Está en el grupo «Agentes e IA» de Roles; por defecto solo lo tiene el Super Administrador) |
| CHANNEL | leer (opcional: para `attractor channels`) |

Copia el **client ID** (`atr_…`) y el **client secret** (`atrs_…`). El secret se muestra una
sola vez.

`attractor doctor <spec.json>` comprueba DATA TABLES, TOOL LOGS, ANALYTICS y AGENT ERRORS y dice qué se pierde
sin cada uno (el resto se nota en el primer `apply`).

## 2. Conéctate

```bash
attractor login
```

Te pide la URL de la plataforma (por defecto `https://attractoragents.com`; basta el dominio), el
client ID y el secret. El secret no se muestra mientras lo escribes. El comando valida la
credencial y guarda un perfil. Si la organización tiene varios workspaces, puedes fijar uno; con
Enter se usa el workspace por defecto.

| Comando | Qué hace |
|---|---|
| `attractor login [--profile <nombre>]` | Crea o reemplaza un perfil |
| `attractor profiles` | Lista los perfiles (`*` = por defecto). Nunca muestra el secret |
| `attractor use <perfil>` | Cambia el perfil por defecto |
| `attractor whoami [--profile p]` | Comprueba que la credencial funciona |
| `attractor logout [<perfil>]` | Borra el perfil de este equipo |

## 3. Escribe la spec

```bash
attractor init mi-agente
```

Crea `mi-agente/spec.json` con un ejemplo completo y el schema (`agent-spec.schema.json`), para
que tu editor autocomplete y valide los campos.

```json
{
  "$schema": "./agent-spec.schema.json",
  "name": "Stela",
  "objective": "Responder preguntas sobre productos, horarios y estado de pedidos.",
  "instructions": "Eres Stela... Si no sabes algo, dilo y ofrece un asesor.",
  "model": { "provider": "OpenAI", "name": "gpt-4.1-mini" },
  "knowledge_base": {
    "name": "KB Stela",
    "files": ["./preguntas-frecuentes.pdf"]
  },
  "tools": [
    {
      "name": "consultar_pedido",
      "description": "Úsala cuando el cliente pregunte por el estado de su compra.",
      "method": "GET",
      "url": "https://api.tu-empresa.com/pedidos/{numero}",
      "input": [{ "name": "numero", "type": "string", "required": true }]
    }
  ],
  "tests": [
    { "message": "¿A qué hora abren el sábado?", "expect": { "contains_any": ["9:00"] } },
    { "message": "¿Cuánto cuesta el envío a Marte?", "expect": { "refuses": true } }
  ]
}
```

| Campo | Para qué |
|---|---|
| `name`, `objective` | Obligatorios. El nombre identifica al agente: volver a aplicar la spec lo actualiza |
| `instructions`, `tone`, `constraints`, `initial_message` | Comportamiento (system prompt) |
| `model`, `temperature` | `{provider, name}` o `{code}` |
| `knowledge_base` | KB nueva (`files`, `texts`, `articles`) o existente (`code`) |
| `data_tables` | Tablas de datos desde `.csv`/`.tsv`/`.xlsx` (`name`, `csv`, `searchable_columns`) o existentes (`code`) |
| `tools` | Acciones de datos: llamadas HTTP que el agente puede hacer |
| `integrations` | `google_maps` (`api_key_env`, `region`, `language`, `rate_limit_per_minute`) y `scrape` (`allow_hosts`, `timeout_ms`) |
| `channel` | Canal donde desplegarlo (uuid; lo ves con `attractor channels`). Sin él no se despliega |
| `flow` | Ruta al lienzo (JSON de `attractor flow get`). Se valida y se guarda en `flowData` y `flow_data` |
| `skills` | Skills del catálogo por código (`["commercial-intelligence", "product-discovery"]`) u objetos `{ skill, enabled, priority, config }`. Es el conjunto completo: apply quita los que no estén. Sin el campo no se tocan |
| `memory` | Memoria del cliente (`enabled`, `retention`, `use_in`, `identify_by`, `custom_label`, `variable_names`) y de la conversación (`window`) |
| `humanized_chat`, `hide_ids_from_ai`, `trace_enabled` | Respuestas en varias burbujas (WhatsApp), ocultar cédulas/RUC al modelo, traza detallada |
| `knowledge_graph`, `callbacks`, `channel_handoff`, `idle_followup` | Grafo de conocimiento, devolución de llamadas y aviso al equipo, cambio de canal, seguimiento si el cliente no responde |
| `tests` | Casos con `expect`: `contains`, `contains_any`, `not_contains`, `matches`, `refuses`, `max_chars`, `called_tool`, `not_called_tool`, `max_seconds`; `new_conversation` por caso |
| `testing` | `runs`, `pass_threshold` (por defecto 2 de 3), `show_tools`, `show_tokens`, `reset_tables` y `voice` (pruebas con Piper) |

Todos los campos están descritos en [`agent-spec.schema.json`](agent-spec.schema.json).

**Tablas de datos:** con `code` se enlaza una tabla del panel; sin él se busca por nombre y se
crea o actualiza desde el archivo (máx. 5000 filas y 30 columnas). `agent_access` (`none`,
`read`, `read_write`) se aplica también a una tabla con `code`: apply cambia su acceso y lo
muestra en el plan. La tabla es del workspace, así que el cambio vale para todos los agentes que
la usan. El agente recibe `query_data_table` si ve alguna tabla y `upsert_data_table_row` solo
si alguna que ve es `read_write`. El agente busca por
**coincidencia exacta** en `searchable_columns`: usa una columna normalizada, como `ciudad` en
minúsculas, y deja que el modelo compare el resto.

**Integraciones:** se combinan con las que el agente ya tenga (no se borra el disparador HTTP ni
otras). La key de Google Maps no va en la spec: `api_key_env` es el nombre de la variable de
entorno (o del `.env` junto a la spec) que la tiene. La CLI valida que empiece por `AIza` y nunca
la imprime. Si la variable no está definida y el agente ya tiene key, se deja la que tiene y solo
se avisa (así puedes publicar un cambio de instrucciones sin la key a mano); falla solo si el
agente tampoco tiene key.

```json
"integrations": {
  "google_maps": { "api_key_env": "GOOGLE_MAPS_API_KEY", "region": "ec" },
  "scrape": { "allow_hosts": ["tu-empresa.com"] }
}
```

**Memoria:** no va en el prompt sino en el perfil del agente (`/api/service/:code/profile`) y se
aplica en vivo, sin publicar. Sin configurarla, la memoria del cliente ya está **encendida** (30
días, en todas las conversaciones, reconociendo por todos los datos) y se guarda por
organización: lo que recuerda un agente lo ven los demás. La CLI solo toca lo que la spec trae y
conserva el resto del perfil.

Para cambiar solo la memoria del cliente, sin correr `apply` ni tocar el prompt o el lienzo:

```bash
attractor memory "Mi agente"                          # estado
attractor memory "Mi agente" off --especialistas      # apaga el raíz y los de su lienzo
attractor memory "Mi agente" on --dry-run             # qué cambiaría
```

`off` apaga solo la memoria entre conversaciones; la de la conversación actual sigue igual.

```json
"memory": {
  "customer": {
    "enabled": true,
    "retention": "30d",
    "use_in": ["inbound_messages", "inbound_calls"],
    "identify_by": ["channel", "cedula", "phone"],
    "variable_names": { "phone": ["numero_llamante"] }
  },
  "conversation": { "window": 8 }
}
```

`retention` va de `1h` a `8760h` o de `1d` a `365d`. `use_in`: `inbound_messages`,
`campaign_messages`, `inbound_calls`, `outbound_calls` (para no usarla, `enabled: false`).
`identify_by`: `channel`, `cedula`, `phone`, `email`, `custom` (con `custom_label`, p. ej.
«número de socio»). `variable_names`: hasta 5 nombres por dato que tu flujo ya manda.

**Base de conocimiento:**
- Los **archivos** (pdf, docx, txt, md, html) y los **textos** van completos al contexto del
  agente, hasta unos 60.000 caracteres en total.
- Los **artículos** se parten en fragmentos para buscar en contenido largo.
- Si la KB ya existe, no se le vuelven a subir documentos: cámbialos desde el panel.

## 4. Consulta tus agentes

```bash
attractor list                        # todos los agentes, agrupados por workspace
attractor list --workspace Ventas     # solo un workspace
attractor list --search stela --json  # filtrar y obtener JSON
```

Muestra el nombre, la versión publicada, el código y los canales de cada agente.

Para desplegar un agente necesitas el uuid del canal. Los canales se conectan en el panel; con
la CLI los ves:

```bash
attractor channels                    # nombre, proveedor (WHATSAPP, WEBCHAT…), tipo y uuid
attractor channels --search ventas    # filtrar por nombre
attractor channels --json
```

Copia el uuid en `"channel"` de la spec. Requiere el permiso CHANNEL (leer).

## 5. Aplica

```bash
attractor apply mi-agente/spec.json --dry-run   # qué crearía o cambiaría; no escribe nada
attractor apply mi-agente/spec.json             # aplica, publica si algo cambió y corre las pruebas
attractor apply mi-agente/spec.json --test-only # solo las pruebas, contra la versión publicada
attractor apply mi-agente/spec.json --test-only --runs 3   # cada caso debe pasar 2 de 3
attractor apply mi-agente/spec.json --test-only --voice    # pruebas por voz con Piper
attractor apply mi-agente/spec.json --test-only --tokens   # tokens de cada turno y el total
attractor apply mi-agente/spec.json --profile acme
```

Tras publicar (`apply` o `flow apply`), la versión anterior puede seguir respondiendo alrededor de
un minuto; el CLI lo avisa. Si la spec tiene pruebas, `apply` espera 61 s antes de correrlas cuando
acaba de publicar sobre una versión anterior (no con un agente nuevo ni con `--test-only`).

| Código de salida | Significado |
|---|---|
| `0` | Todo bien |
| `1` | Error (spec inválida, credenciales, API) |
| `2` | Alguna prueba falló o algo de la spec no quedó enlazado al agente |

Después de aplicar, la CLI relee el agente y confirma que cada acción de datos, tabla, KB e
integración quedó enlazada. Algunas escrituras de la API responden 400/500 y aun así guardan: la
CLI espera unos 2 s, relee y solo falla si lo guardado no coincide con lo enviado
(`ATTRACTOR_VERIFY_DELAY_MS` cambia la espera).

### Pruebas

Las pruebas usan el disparador HTTP del agente: la CLI lo enciende si está apagado, sin token o
en modo callback, y al terminar lo deja como estaba. `"http_trigger": { "keep": true }` lo deja
encendido; `"keep": false` lo apaga al terminar `apply`, haya pruebas o no y aunque ya estuviera
encendido. `attractor trigger <agente>` muestra su estado y `attractor trigger <agente> off` lo
apaga (relee hasta verlo apagado: justo después de guardar, la API puede devolver el valor
anterior).

- Los casos de una corrida comparten conversación. `"new_conversation": true` en un caso empieza
  una nueva desde ahí.
- `--runs N` (o `testing.runs`) repite la suite con conversaciones nuevas; un caso pasa si aprueba
  `pass_threshold` de las corridas (por defecto 2 de 3), porque el modelo no responde siempre igual.
- `--tokens` (o `"testing": { "show_tokens": true }`) muestra lo que consumió cada turno
  (entrada, salida, total y modelo) y al final el total de la suite, con el promedio por turno y,
  con `--runs`, el de cada corrida. Sale del `usage` que ya trae la respuesta del disparador; en
  un agente con lienzo es la suma del router y de los especialistas de ese turno. Sirve para
  comparar el costo antes y después de cambiar las instrucciones, la KB o el modelo.
- `expect.called_tool` exige que el agente haya usado esa herramienta y `expect.not_called_tool`
  que **no** la haya usado en ese turno (p. ej. `bloquear_tarjeta` antes de que el cliente
  confirme). El disparador no devuelve trazas: la CLI lo comprueba en los logs de herramientas
  (permiso TOOL LOGS). Sin ese permiso el caso queda «no verificable» (aviso, no falla).
- **Agente con lienzo:** las pruebas van al agente raíz y la CLI busca las herramientas en los
  registros del raíz y de sus especialistas, así que `called_tool`/`not_called_tool` en las
  pruebas del raíz ven lo que hizo cada especialista dentro del lienzo. Con `flow` en la spec (o
  `"testing": { "show_tools": true }`) cada turno muestra sus herramientas y el handoff. Prueba el
  comportamiento en el raíz: un especialista se comporta distinto dentro del lienzo que suelto.
- **Especialista que solo trabaja dentro de un lienzo:** suelto no recibe el contexto compartido
  ni las reglas del lienzo, y sus pruebas fallan aunque allí funcione. Con
  `"testing": { "via": "<agente raíz>" }` cada mensaje va al disparador del raíz y llega al
  especialista por el lienzo (los casos incluyen los turnos que llevan hasta él). Si `apply`
  acaba de cambiar el especialista, espera 60 s: la plataforma lo guarda en caché. Sin `via`,
  `apply` avisa cuando el agente es especialista en el lienzo de otro.
- **Agente que escribe en una tabla** (`upsert_data_table_row`): lo que escribe una corrida lo ve
  la siguiente (p. ej. la tarjeta ya figura bloqueada). `testing.reset_tables:
  [{ "code": "<uuid>", "csv": "clientes.csv" }]` devuelve sus filas a las del archivo antes de
  cada corrida, sin enlazar la tabla al agente. Exige DATA TABLES (leer y editar); sin él avisa y
  las pruebas siguen.

### Pruebas por voz con Piper

Con `--voice` (o `"testing": { "voice": { "enabled": true } }`), Piper dice el mensaje del
cliente, la respuesta se revisa para voz (sin markdown, listas, URLs ni emojis), Piper la dice y
se mide cuánto dura (`expect.max_seconds`). Los WAV quedan en `voz-pruebas/` junto a la spec.

```bash
# Piper local, desde el monorepo de Attractor
cd piper-service && docker compose up -d        # http://localhost:8100
attractor apply spec.json --test-only --voice
```

| Variable | Para qué |
|---|---|
| `PIPER_URL` | URL de piper-service (por defecto `http://localhost:8100`) |
| `ATTRACTOR_STT_URL` | Opcional: speech-service (`POST /stt`). Con ella el agente recibe lo que el STT entendió del audio, como en una llamada; sin ella recibe el texto original |

`testing.voice` admite `voice` (voz o alias de Piper, p. ej. `daniela`), `speed`, `language`,
`out_dir`, `stt_url_env` y `strict` (`false`: los problemas para voz son avisos).

## 6. Revisa sin cambiar nada

```bash
attractor doctor mi-agente/spec.json
```

Comprueba el token, el workspace, que el agente exista, el disparador HTTP, que cada acción y
tabla exista y esté enlazada (y si su acceso coincide con `agent_access`), si la aplicación API
puede leer las tablas (permiso DATA TABLES), las integraciones (si el agente tiene key de Maps, si tu variable
está definida y es válida, los dominios de scraping) y si hay cambios sin publicar. No imprime
secretos: de keys y tokens solo dice el largo. Sale con `1` si hay algo que corregir.

También revisa:
- **Que la URL de cada acción responda a tiempo**: la prueba desde tu máquina con `HEAD` (no
  ejecuta la acción) y el `timeout` de la acción, y mira en los logs de la plataforma de los
  últimos 7 días cuántas llamadas dieron timeout. Un host puede responder desde tu Mac y no desde
  la plataforma (`mcp_call_error: timed out`): eso sale como error.
- **El lienzo** (el de `flow` o el que tenga el agente): rutas, aristas y que cada nombre de
  `allowedTools` exista en el especialista del subflow.

### De dónde salen las credenciales

1. Con `--profile <nombre>`, ese perfil.
2. Si no: las variables `ATTRACTOR_BASE_URL`, `ATTRACTOR_CLIENT_ID`, `ATTRACTOR_CLIENT_SECRET`
   y `ATTRACTOR_WORKSPACE` (opcional) del entorno.
3. Si no: un archivo `.env` junto a la spec, con esas mismas variables.
4. Si no: el perfil de `ATTRACTOR_PROFILE` o el perfil por defecto.

En CI, sin consola interactiva:

```bash
ATTRACTOR_CLIENT_SECRET=... attractor login --url https://attractoragents.com --client-id atr_... --profile ci
# o directamente las variables ATTRACTOR_* y: attractor apply spec.json
```

## 7. Lienzo, conversación y registros

```bash
attractor flow get "Mi agente" > lienzo.json      # o --out lienzo.json
attractor flow check lienzo.json                  # valida sin escribir
attractor flow apply lienzo.json --dry-run        # qué nodos y aristas cambian
attractor flow apply lienzo.json                  # guarda flowData y flow_data iguales y publica
```

`flow get` agrega `"agent"` al JSON para que `flow apply` sepa a qué agente va (o pásalo como
segundo argumento). `flow check` y `flow apply` comprueban que cada nombre en `allowedTools` de un
subflow sea una acción de datos del especialista (`agentId`) o una herramienta de la plataforma
que ese especialista tenga activa (las de Maps con key, `search_knowledge` con KB,
`registrar_callback` con callbacks, `recall_customer` con la memoria del cliente, las de cada
integración…; la lista completa está en `lib/flow.mjs`). Cada subflow corre solo con las
herramientas de su especialista: un nombre que no tiene se descarta sin avisar y el subflow no
puede usarlo. La estructura (rutas, `fallbackRoute`, `workerName`, aristas, ciclos) la revisa la
propia plataforma con `POST /api/prompt/flows/validate`. `--no-publish` guarda sin publicar;
`--force` aplica con errores.

Además, `flow check` avisa de estos casos, que la plataforma no revisa:

- **`requires` («solo si») de una ruta**: la ruta no existe mientras no se cumpla. Lo aplica
  agents-ai, pero `POST /api/prompt/flows/validate` no lo revisa. La CLI avisa si la expresión no
  se puede evaluar (con la gramática de `condition_eval.py`: `shared.x == true`, `has()`,
  `any_of()`, `and`/`or`/`not`…), porque entonces la ruta queda bloqueada siempre. También avisa si
  está en la ruta de respaldo (ahí se ignora), si la descripción dice «solo si» y la ruta no
  tiene `requires`, o si usa una variable `shared.x` que ningún nodo escribe (`outputMapping` de
  un subflow, `extractableVariables` de un router o `resultKey` de un trabajador interno): esa
  ruta quedaría bloqueada para siempre.
- **Pregunta literal limitada por otra regla**: las instrucciones de un especialista dan entre
  comillas una pregunta con opciones («¿crédito o débito?») y otra regla la limita («SOLO existe
  si…», «NUNCA preguntes…»). El modelo tiende a copiar la pregunta y saltarse la condición. Es una
  heurística: no avisa si la pregunta ya va precedida de su caso («A) Las dos activas: pregunta…»).
- **Ruta y arista a nodos distintos**: el router va a `routes[].targetNodeId`, no a la arista
  (el editor las enlaza por `condition` = `key` de la ruta, o por `priority`). Si cambias
  `edges[].to`, `flow apply` (y `apply` con `spec.flow`) copia el nuevo destino a la ruta y al
  archivo; `flow check` solo avisa. Una arista del router que no corresponde a ninguna ruta
  también se avisa: el router no la usa.
- **Especialista con tablas que el nodo no autoriza**: si `allowedTools` está vacío y el
  especialista ve tablas de datos, el aviso las nombra y pide agregar `query_data_table` (y
  `upsert_data_table_row` si alguna es `read_write`). Si el nodo autoriza otras herramientas pero
  ninguna de tablas, solo avisa cuando las tablas están enlazadas al especialista
  (`answers.data_tables`).
- **Copia de instrucciones vieja**: cada subflow guarda en `agent.instructions` una copia de las
  instrucciones de su especialista. La ejecución usa las del especialista, pero el editor muestra
  la copia y, si alguien guarda el nodo, la escribe sobre el especialista. Después de cambiar un
  especialista, `attractor flow apply lienzo.json --refresh-agents` copia sus instrucciones al
  lienzo (y al archivo).
- **`requiresApproval` sin nodo Aprobación**: esas herramientas se le quitan al trabajador hasta
  que un nodo `approval` con esa herramienta en `approval.tools` las conceda. Un «sí» dicho al
  especialista no las concede, así que la herramienta nunca corre. Es error.
- **Escritura con confirmación**: si un subflow tiene una herramienta que escribe (acción con
  `permission` WRITE, DELETE o EXTERNAL_ACTION, o `upsert_data_table_row`) y su especialista pide
  confirmación, la pregunta cierra el turno y la herramienta corre en el turno del «sí».
  Pruébalo con dos turnos seguidos y `expect.called_tool` en el segundo.
- **Memoria del cliente por defecto**: el raíz o un especialista sin política de memoria la tiene
  encendida, y como se guarda por organización puede mezclar datos de clientes distintos.
- **`calculate_route` sin `compare_routes`**: calcula una ruta por llamada y cada especialista
  tiene 6 vueltas por turno (una herramienta por vuelta; `limits.maxIterations` del nodo lo sube
  hasta 24). Comparar varias agencias agota las vueltas y termina en `worker_no_result`.
  `compare_routes` compara hasta 25 destinos en una llamada.
- **Ejemplos con datos reales en las instrucciones** (nombres de agencias, barrios): el modelo
  los repite como si los hubiera dicho el cliente. Con permiso DATA TABLES compara con las filas
  de sus tablas; sin él, busca nombres propios después de «por ejemplo» o «ej.».

```bash
attractor chat "Mi agente" --tools                # conversa por turnos, mismo user_id
attractor chat "Mi agente" --message "Hola"       # un solo turno
attractor logs "Mi agente" --since 2h --errors    # registros de herramientas
attractor trace <conversación> --errors           # por qué falló un trabajador del lienzo
attractor errors "Mi agente" --since 7d           # dónde se equivoca: resumen del rango
```

`chat` usa el disparador HTTP (versión publicada), lo enciende si hace falta y lo deja como
estaba al salir. Cada turno muestra `status`, si pidió pasar a una persona (`handoff`), la
conversación y la respuesta; con
`--tools`, las herramientas del turno con argumentos, errores y duración, y con `--trace` la traza
del turno (router, trabajadores, herramientas). Con `--tokens`, los tokens de cada turno y, al
salir, el total de la sesión. Si la respuesta es la genérica de fallo («Tuve un
problema técnico…»), muestra sin pedirlo el motivo técnico. `/nuevo` empieza otra
conversación y `/salir` (o Ctrl+D) termina. También lee líneas por tubería:
`printf "hola\nsí" | attractor chat "Mi agente"`.

`logs` lee `GET /api/tool-logs` (permiso TOOL LOGS): `--since` acepta `30m`, `2h`, `1d` o una
fecha ISO; `--tool`, `--errors`, `--limit` y `--json` filtran. Si el agente tiene lienzo, suma los
registros de sus especialistas y marca de qué agente es cada uno (`--solo-raiz` para no hacerlo):
en producción lo que hace un subflow queda con el raíz, pero el código de la plataforma lo llama
con el especialista, así que la CLI consulta los dos. La memoria del cliente
(`recall_customer`/`remember_customer`) no deja registros.

`trace` lee la traza que el panel muestra en el detalle de la conversación
(`GET /api/analytics/<conversación>/events`, permiso ANALYTICS de lectura en el rol). Cuando un
trabajador falla, su evento trae el motivo técnico (`errorCode` y mensaje); los argumentos y
salidas solo aparecen si el agente tiene `trace_enabled`. El id de la conversación sale en
`chat` como `conv:`.

`errors` resume el tablero «Errores del agente» del panel (`GET /api/agent-errors/…`, permiso
AGENT ERRORS de lectura): turnos que la plataforma dio por fallidos y por qué, turnos que pidieron
revisión humana, herramientas que fallan (las acciones de datos aparte, con su último error),
turnos en los que el router no encontró ruta, y en voz y flujos guiados lo que no entendió. Por
defecto los últimos 7 días (`--since 30d` o una fecha ISO; máximo 92 días). Con lienzo consulta
también cada especialista (`--solo-raiz` para no hacerlo); sin agente resume toda la
organización y lista los agentes con más problemas. `--json` da los datos completos. Es un
resumen: el detalle fila por fila sigue en `logs` y `trace`. Las acciones de datos solo se
separan del resto de herramientas en las llamadas posteriores al 9 de diciembre de 2026.

### Skills

```json
"skills": ["commercial-intelligence", "product-discovery"]
```

Los códigos son los del catálogo (panel: **IA y automatización → Skills**). La lista es el
conjunto completo: `apply` deja exactamente esos skills y **quita** los que el agente tenga
asignados en el panel y no estén en la spec; sin el campo no toca nada. `--dry-run` muestra qué
agregaría, quitaría o cambiaría. Un código que no existe detiene `apply` antes de escribir nada y
sugiere los parecidos. Se aplican en vivo: no cambian la versión ni obligan a publicar.

Un código como texto deja el skill activo y conserva la prioridad y la config que ya tuviera. Para
fijarlas, usa un objeto: `{ "skill": "product-discovery", "enabled": false, "priority": 80,
"config": { … } }` (`config` con la forma de la plataforma, p. ej. `settings` de
`commercial-intelligence`).

`doctor` comprueba que existan en el catálogo, qué cambiaría `apply` y, con la misma regla que el
panel, si a un skill activo le falta una herramienta para lo que pide (sin ella avisa y no hace
esa parte) o un permiso, cuando el agente restringe permisos. Si la spec no declara skills,
revisa los que el agente ya tiene.

## Usarlo con Claude

El skill `ai-agent-builder` diseña el agente contigo (objetivo, instrucciones, herramientas, base
de conocimiento, guardrails y pruebas), escribe la `spec.json` y la aplica con esta CLI. Funciona
con tu suscripción de Claude: no necesitas una llave de API de Anthropic.

### Claude Code (recomendado)

Este repositorio es un plugin de Claude Code. Dentro de una sesión de Claude Code:

```
/plugin install attractor-cli --marketplace CristhianAlcivar/attractor-cli
```

En versiones anteriores a la 2.1.275, en dos pasos:

```
/plugin marketplace add CristhianAlcivar/attractor-cli
/plugin install attractor-cli@attractor
```

O desde la terminal: `claude plugin marketplace add CristhianAlcivar/attractor-cli` y
`claude plugin install attractor-cli@attractor --scope user`.

Luego pídele, por ejemplo: «créame un agente que se llame Stela y responda con estas preguntas
frecuentes». El skill también se puede llamar directamente con `/attractor-cli:ai-agent-builder`.
Instala también la CLI (sección **Instalación**) y conéctate con `attractor login` en tu
terminal: Claude la usa para crear el agente.

Para recibir versiones nuevas: `/plugin marketplace update attractor`.

### Claude en la web o en la app de escritorio

1. Descarga [`dist/ai-agent-builder.zip`](dist/ai-agent-builder.zip).
2. En Claude: **Customize → Skills → + → Create skill → Upload a skill** y sube el ZIP.
   Según el plan, el menú puede aparecer como **Settings → Capabilities**.
3. Actívalo y pídele que diseñe tu agente.

En la web, Claude no puede llamar a la API de Attractor porque su entorno solo permite salir a
ciertos dominios. Te entrega la `spec.json` y tú la aplicas en tu equipo con
`attractor apply spec.json`.

### Kiro, ChatGPT y otros

Ver [`platform-usage.md`](skills/ai-agent-builder/references/platform-usage.md).

## Qué no cubre todavía

Se configura en el panel:
- agentes de voz en telefonía o salientes;
- sincronización de la base de conocimiento con Microsoft 365 o SFTP;
- la especialización y el resto del perfil del agente (la spec maneja los skills y la memoria);
- perfiles de autenticación de las acciones de datos. Créalos en el panel y referéncialos con
  `auth_profile`;
- integraciones distintas de Google Maps y Web scraping (SMTP, Google Sheets, Slack, base de
  datos…).

## Seguridad

- Los perfiles se guardan en `~/.attractor/config.json`, o en `$ATTRACTOR_CONFIG_DIR`. Igual
  que en otras CLI (`gc`, `aws`), el secret queda en texto plano dentro de tu carpeta de
  usuario. En Linux y macOS el archivo se crea con permisos 600.
- Usa una aplicación API por empresa, con un rol que solo tenga los permisos de la tabla de
  arriba.
- Si un equipo se comparte o se pierde, regenera el secret desde el panel. `attractor logout`
  solo borra la copia local.
- No pongas secretos en la spec ni la subas a un repositorio con un `.env`. El `.gitignore` de
  este repositorio ya excluye los `.env`. La key de Google Maps va en una variable de entorno
  (`api_key_env`); la spec rechaza `api_key` en claro.

## Desarrollo

```bash
npm test   # pruebas unitarias con fetch simulado (node --test), sin red
```

## Licencia

[MIT](LICENSE)
