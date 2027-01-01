package so.oxy.bloom.std

import android.util.Base64
import java.security.SecureRandom
import org.json.JSONObject

internal const val SUCCESS = """{"ok":true}"""
private const val CONTEXT = "allo.engine.state"
private const val VERSION = 2L
private const val OK = 0L
private const val ABSENT = 1L

private fun ByteArray.values(): List<Long> = map { it.toLong() and 255L }
private fun List<Long>.bytes(): ByteArray = ByteArray(size) { get(it).toByte() }
private fun ByteArray.base64(): String = Base64.encodeToString(this, Base64.NO_WRAP)
private fun String.decode(): ByteArray = Base64.decode(this, Base64.DEFAULT)
private fun List<Long>.checked(): List<Long> {
  check(firstOrNull() == OK) { "The device store is unavailable" }
  return subList(1, size)
}

/**
 * Adapter for the existing installation format (ADR 0003). React sees an
 * opaque session, public engine replies and the device/generation markers.
 * All state export, import and access to Android Keystore stay native.
 */
internal class Device(val account: String) {
  private var handle = 0L
  private val vault = "allo.$account"
  private val key = "$vault.state"

  suspend fun close() {
    if (handle != 0L) engineFree(handle)
    handle = 0L
  }

  private suspend fun read(name: String): List<Long>? {
    val value = secretVaultGet(vault, name)
    if (value.firstOrNull() == ABSENT) return null
    return value.checked()
  }

  private suspend fun stateRequest(id: Long, operation: String, dataKey: ByteArray, sealed: String? = null): JSONObject {
    val request = JSONObject().put("op", operation).put("storageKey", dataKey.base64())
    if (sealed != null) request.put("sealed", sealed)
    val reply = JSONObject(engineHandle(id, request.toString()))
    check(reply.has("ok")) { "Unable to read or write the sealed device" }
    return reply
  }

  private suspend fun save() {
    val dataKey = ByteArray(32).also { SecureRandom().nextBytes(it) }
    try {
      val state = stateRequest(handle, "exportSealed", dataKey).getString("ok").decode()
      val wrapped = isolatedKeySeal(key, dataKey.values(), CONTEXT).checked()
      check(wrapped.size in 1..255)
      val envelope = listOf(VERSION, wrapped.size.toLong()) + wrapped + state.values()
      check(secretVaultPut(vault, "sealed", envelope, "device") == OK)
    } finally {
      dataKey.fill(0)
    }
  }

  private suspend fun restore(id: Long, envelope: List<Long>) {
    check(envelope.size > 2 && envelope[0] == VERSION)
    val size = envelope[1].toInt()
    check(size > 0 && size + 2 < envelope.size)
    val wrapped = envelope.subList(2, size + 2)
    val dataKey = isolatedKeyOpen(key, wrapped, CONTEXT).checked().bytes()
    try {
      val sealed = envelope.subList(size + 2, envelope.size).bytes().base64()
      stateRequest(id, "restoreSealed", dataKey, sealed)
    } finally {
      dataKey.fill(0)
    }
  }

  private suspend fun open(legacy: String?): Boolean {
    close()
    val envelope = read("sealed")
    val previous = read("state")?.bytes()?.base64() ?: legacy
    handle = engineCreate()
    if (envelope != null) {
      restore(handle, envelope)
    } else if (previous != null) {
      val dataKey = checkNotNull(read("storage-key")).bytes()
      try {
        stateRequest(handle, "restoreSealed", dataKey, previous)
      } finally {
        dataKey.fill(0)
      }
      check(isolatedKeyCreate(key) == OK)
      save()
      // Verify the written copy before removing any earlier state.
      val checkHandle = engineCreate()
      try {
        restore(checkHandle, checkNotNull(read("sealed")))
      } finally {
        engineFree(checkHandle)
      }
    } else {
      check(isolatedKeyCreate(key) == OK)
    }
    if (previous != null) {
      check(secretVaultDelete(vault, "storage-key") == OK)
      check(secretVaultDelete(vault, "state") == OK)
    }
    return envelope != null || previous != null
  }

  suspend fun dispatch(action: String, command: JSONObject): String {
    if (action == "open") {
      require(command.getString("account") == account)
      val legacy = if (command.isNull("legacy")) null else command.getString("legacy")
      return JSONObject().put("ok", open(legacy)).toString()
    }
    check(handle != 0L)
    when (action) {
      "call" -> {
        val operation = command.getString("op")
        require(operation !in setOf("exportSealed", "restoreSealed", "exportState", "restoreState", "ktUseLog"))
        val fields = command.getJSONObject("fields")
        require(!fields.has("storageKey"))
        return engineHandle(handle, fields.put("op", operation).toString())
      }
      "save" -> save()
      "forget" -> {
        close()
        check(secretVaultWipe(vault) == OK)
        check(isolatedKeyDelete(key) == OK)
      }
      else -> error("Unsupported device action")
    }
    return SUCCESS
  }
}
