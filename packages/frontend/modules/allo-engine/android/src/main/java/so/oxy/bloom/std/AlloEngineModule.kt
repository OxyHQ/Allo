package so.oxy.bloom.std

import android.content.Context
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import org.json.JSONObject
import so.oxy.bloom.storage.KeyValueStore

/** The two unmodified platform adapters need only the application context. */
internal object BloomPlatform {
  lateinit var context: Context
}

class AlloEngineModule : Module() {
  private val access = Mutex()
  private val sessions = mutableMapOf<String, Device>()
  private val accountPattern = Regex("[a-zA-Z0-9_-]+")
  private val keys = setOf("", ".device", ".generation")
  private lateinit var metadata: KeyValueStore

  private fun key(account: String, suffix: String): String {
    require(accountPattern.matches(account) && suffix in keys)
    return account + suffix
  }

  override fun definition() = ModuleDefinition {
    Name("AlloEngine")

    OnCreate {
      val context = checkNotNull(appContext.reactContext).applicationContext
      BloomPlatform.context = context
      metadata = KeyValueStore(context)
    }

    Function("read") { account: String, suffix: String ->
      metadata.get("allo.chat", key(account, suffix))
    }

    Function("write") { account: String, suffix: String, value: String? ->
      metadata.set("allo.chat", key(account, suffix), value)
    }

    // Preferences use their own existing namespaces and hold only device-local
    // settings. Do not expose a generic namespace or database accessor to JS.
    Function("readFolders") { account: String ->
      require(accountPattern.matches(account))
      metadata.get("allo.inbox.folders", account)
    }
    Function("writeFolders") { account: String, value: String? ->
      require(accountPattern.matches(account))
      metadata.set("allo.inbox.folders", account, value)
    }
    Function("readEffects") { metadata.get("allo.media", "sounds") }
    Function("writeEffects") { value: String ->
      require(value == "on" || value == "off")
      metadata.set("allo.media", "sounds", value)
    }

    AsyncFunction("dispatch") Coroutine { session: String, account: String, raw: String ->
      withContext(Dispatchers.Default) {
        access.withLock {
          require(accountPattern.matches(account))
          val command = JSONObject(raw)
          val action = command.getString("action")
          if (action == "close") {
            sessions.remove(session)?.close()
            return@withLock SUCCESS
          }
          val device = sessions.getOrPut(session) {
            require(action == "open" && command.getString("account") == account)
            Device(account)
          }
          require(device.account == account)
          device.dispatch(action, command)
        }
      }
    }

    OnDestroy {
      runBlocking(Dispatchers.Default) {
        access.withLock {
          for (device in sessions.values) device.close()
          sessions.clear()
        }
      }
      if (::metadata.isInitialized) metadata.close()
    }
  }
}
