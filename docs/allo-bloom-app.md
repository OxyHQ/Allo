# La app Allo en Bloom

Revisión local del 31 de diciembre de 2026. Sustituyó a la app Expo de `packages/frontend`, que nunca se lanzó y ya está borrada
(queda en el historial de git). Decisiones del dueño que sigue este plan: [`bloom-migration.md`](./bloom-migration.md), [ADR 0003](./adr/0003-e2e-every-app-key-transparency.md) y
[ADR 0004](./adr/0004-channels.md).

## Resumen

- **Una app 100 % Bloom** en `packages/frontend`, con la forma de la app Bloom de Gemies (`Gemies/packages/native`): `bloom.json`,
  `app/` (las rutas, una por archivo), `components/`, `lib/`, `state/`, `assets/` y `locales/` (en, es, it, los de la app Expo).
  Web (allo.you) y Android (`you.allo.app`, el mismo id y la misma firma que la app Expo), iOS después.
- **Una capa fina sobre AlloSDK.** Las pantallas viven una sola vez en `packages/sdk/bloom` (los chats son los mismos que usa
  Mention; los canales solo los aloja Allo, ADR 0004): `AlloInboxScreen`, `AlloConversationScreen`, `AlloChannelsScreen`,
  `AlloConversationView` (la misma conversación para un chat y, en su modo canal, para un canal con sus ajustes y solicitudes), `AlloChannelCreateForm`
  y la lista de dispositivos (`AlloDevicesList`, solo en Ajustes → Dispositivos: en los chats nunca se dice nada de dispositivos). Tres capas (motor, lógica, pantallas); la app es el anfitrión: pone la navegación,
  el tema y la sesión de Oxy. Lo que cambia entre anfitriones es una opción (`root`, `leading`), nunca un «si es Allo» en el SDK.
- **La sesión de Oxy como en Gemies**: un `OxyAccount` con el client id de Allo, el diálogo de Oxy (`OxyAccountSheet`) para cada
  «Iniciar sesión» y `ProfileButton` en la barra lateral. La app es un dispositivo de los chats en cuanto la persona entra (sin PIN,
  sin aprobación, sin frase de recuperación): `POST /v1/devices` con la sesión de Oxy y, en la web, la aserción de Oxy (el origen
  `https://allo.you`, que el registro de Oxy ya declara para Allo y que el CORS de la API ya admite, #360); en Android, el client
  id público de Allo (`alloOxyClientId`), sin atestación (ADR 0003, «B6 without Play Integrity»). Una instalación es un solo
  dispositivo, siempre el mismo; cerrar sesión no lo borra (solo retira su token de push).
  El anfitrión conserva la cuenta que abrió la conversación. Comprueba esa identidad antes y después de refrescar
  una credencial. El directorio, los equipos y la privacidad se vinculan a la cuenta que los abrió. Un canal
  abierto como invitado conserva el acceso público aunque se inicie sesión mientras carga.
- **El armazón de Bloom** usa `AiChatShell` y una sola pila `NavigationStack`. La barra lateral se convierte en un
  cajón en pantallas pequeñas y se pliega al estrechar la ventana, conservando la preferencia de la persona.
  `SettingsDialog` presenta los ajustes como diálogo web o como pantallas de la pila en Android.

## Conversaciones

### Dónde se construye cada pantalla

La app y Bloom Studio importan `AlloInbox` desde [AlloSDK](../packages/sdk/bloom/components/allo-inbox/).
Para cambiar una pantalla compartida, empieza por la fila correspondiente de la tabla y verifica los dos anfitriones.

| Pantalla o gesto | Componente de AlloSDK | Qué le pasa el anfitrión |
| --- | --- | --- |
| Navegación, barra lateral y cajón en móvil | `AlloNavigationLayout` | Cuenta, destinos adicionales y acción de navegación |
| Lista, favoritos, búsqueda, selección y panel de lectura | `AlloChatLayout`, `AlloChatList`, `AlloSelectionBar` | Filas, buzón, selección y operaciones disponibles en `AlloListActions` |
| Nuevo mensaje, participantes e identidad del grupo | `AlloPeoplePicker`, `AlloGroupForm` y `AlloPortrait` | Personas disponibles y operaciones de creación |
| Cabecera, conversación y desplazamiento | `AlloTimeline` y `alloThreadToolbar` | Identidad, mensajes, resultados de búsqueda y acciones |
| Mensajes, citas, imágenes y pie de envío | `AlloBubble`, `AlloPhotoViewer` y `AlloSentFooter` | Estado de entrega, selección, medios y reacciones |
| Texto, adjuntos y cámara | `AlloComposer` | Borrador, permisos y acciones de envío |
| Perfil y grupo | `AlloContactProfile`, `AlloContactHeader`, `AlloContactLinks` y `AlloSharedPhotos` | Identidad, acciones disponibles, contactos e historial de la conversación en el dispositivo |

En la [app](../packages/frontend/components/shell/), `AlloShell` y `AlloWorkspace` conectan la sesión, las rutas,
los equipos y los servicios con estas vistas. `ChatsInbox` entrega el lector de la ruta a `AlloInboxScreen`.
Studio pasa su directorio y sus hilos locales. Así se puede probar la composición en una cuenta vacía sin
añadir las personas ni las conversaciones de ejemplo a la aplicación. Los botones de llamada del ejemplo
dependen de las acciones disponibles en el anfitrión. La app muestra las acciones que el servicio ya admite.

### Comportamiento que hay que conservar

- `ThreadPanels` calcula el espacio de la lista y el lector. En una ventana ancha se puede ocultar la lista.
  La vista previa automática solo usa una conversación ya leída. En teléfono, volver recupera la lista.
  En dos columnas, cambiar de hilo sustituye la entrada del lector en el historial.
- `AlloApp` mantiene una `AlloMailbox` por cuenta. La búsqueda local, el filtro y la selección se conservan al volver.
  Guardamos los identificadores de chats archivados y fijados, el distintivo local de los grupos y el identificador
  del mensaje fijado por conversación. El texto y los archivos del mensaje no se duplican en esas preferencias.
- Para reenviar texto se elige un destino y se inserta en su borrador. El destinatario solo lo recibe al enviar.
  En el menú de reacciones se marca la elección de quien ha iniciado sesión. La insignia del mensaje también
  puede mostrar la reacción de otra persona. Al cambiar una reacción no se añade una burbuja ni un aviso de lectura.
- El visor pertenece al lector, de modo que reciclar una fila al desplazarse conserva la foto abierta.
  La ficha muestra las fotos publicadas aunque aún no estén abiertas. Usa la miniatura o el nombre del archivo
  hasta que se pulse la foto. El visor agrupa las fotos abiertas de la misma conversación. La ficha y el lector
  conservan cada uno su acceso a las copias temporales mientras están en pantalla.
- El perfil lateral y el panel móvil comparten contenido. Se puede explorar un grupo en común y sus miembros
  sin cambiar el lector. En escritorio se vuelve al perfil anterior con la ruta superior. En móvil se usa Atrás.
  El distintivo que se elige para el grupo es local. Los permisos actuales del grupo determinan quién puede
  cambiar su nombre o sus participantes. Al abrir una ficha no se inicia un chat ni se marca como leído.
- Los apartados de fotos, archivos y enlaces reflejan el historial disponible en este dispositivo. Los archivos,
  incluidos vídeos y notas de voz, se guardan bajo petición. Los enlaces HTTP y HTTPS se abren al pulsarlos.
  La ficha ignora las citas, los envíos pendientes y las direcciones con credenciales, y no solicita vistas previas.
  El anfitrión pasa a `AlloInboxScreen.profileCall` un proveedor que recibe el identificador de conversación
  y la persona, o `none` para grupos. Devuelve `none` cuando las llamadas no están disponibles en ese destino.
- Elegir una persona en **Nuevo mensaje** abre el mismo lector que un enlace `/c/<id>`. Se puede entrar sin haber enviado
  el primer mensaje. La entrada `?text=` solo propone un borrador. El texto y la cita se conservan al salir del lector.
  Los adjuntos locales se liberan al abandonarlo, una vez termine cualquier envío que ya esté en curso.
- En el lector se puede saltar entre coincidencias, seleccionar, copiar, fijar y citar. Los canales conservan
  sus propias operaciones de publicación y moderación.
  En una solicitud pendiente se muestran sus acciones de privacidad. Al aceptarla comienza el seguimiento de lectura.
  La vista comprueba el identificador del último mensaje aunque la lista ya contenga el máximo de 200 mensajes.
  Los enlaces a mensajes y publicaciones esperan a que lleguen los datos. `ConversationReveal` sitúa y resalta
  la fila aunque quede fuera del área visible. Al cerrar una búsqueda se conserva la posición del lector.
- En un hilo activo, `CameraSheet`, Fotos, los archivos de Oxy y la nota de voz entregan material local al editor.
  El envío requiere confirmación. Si un lote falla a medias se conservan los archivos pendientes para reintentar.
  El SDK comprueba el identificador del hilo elegido después de cada carga. Así dos grupos con los mismos miembros
  reciben únicamente los archivos destinados a cada uno. Al buscar o seleccionar se cierra la cámara o la grabadora.
  Una foto que se está descargando se abre cuando termina la descarga si el lector ha pulsado sobre ella.
- En **Ajustes → Chats** se pueden silenciar los efectos de la conversación. La app usa `SoundPlayer` en primer plano.
  Desde la ficha se pueden silenciar los efectos de envío y recepción de ese chat en este dispositivo.
  La preferencia queda asociada al identificador de conversación y la cuenta hasta que se quite el chat o
  se cierre la sesión. Las notificaciones del sistema y la configuración de los canales se mantienen por separado.

### Verificación de una actualización

1. Usa la revisión de `packages/frontend/pins/Bloom.pin` y ejecuta `bloom check --platform web,android` y
   `bloom test` tanto en `packages/sdk/bloom` como en `packages/frontend`. Comprueba también el Kotlin con
   `bloom build android --check-only` en el anfitrión. Las pruebas de cuenta simulan los dispositivos en memoria.
2. Prueba la lista y el lector a 390, 768 y 1320 puntos. Cambia de ancho conservando una selección y un borrador.
   Alterna dos conversaciones, abre una foto y vuelve desde la información del grupo.
3. Comprueba un enlace de notificación en frío, solicitudes pendientes y cierre de sesión. Verifica los anfitriones
   que integran solo la conversación de AlloSDK. Tienen que poder navegar y cerrar el lector sin el menú de Allo.
4. Ejecuta `bloom test profile` desde `packages/sdk/bloom`. Prueba una ficha sin historial y otra con una foto
   pendiente de abrir, un archivo y un enlace. Comprueba que al volver desde otro perfil se conserva el borrador
   y que silenciar el chat deja intactos los sonidos de los demás.

## Rutas

| Ruta | Pantalla |
| --- | --- |
| `/` | Chats: `AlloInboxScreen` (raíz, con el menú): las conversaciones y los canales que sigues o administras en una sola lista, por última actividad, con no leídos y silencio |
| `/c/<id>` | Una conversación: `AlloConversationScreen` |
| `/c/<id>/<messageId>` | Enlace a un mensaje (y donde abre la notificación de un mensaje nuevo): la conversación con ese mensaje resaltado y la lista llevada hasta él (`focus` y `ConversationReveal` de Bloom) |
| `/channels` | Descubrir canales: `AlloChannelsScreen` (raíz: buscar y seguir), crear con `AlloChannelCreateForm`. Los canales que sigues o administras son filas de los chats (`/`), como en Telegram |
| `/ch/<handle>` | Un canal: la conversación (`AlloConversationView`) en su modo canal, como los canales de WhatsApp; su nombre abre la info (ajustes y solicitudes para sus administradores); para buscadores y lectores sin JavaScript, la página del servidor |
| `/ch/<handle>/<postId>` | Enlace a una publicación (y donde abre su notificación): la conversación del canal con esa publicación resaltada y la lista llevada hasta ella |
| `/share?text=&to=` | Selección de destinatarios y confirmación de envío |
| `/team/<source>/<ref>` | Equipo gestionado por una aplicación de origen y su conversación |
| `/plus` | Allo Plus: el muro de pago de OxyServices (`PlusScreen`) |
| `/settings`, `/settings/<page>` | Ajustes: General (cuenta, idioma, cerrar sesión), Chats (sonidos y calidad de subida de fotos y vídeos, con Original en Plus), Plus, Dispositivos, Privacidad (estado en línea, Bloqueados, Quién puede escribirte) |

## Fases

1. **La primera entrega** (hecho): la app, sus rutas y ajustes; dispositivos (lista y quitar, `GET /v1/devices`,
   `DELETE /v1/devices/:id`, en AlloSDK para cualquier anfitrión); privacidad (estado en línea y bloqueados, `/api/profile`; quién puede escribirte y las solicitudes);
   CI (`bloom check`, `bloom test`, compilación Kotlin de Android), despliegue web en el Worker de allo.you detrás de un
   interruptor (`vars.BLOOM_WEB_DEPLOY`) y release Android `bloom-native`. La app Expo, borrada.
2. **Notificaciones** (hecho, 2026-12-14): en Android, con la sesión iniciada y el dispositivo listo, la app pide el permiso del
   sistema una vez. Solo registra el token si hay permiso y la cuenta activa corresponde al dispositivo.
   `AlloChat.registerPush` usa `PUT /v1/devices/me/push` firmado por el dispositivo. `AlloApp.signOut` retira el token al
   cerrar sesión. Una confirmación anterior queda sin efecto si se cambia de cuenta mientras tanto.
   El registro se renueva con cada token nuevo y con cada cuenta (`state/allo-push`). Llegan el «New message» genérico de los chats y las publicaciones
   nuevas de los canales (ADR 0004 §3, activadas por defecto; cada canal se apaga con «Silenciar notificaciones»). Tocar una abre
   su publicación (`/ch/<handle>/<postId>`) o su conversación en ese mensaje (`/c/<id>/<messageId>`, el `eventId` del aviso). Sin página de ajustes propia: el interruptor es el de
   cada canal. La web y iOS aún no tienen token.
3. **Chats secretos** (solo móvil, ligados al dispositivo, con temporizador): un tipo de conversación del motor con solo este
   dispositivo y los del otro, y la caducidad de los mensajes. Diseñados en ADR 0003 §6, sin construir; tocan MLS y las claves
   (AGENTS.md: preguntar antes de cambiar el transporte, MLS o las claves). Sin interfaz falsa mientras tanto.
4. **Llamadas**: solo en Allo, cuando el motor lleve los mensajes `call` (el backend ya tiene la señalización). Sin pestaña de
   llamadas hasta entonces.
5. **El historial en un dispositivo nuevo y la copia de seguridad opcional** (ADR 0003 §4 y §4.3, sin frase ni PIN): sin
   pantalla hasta que el motor los tenga.
6. **Otras funciones pendientes** incluyen el perfil `/@handle`, los estados y la tarjeta de un enlace de mention.org.
   El lector ya admite grupos y la ruta `/share` permite elegir destinatarios.

## SEO de los canales públicos

El Worker que escribe `bloom build web` pide a la API (`web.documents`: `https://api.allo.you`, host `allo.you`) cada dirección que no
es un archivo del build, con `X-Bloom-Document: parts` (ADR 0013 de Bloom), y mezcla la respuesta en la página. La API
(`routes/webDocuments.ts`, `services/web/edgeDocuments.ts`) responde lo que respondía el Worker de la app Expo: un canal estándar y
cada post con título, descripción, canónica, Open Graph, Twitter, JSON-LD y su contenido en el HTML (oculto a quien ejecuta la app);
404 `noindex` para un canal privado o inexistente, 410 para uno borrado; la portada; `robots.txt` y el sitemap (la portada y cada
canal estándar vivo). El resto de pantallas son de la app, `noindex`. Solo responde a peticiones con esa cabecera, antes de la sesión
y los límites: por allo.you no se llega a ninguna ruta de la API.

## Despliegue

- **Web**: `deploy-web.yml` construye `packages/frontend` con `bloom build web --renderer dom --release` contra los commits de Bloom
  y oxy fijados en `packages/frontend/pins/` y el motor en wasm de este mismo commit. Con `vars.BLOOM_WEB_DEPLOY=true`,
  el flujo publica el Worker `allo-frontend` de [allo.you](https://allo.you) tras la validación del commit.
- **Android**: `android-release.yml` con el builder `bloom-native` de oxy, `you.allo.app`, firmado con `OXY_UPLOAD_*` en la
  máquina de compilación de Oxy, en la pista `beta` de Play, con Bloom y oxy en los commits de `pins/`. Sale sola tras un push que toca
  la app o con el cron diario si el pin de Bloom u oxy se movieron; la versión la calcula el workflow (la última etiqueta `android-native-v*` más un parche). La primera
  (2.3.0, 2003000, por encima de la 2.2.0 de la app Expo) se lanza a mano.
