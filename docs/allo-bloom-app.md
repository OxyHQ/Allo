# Allo con Expo y Bloom

La aplicación para web y Android está en [packages/frontend](../packages/frontend/README.md).
Usa los componentes React de Bloom, Expo Router, NativeWind y la sesión de Oxy Services.
Las pantallas de conversación usan el motor Rust existente en un worker web o por JNI en Android.

Consulta el [contrato de enlaces](../packages/frontend/README.md#links-from-mention-and-other-apps)
para abrir conversaciones y compartir desde Mention. El [despliegue](./agent-rules/deployment.md)
conserva el control de publicación web. La compilación manual de Android solo genera un APK de desarrollo.
