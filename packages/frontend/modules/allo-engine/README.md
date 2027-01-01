# Allo Android host

The Expo module loads the JNI client and release artifacts already built by
`packages/engine/scripts/build-android.sh`. Run this before building Android.

The two Keystore adapters (`IsolatedKeyExterns.kt` and `SecretVaultExterns.kt`)
are verbatim copies from `OxyHQ/Bloom` commit
`6459cbb7cd2482bd95f67c55e42700c294c4889e`, `runtime/android/so/oxy/bloom/std`.
`KeyValueStore.kt` uses the corresponding `KeyValueStore`, `Store` and
`databaseFile` from `stdlib/Bloom/Native/BloomStorage/android/so/oxy/bloom/storage`.
The original identifiers and database path let existing devices open in place.
`Device.kt` connects the original version 2 envelope to the Expo module.
