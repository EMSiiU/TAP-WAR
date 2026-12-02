# Estado actual de TAP-WAR

Actualizado el 27 de noviembre de 2026. Este documento resume el alcance implementado y la evidencia disponible; no sustituye la aceptación del equipo ni el estado del Project.

## Funcionalidad implementada

| Área | Comportamiento |
| --- | --- |
| Salas múltiples | Creación dinámica de salas públicas (listadas en `GET /api/rooms`, tanto en espera como en curso) o privadas por código de 6 caracteres; permite unirse a partidas ya iniciadas mientras existan plazas, con limpieza automática al vaciarse |
| Modos de juego | Tres modos competitivos autoritativos (**Todos contra todos** `ffa`, **Duelo por equipos** `tdm` sin fuego amigo y **Juego de armas** `gungame`) más **Campo de tiro** (`practice`), modo individual de práctica en mapa pequeño (`desert` o `industrial`) con 4 NPCs fijos/patrulleros, 5 estaciones de power-ups con reaparición cada 4 s, modal *Arsenal de práctica* (`B` / botón `Arsenal`) con las 10 armas y utilidades, y números flotantes de daño aislado de `/api/rooms` y rankings |
| Capacidad y mapas | Tres tamaños sincronizados: 4 jugadores (Pequeño `1024×768`), 10 (Mediano `1600×1152`) y 20 (Grande `2240×1600`), con cámara seguidora y minimapa en todos los tamaños |
| Escenarios | Cantera del desierto y Planta industrial en las tres capacidades, con planos previos y escenario sincronizado por el servidor |
| Geometría de mapas | Catálogo compartido para arte y colisiones; spawns de jugadores, armas, power-ups y punto dorado verificados y conectados |
| Controles | Detección automática del modo por defecto según dispositivo (PC/laptops con pantalla táctil o monitor táctil usan teclado y ratón por defecto; teléfonos y tablets usan táctil por defecto, siempre alternable con `Táctil ON/OFF`). Controles de PC personalizables en popup modal (`KeybindingsModal`, incluyendo `emote3` = `3`) con leyenda solo en sala de espera y marcador en vivo con `Tab` / botón `Marcador`; controles táctiles estilo Brawl Stars (`20 px` arrastre / `14 px` cancelación, `DASH` a la derecha, botón de estadísticas junto a `Menú` y bandeja de hasta 3 emotes) personalizables y redimensionables por orientación desde `TouchLayoutEditorModal`. Persistencia en Supabase por cuenta y dispositivo (`user_device_controls`, UUID + `desktop`/`mobile`/`tablet`) con respaldo inmediato en `localStorage`; mandos USB/Bluetooth (Gamepad API) |
| Arena | Movimiento analógico/digital con predicción local y reconciliación suave (`LocalPlayerPredictor`), dash (hasta 5 cargas, recarga automática de 1 cada 10 s con barra inferior de progreso), colisiones (incluyendo intersección analítica segmento-AABB), hitbox de daño centrado en el torso (`23 px` de radio en `y - 20 px`), spawns aleatorios escalados por jugadores y combate autoritativo |
| Red y rendimiento | Esquema binario compactado (`float32`/`int16`/`uint16`/`uint8`), proyectiles extrapolados en cliente sin reenviar `(x, y)` por tick, `StateView` con `lastInputSeq` privado y culling espacial de balas/explosiones en mapas mediano y grande, temporizadores cuantizados, desacoplamiento de React (`hudState`) respecto a Phaser, minimapa estático y culling de VFX/SFX fuera de cámara |
| Combate | Diez armas (`shotgun` con 4 perdigones y dispersión de `6°`, `sniper = 100`, `axe = 90`, `launcher` con explosión animada, radio de `128 px` y daño por distancia), melé rápido incluso con arma de fuego equipada, cargador extra + recarga manual, daño, bajas y reaparición |
| Emotes | Emotes predeterminados (`1` / `2`) más un tercer espacio personalizado (`3` / toque móvil): el cliente recorta y convierte la imagen subida a sticker WebP `128×128`, reemplaza conservando un único archivo por cuenta en el bucket privado `emotes` (`custom_emote_path` vía `supabase/migrations/20261127000100_custom_emotes.sql`), y el servidor valida cabecera WebP (`RIFF`/`WEBP`) y transmite el sticker por `sessionId` sin exponer UUID de cuenta |
| Power-Ups | Apariciones aleatorias libres de obstáculos (más frecuentes con más jugadores): cargadores, botiquines (+50 HP), escudos temporales de 5 s (no se quitan con disparos, solo al expirar), recargas de dash (+1 hasta 5) y Power-Up Dorado único por partida cerca del final (resaltado en minimapa; 100 HP, escudo y munición infinita por 15 s) |
| Partida | Inicio manual del anfitrión con dos participantes, entrada en curso habilitada, 300 segundos o meta del modo; empate, abandono, resultados y revancha; menú personal sin pausa global |
| Acceso | Registro/login por correo y contraseña, Google y restauración de sesión; contraseña de al menos 8 caracteres |
| Perfil inicial | Elección obligatoria de username después de autenticar y antes del lobby |
| Mi perfil | Edición de username y foto opcional, con subida, reemplazo y eliminación |
| Preferencias | Personaje, arma y mira persistentes por cuenta |
| Servidor | Token verificado, nombre obtenido del perfil y rechazo de cuentas anónimas o incompletas |
| Sesiones | Salir de arena conserva la cuenta; cerrar sesión desconecta el juego; vencimiento y renovación del token |
| Panel Admin | Centro de monitoreo en tiempo real (`/api/admin/*`) protegido por `profiles.is_admin` o `ADMIN_USER_IDS`/`ADMIN_USERNAMES`: gráficas de CPU, memoria RSS/Heap, event loop lag y tick de simulación; listado en vivo de salas/jugadores con expulsión (`4003`), cierre de sala (`4004`), avisos en pantalla, modo mantenimiento y reintento de `ResultStore` |
| Resiliencia y Espectador | Reconexión automática con reserva de 30 s (`allowReconnection`/`onDrop`/`onReconnect` y recuperación de sesión en pestaña conservando plaza, kills, arma y dashes); Modo Espectador (acceso a salas llenas o en curso con cámara libre `WASD`/arrastre o seguimiento `Q`/`E`/clic sin consumir plaza); indicador de ping real (RTT ms), jitter y advertencia de pérdida de paquetes en el HUD |
| Cuenta, Seguridad y Moderación | Pestaña **Seguridad** en `Mi perfil` para establecer/cambiar contraseña (incluyendo cuentas creadas con Google OAuth) y cerrar sesión en otros dispositivos (`signOut({ scope: 'others' })`); módulo de **Moderación y bloqueos temporales** en el servidor (`moderation.ts`) con suspensión/levantamiento desde el Panel Admin, expulsión inmediata y bloqueo en `verifyArenaAccount`; escaneo/purga segura de archivos huérfanos en Supabase Storage (`avatars` y `emotes`, `dry-run` + intervalo opcional `STORAGE_CLEANUP_INTERVAL_HOURS`) |
| Ranking | Tabla global con fotos, puntos y puestos compartidos; búsqueda, paginación y gráfica top 10, solo autenticados |
| Mis estadísticas | Tarjetas, rendimiento en diez partidas, distribución de resultados e historial propio |
| Persistencia de partidas | Migración preparada; escritura exclusiva del servidor y cola local de reintentos. Activación remota pendiente |
| Datos | Perfiles con RLS e índice único lower(username); fotos en bucket privado y carpeta por UUID |

La configuración manual de perfiles y Storage se completó. La comprobación funcional de fotos contra el servicio debe registrarse por separado: aplicar el esquema no acredita por sí solo subida, descarga ni aislamiento entre cuentas.

## Pruebas acreditadas

| Comprobación | Resultado y alcance |
| --- | --- |
| Cliente: npm test | 55 pruebas correctas de perfil/foto/emote personalizado WebP/OAuth, URL, Gamepad, controles PC configurables (incluido `emote3`), layout táctil personalizable, sincronización por dispositivo en Supabase, detección de dispositivo táctil/PC, autoapuntado centrado en torso (incluyendo NPCs en `practice`), modos de juego, Campo de tiro, mapas, entrada táctil estilo Brawl Stars y seguridad anti-bloqueo iOS, predicción local + reconciliación, HUD/marcador en vivo desacoplado de React y culling de trayectoria |
| Cliente: npm run build | TypeScript (`tsc -b`) y compilación de producción (`vite build`) correctos |
| Servidor: npm test | 71 pruebas correctas de autenticación (incluyendo validación de emote WebP y aislamiento de UUID), infraestructura, salas, escenarios, Campo de tiro (`practice` con 4 NPCs, daño flotante, escudos, reaparición en 1.5 s, estaciones de power-ups en 4 s, cooldown y aislamiento de `ResultStore`), power-ups, escudo por tiempo, escopeta de 4 perdigones y dispersión `6°`, hitbox centrado en el torso, `handleEmote`, explosiones con radio de lanzagranadas, spawns aleatorios escalados, dash con recarga cada 10 s, recarga, melé rápido, entrada en curso, modos FFA/TDM/Juego de armas, correspondencia visual/colisión, colisión analítica segmento-AABB, balas extrapoladas sin parches en vuelo, `StateView` con culling espacial y privacidad de `lastInputSeq`, temporizadores cuantizados, conectividad, entrada analógica, puntuación y recuperación de resultados; servicios simulados |
| TypeScript del servidor | Sin errores |
| Colyseus real en desarrollo | /health respondió 200; name/userId inventados sin token fueron rechazados con AUTH_FAILED |
| Perfiles en Supabase | Tabla, RLS, dos políticas, trigger e índice único comprobados; creación automática de perfil confirmada |
| Prueba SQL de RLS | PASS de aislamiento A/B, edición propia, columnas protegidas y acceso anon denegado, con roles simulados |
| Prueba SQL de username | PASS de límites 3/20, diez formatos inválidos, duplicados por mayúsculas y varios NULL |
| Navegador | Formularios de acceso/registro y perfil inicial; username obligatorio, vista previa 512 × 512 y retirada de foto |

Las pruebas SQL usan ROLLBACK. La prueba visual de foto utilizó un archivo de prueba sin guardarlo en Supabase. Los resultados históricos de S1-05 y S1-06 permanecen en [prueba-sprint-1.md](prueba-sprint-1.md).

La nueva migración de rankings se verificó en PostgreSQL 18 local con Auth/Storage simulados; la prueba SQL de rankings devuelve PASS y usa ROLLBACK. La revisión visual del bloque y la API remota siguen pendientes. Ver [activación de rankings](rankings.md).

Se verificó el escenario industrial con dos clientes reales de Colyseus (Auth/guardado simulados): selección, unión, inicio, abandono y revancha. Se revisaron renderizaciones de los mapas; falta prueba visual interactiva con cuentas reales. Ver [escenarios y comprobaciones](mapas.md).

## Correcciones locales de interfaz

- El menú principal del lobby (`.lobby-card.is-main-menu`) es responsivo: mantiene el flujo vertical en móviles en retrato y cambia a un diseño de dos columnas (equipamiento + resumen de controles a la izquierda; acceso por código, salas públicas y creación de sala a la derecha) en escritorio y móviles en horizontal.
- La configuración de controles de PC (`KeybindingsModal`) abre siempre como popup centrado sobre el viewport (`position: fixed`, fondo difuminado, bloqueo de scroll y cierre con `×`, clic fuera o `Esc`) tanto desde el lobby como desde el menú en partida.
- El escenario ocupa un contenedor separado del encabezado y los controles. En horizontal, los joysticks se ajustan al alto real y a la anchura de los laterales; se respetan las zonas seguras del dispositivo. En casos de altura extrema, los laterales permiten desplazamiento en lugar de perder controles.
- Abrir el menú, desactivar táctil, finalizar una ronda, desmontar controles, perder foco/captura o cambiar de orientación limpia movimiento y disparo. El cliente envía una entrada de parada inmediatamente. Un dedo adicional no reemplaza al dueño del botón de disparo.
- La ventana de resultados limita su altura al espacio disponible. El detalle completo puede desplazarse; revancha y salida permanecen fuera de esa zona desplazable.
- Verificación visual en Chrome local: controles en sala de espera, emulación horizontal de 844×390 y resultados ficticios de veinte jugadores con desplazamiento hasta la última fila; botones visibles y revancha de prueba funcional. No se iniciaron partidas ni se guardaron estadísticas para estas comprobaciones.
- Sigue pendiente la comprobación en un teléfono físico: pulsar movimiento/disparo, abrir el menú con otro dedo, soltar y continuar; alternar aplicaciones; girar; desactivar/activar táctil; revisar resultados en vertical y horizontal.

## Validación pendiente

- Registro/login por correo y retorno completo de Google con cuentas reales.
- Vinculación por el mismo correo y establecimiento de contraseña en una cuenta creada por OAuth.
- Guardado y recarga de perfil/preferencias mediante la interfaz, y username ocupado desde dos sesiones.
- Subida, reemplazo, eliminación y persistencia real de fotos; permisos de Storage entre dos cuentas.
- Partida completa con dos o más cuentas independientes en salas públicas/privadas (4, 10 y 20 jugadores), logout y renovación prolongada del token.
- Pruebas en dispositivos móviles (controles táctiles y pantalla completa) y mandos físicos USB/Bluetooth.
- Confirmar/aplicar [`20261123000200_expand_match_capacity.sql`](../supabase/migrations/20261123000200_expand_match_capacity.sql) en Supabase remoto para persistir partidas de 5 a 20 jugadores ([`20261126000100_user_device_controls.sql`](../supabase/migrations/20261126000100_user_device_controls.sql) ya aplicada manualmente; pendiente probar sincronización en cuentas reales).

## Trabajo pendiente de implementación

- SMTP y recuperación de contraseña.
- Configuración y prueba de GitHub OAuth.
- Política de frecuencia para cambios de username.

La demostración admite desactivar Confirm email; es una opción del proyecto de Supabase y afecta a todos sus clientes. Para registros públicos se requiere confirmar correo y preparar el envío. Ver [configuración de autenticación](autenticacion-supabase.md).
