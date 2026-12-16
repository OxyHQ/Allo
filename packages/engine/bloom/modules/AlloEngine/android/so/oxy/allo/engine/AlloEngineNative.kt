// The JNI functions of `liballo_engine.so` (`packages/engine/src/android.rs`): the names must stay as they are,
// since Rust exports them as `Java_so_oxy_allo_engine_AlloEngineNative_<name>`.
package so.oxy.allo.engine

object AlloEngineNative {
  init {
    System.loadLibrary("allo_engine")
  }

  /** A new engine: its handle (a number, never a pointer), until [free]. A freed handle answers "no engine". */
  @JvmStatic external fun create(): Long

  /** An engine from a saved state (base64), or 0 when it does not decode. */
  @JvmStatic external fun fromState(state: String): Long

  /** One JSON request, one JSON reply. One call at a time per engine. */
  @JvmStatic external fun handle(engine: Long, request: String): String

  @JvmStatic external fun free(engine: Long)
}
