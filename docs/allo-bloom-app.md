# La app Allo en Bloom

Estado: en construcción, 2026-12-11. Sustituye a la app Expo de `packages/frontend`, que nunca se lanzó: es un corte limpio
(la app Expo se borra cuando la de Bloom la reemplaza; queda en el historial de git, no se archiva nada). Decisiones del dueño
que sigue este plan: [`bloom-migration.md`](./bloom-migration.md), [ADR 0003](./adr/0003-e2e-every-app-key-transparency.md) y
[ADR 0004](./adr/0004-channels.md).

## Resumen

- **Una app 100 % Bloom** en `packages/frontend`, con la forma de la app Bloom de Gemies (`Gemies/packages/native`): `bloom.json`,
  `app/` (las rutas, una por archivo), `components/`, `lib/`, `state/`, `assets/` y `locales/` (en, es, it, los de la app Expo).
  Web (allo.you) y Android (`you.allo.app`, el mismo id y la misma firma que la app Expo), iOS después.
- **Una capa fina sobre AlloSDK.** Las pantallas viven una sola vez en `packages/sdk/bloom` y son las mismas que usa Mention:
  `AlloInboxScreen`, `AlloConversationScreen`, `AlloChannelsScreen`, `AlloChannelScreen`, `AlloChannelCreateForm`, el aviso de un
  dispositivo nuevo y la lista de dispositivos. Tres capas (motor, lógica, pantallas); la app es el anfitrión: pone la navegación,
  el tema y la sesión de Oxy. Lo que cambia entre anfitriones es una opción (`root`, `leading`), nunca un «si es Allo» en el SDK.
- **La sesión de Oxy como en Gemies**: un `OxyAccount` con el client id de Allo, el diálogo de Oxy (`OxyAccountSheet`) para cada
  «Iniciar sesión» y `ProfileButton` en la barra lateral. La app es un dispositivo de los chats en cuanto la persona entra (sin PIN
  ni aprobación): `POST /v1/devices` con la aserción de Oxy (Play Integrity en Android, el origen `https://allo.you` en la web, que
  el registro de Oxy ya declara para Allo y que el CORS de la API ya admite, #360).
- **El armazón de Bloom**: `AiChatShell` (barra lateral fija desde 768, cajón por debajo) con `NavigationStack` y sus pestañas;
  los ajustes en `SettingsDialog` de BloomUI (un diálogo en la web, las pantallas de la pila en Android). Cada pantalla usa
  `TopToolbar`, `Button` y las superficies de Bloom; flujo puro, el tema en la raíz, sin sombras, esqueletos y nunca spinners.

## Rutas

Siguen la arquitectura de la app Expo donde tiene sentido:

| Ruta | Pantalla | Antes (Expo) |
| --- | --- | --- |
| `/` | Chats: `AlloInboxScreen` (raíz, con el menú) | `(tabs)/index` |
| `/c/<id>` | Una conversación: `AlloConversationScreen` | `c/[id]` |
| `/channels` | Canales: `AlloChannelsScreen` (raíz), crear con `AlloChannelCreateForm` | `(tabs)/updates` |
| `/ch/<handle>` | Un canal: `AlloChannelScreen` | `/ch/<handle>` (página pública del Worker) |
| `/settings`, `/settings/<page>` | Ajustes: General (cuenta, cerrar sesión), Dispositivos, Privacidad, Bloqueados | `settings/*` |

## Fases

1. **Esta entrega**: la app, sus rutas y ajustes; dispositivos (lista y quitar, `GET /v1/instances`,
   `DELETE /v1/instances/:id`, en AlloSDK para cualquier anfitrión); privacidad (estado en línea y bloqueados, `/api/profile`);
   CI (`bloom check`, `bloom test`, compilación Kotlin de Android), despliegue web en el Worker de allo.you detrás de un
   interruptor (`vars.BLOOM_WEB_DEPLOY`) y release Android `bloom-native` solo a mano. La app Expo se borra.
2. **Notificaciones**: el registro push de un dispositivo Bloom (`PUT /v1/instances/me/push`, que el backend ya entrega) y su
   página de ajustes. Hoy ningún dispositivo Bloom se registra para push, así que no hay página: sería una promesa vacía.
3. **Chats secretos** (solo móvil, ligados al dispositivo, con temporizador): un tipo de conversación del motor con solo este
   dispositivo y los del otro, y la caducidad de los mensajes. Toca MLS y las claves, así que espera un ADR aprobado por el dueño
   (AGENTS.md: preguntar antes de cambiar el transporte, MLS o las claves). Sin interfaz falsa mientras tanto.
4. **Llamadas**: solo en Allo, cuando el motor lleve los mensajes `call` (el backend ya tiene la señalización). Sin pestaña de
   llamadas hasta entonces.
5. **Lo demás de la app Expo**: perfil `/@handle`, estados, copia de seguridad, compartir (`/share?text=&to=`), la tarjeta de un
   enlace de mention.org. Cada uno, cuando el motor o el SDK lo tengan.

## Despliegue

- **Web**: `deploy-web.yml` construye `packages/frontend` con `bloom build web --renderer dom --release` contra Bloom `main`, oxy
  `bloom` y el motor en wasm de este mismo commit, y sube el Worker `allo-frontend` (allo.you). No despliega nada hasta que el
  dueño confirme y se ponga `vars.BLOOM_WEB_DEPLOY=true`.
- **Android**: `android-release.yml` con el builder `bloom-native` de oxy, `you.allo.app`, firmado con `OXY_UPLOAD_*` en la
  máquina de compilación de Oxy; solo por `workflow_dispatch`. La versión sigue a la 2.2.0 de la app Expo (2.3.0, 2003000).
