/*
 * allo-engine's C ABI (src/capi.rs), for iOS and any C host. Every string is UTF-8 and NUL-terminated;
 * every string the engine returns is freed with allo_engine_string_free. One call at a time per engine.
 * Requests and replies are JSON (src/api.rs).
 */
#ifndef ALLO_ENGINE_H
#define ALLO_ENGINE_H

#ifdef __cplusplus
extern "C" {
#endif

typedef struct AlloEngine AlloEngine;

/* A new engine with no identity. */
AlloEngine *allo_engine_new(void);
/* An engine from a state exportState returned (base64), or NULL when it does not decode. */
AlloEngine *allo_engine_from_state(const char *state_base64);
/* One JSON request, one JSON reply (free it with allo_engine_string_free). */
char *allo_engine_handle(AlloEngine *engine, const char *request);
void allo_engine_string_free(char *text);
void allo_engine_free(AlloEngine *engine);

#ifdef __cplusplus
}
#endif

#endif
