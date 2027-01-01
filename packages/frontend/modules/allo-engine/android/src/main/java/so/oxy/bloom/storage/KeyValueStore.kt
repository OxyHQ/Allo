package so.oxy.bloom.storage

import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import android.database.sqlite.SQLiteStatement
import android.util.Log
import java.io.File

/** A store's strings: `(name, key) -> value`; a `null` value removes the key. */
internal interface Store {
  fun get(name: String, key: String): String?

  fun set(name: String, key: String, value: String?)

  fun keys(name: String): List<String>
}

/**
 * `kv`: one SQLite table, `(name, key) -> value`, with its statements compiled once. Its
 * file is the one a `--with-expo` build kept the same table in, when there is one
 * ([databaseFile]).
 */
internal class KeyValueStore(context: Context) : Store {
  private val helper =
    object : SQLiteOpenHelper(context, databaseFile(context, "bloom-kv.db").path, null, 1) {
      override fun onConfigure(db: SQLiteDatabase) {
        db.enableWriteAheadLogging()
      }

      override fun onCreate(db: SQLiteDatabase) {
        db.execSQL(
          "CREATE TABLE IF NOT EXISTS bloom_kv (name TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (name, key))"
        )
      }

      override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) = Unit
    }
  private val db: SQLiteDatabase by lazy { helper.writableDatabase }
  private val read: SQLiteStatement by lazy {
    db.compileStatement("SELECT value FROM bloom_kv WHERE name = ? AND key = ?")
  }
  private val write: SQLiteStatement by lazy {
    db.compileStatement("INSERT OR REPLACE INTO bloom_kv (name, key, value) VALUES (?, ?, ?)")
  }
  private val delete: SQLiteStatement by lazy {
    db.compileStatement("DELETE FROM bloom_kv WHERE name = ? AND key = ?")
  }

  @Synchronized
  override fun get(name: String, key: String): String? {
    read.bindString(1, name)
    read.bindString(2, key)
    return try {
      read.simpleQueryForString()
    } catch (_: android.database.sqlite.SQLiteDoneException) {
      null
    } finally {
      read.clearBindings()
    }
  }

  @Synchronized
  override fun set(name: String, key: String, value: String?) {
    val statement = if (value == null) delete else write
    statement.bindString(1, name)
    statement.bindString(2, key)
    if (value != null) statement.bindString(3, value)
    statement.execute()
    statement.clearBindings()
  }

  @Synchronized
  override fun keys(name: String): List<String> =
    db.rawQuery("SELECT key FROM bloom_kv WHERE name = ? ORDER BY key", arrayOf(name)).use { cursor ->
      buildList { while (cursor.moveToNext()) add(cursor.getString(0)) }
    }

  fun close() = helper.close()
}

internal fun databaseFile(context: Context, name: String): File {
  val file = context.getDatabasePath(name)
  if (file.exists()) return file
  val expo = File(File(context.filesDir, "SQLite"), name)
  if (!expo.isFile) return file
  try {
    SQLiteDatabase.openDatabase(
      expo.path,
      null,
      SQLiteDatabase.OPEN_READWRITE or SQLiteDatabase.NO_LOCALIZED_COLLATORS,
    ).close()
  } catch (error: RuntimeException) {
    Log.w("BloomStorage", "could not checkpoint ${expo.path} before moving it", error)
  }
  // What a clean close leaves holds nothing: an empty log or journal, and the shared memory
  // of a log that is gone.
  val wal = File(expo.path + "-wal")
  val journal = File(expo.path + "-journal")
  for (empty in listOf(wal, journal)) if (empty.isFile && empty.length() == 0L) empty.delete()
  if (!wal.exists()) File(expo.path + "-shm").delete()
  if (SIDECARS.any { File(expo.path + it).exists() }) return expo
  file.parentFile?.mkdirs()
  return if (expo.renameTo(file)) file else expo
}

/** SQLite's files beside a database: its write-ahead log, its shared memory, its rollback journal. */
private val SIDECARS = listOf("-wal", "-shm", "-journal")
