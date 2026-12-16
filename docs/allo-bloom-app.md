# La app Allo en Bloom

Estado: en uso, revisado el 2026-12-16. Sustituyó a la app Expo de `packages/frontend`, que nunca se lanzó y ya está borrada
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
- **El armazón de Bloom**: `AiChatShell` (barra lateral fija desde 768, cajón por debajo) con `NavigationStack` y sus pestañas;
  los ajustes en `SettingsDialog` de BloomUI (un diálogo en la web, las pantallas de la pila en Android). Cada pantalla usa
  `TopToolbar`, `Button` y las superficies de Bloom; flujo puro, el tema en la raíz, sin sombras, esqueletos y nunca spinners.

## Rutas

| Ruta | Pantalla |
| --- | --- |
| `/` | Chats: `AlloInboxScreen` (raíz, con el menú): las conversaciones y los canales que sigues o administras en una sola lista, por última actividad, con no leídos y silencio |
| `/c/<id>` | Una conversación: `AlloConversationScreen` |
| `/c/<id>/<messageId>` | Enlace a un mensaje (y donde abre la notificación de un mensaje nuevo): la conversación con ese mensaje resaltado y la lista llevada hasta él (`focus`, `\.scrollTo` de Bloom) |
| `/channels` | Descubrir canales: `AlloChannelsScreen` (raíz: buscar y seguir), crear con `AlloChannelCreateForm`. Los canales que sigues o administras son filas de los chats (`/`), como en Telegram |
| `/ch/<handle>` | Un canal: la conversación (`AlloConversationView`) en su modo canal, como los canales de WhatsApp; su nombre abre la info (ajustes y solicitudes para sus administradores); para buscadores y lectores sin JavaScript, la página del servidor |
| `/ch/<handle>/<postId>` | Enlace a una publicación (y donde abre su notificación): la conversación del canal con esa publicación resaltada y la lista llevada hasta ella |
| `/plus` | Allo Plus: el muro de pago de OxyServices (`PlusScreen`) |
| `/settings`, `/settings/<page>` | Ajustes: General (cuenta, idioma, cerrar sesión), Chats (calidad de subida de fotos y vídeos; Original es de Plus), Plus, Dispositivos, Privacidad (estado en línea, Bloqueados, Quién puede escribirte) |

## Fases

1. **La primera entrega** (hecho): la app, sus rutas y ajustes; dispositivos (lista y quitar, `GET /v1/devices`,
   `DELETE /v1/devices/:id`, en AlloSDK para cualquier anfitrión); privacidad (estado en línea y bloqueados, `/api/profile`; quién puede escribirte y las solicitudes);
   CI (`bloom check`, `bloom test`, compilación Kotlin de Android), despliegue web en el Worker de allo.you detrás de un
   interruptor (`vars.BLOOM_WEB_DEPLOY`) y release Android `bloom-native`. La app Expo, borrada.
2. **Notificaciones** (hecho, 2026-12-14): en Android, con la sesión iniciada y el dispositivo listo, la app pide el permiso del
   sistema una vez y da su token a Allo (`AlloChat.registerPush`, `PUT /v1/devices/me/push`, firmado por el dispositivo; al cerrar sesión lo retira, `AlloApp.signOut`), otra vez
   con cada token nuevo y con cada cuenta (`state/allo-push`). Llegan el «New message» genérico de los chats y las publicaciones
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
6. **Lo demás de la app Expo**: chats de grupo, perfil `/@handle`, estados, compartir (`/share?text=&to=`), la tarjeta de un
   enlace de mention.org. Cada uno, cuando el motor o el SDK lo tengan.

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
  y oxy que fijan `packages/frontend/pins/Bloom.pin` y `oxy.pin`, y el motor en wasm de este mismo commit, y sube el Worker `allo-frontend` (allo.you). No despliega nada hasta que el
  dueño confirme y se ponga `vars.BLOOM_WEB_DEPLOY=true`.
- **Android**: `android-release.yml` con el builder `bloom-native` de oxy, `you.allo.app`, firmado con `OXY_UPLOAD_*` en la
  máquina de compilación de Oxy, en la pista `beta` de Play, con Bloom y oxy en los commits de `pins/`. Sale sola tras un push que toca
  la app o con el cron diario si el pin de Bloom u oxy se movieron; la versión la calcula el workflow (la última etiqueta `android-native-v*` más un parche). La primera
  (2.3.0, 2003000, por encima de la 2.2.0 de la app Expo) se lanza a mano.
