// The Kotlin of `extern native "AlloEngine"` (modules/AlloEngine/AlloEngine.bloom): engines by handle over the JNI of
// `liballo_engine.so`. Each engine is called by one coroutine at a time (a Mutex per engine), on a background
// dispatcher, so a commit or a 100-message decrypt never blocks the main thread. `so.oxy.bloom.std` is where
// `bloom-native` resolves an `extern native` function by its bare name. A build that does not carry the library (an app
// built without `scripts/build-android.sh`'s output) answers a thrown error the Bloom code catches, never a crash.
package so.oxy.bloom.std

import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicLong
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import so.oxy.allo.engine.AlloEngineNative

private class AlloEngineSlot(val pointer: Long) {
  val lock = Mutex()
}

private object AlloEngines {
  val slots = ConcurrentHashMap<Long, AlloEngineSlot>()
  val next = AtomicLong(1)

  /** Whether this build carries `liballo_engine.so` (loading it once). */
  val available: Boolean by lazy {
    try {
      System.loadLibrary("allo_engine")
      true
    } catch (_: Throwable) {
      false
    }
  }

  fun requireLibrary() {
    if (!available) throw IllegalStateException("AlloEngine: this build does not carry liballo_engine.so")
  }

  fun keep(pointer: Long): Long {
    if (pointer == 0L) throw IllegalStateException("AlloEngine: the state does not decode")
    val handle = next.getAndIncrement()
    slots[handle] = AlloEngineSlot(pointer)
    return handle
  }
}

internal suspend fun engineCreate(): Long =
  withContext(Dispatchers.Default) {
    AlloEngines.requireLibrary()
    AlloEngines.keep(AlloEngineNative.create())
  }

internal suspend fun engineFromState(state: String): Long =
  withContext(Dispatchers.Default) {
    AlloEngines.requireLibrary()
    AlloEngines.keep(AlloEngineNative.fromState(state))
  }

internal suspend fun engineHandle(handle: Long, request: String): String {
  val slot = AlloEngines.slots[handle] ?: return """{"error":{"code":"invalid_state","message":"no engine"}}"""
  return slot.lock.withLock { withContext(Dispatchers.Default) { AlloEngineNative.handle(slot.pointer, request) } }
}

internal suspend fun engineFree(handle: Long): Boolean {
  val slot = AlloEngines.slots.remove(handle) ?: return false
  slot.lock.withLock { withContext(Dispatchers.Default) { AlloEngineNative.free(slot.pointer) } }
  return true
}
