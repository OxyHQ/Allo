// Isolated keys in memory, for a tool that runs the engine outside a Bloom build (the bench, the backend's harness): what Bloom's
// `IsolatedKey` is on the web (a non-extractable AES-256-GCM `CryptoKey`, a sealed value `[1, IV (12 bytes), ciphertext and tag]`
// bound to the key's name and the context), kept in this process's memory instead of IndexedDB. Hand `store` to `useKeys`.

/** What binds a sealed value to its key and context (Bloom's `isolatedKeyAdditionalData`). */
function additionalData(name: string, context: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(JSON.stringify(['bloom.isolated-key.v1', name, context]));
}

/** A failure as Bloom's `IsolatedKeyError` case crosses: its name. */
class IsolatedKeyFailure extends Error {
  readonly code: 'absent' | 'wrongKey';
  constructor(code: 'absent' | 'wrongKey') {
    super(code);
    this.code = code;
  }
}

export function memoryIsolatedKeys() {
  const keys = new Map<string, CryptoKey>();
  function keyOf(name: string): CryptoKey {
    const key = keys.get(name);
    if (!key) throw new IsolatedKeyFailure('absent');
    return key;
  }
  return {
    /** Makes the key `name` (non-extractable) unless it is there. */
    async create(name: string): Promise<void> {
      if (keys.has(name)) return;
      keys.set(
        name,
        await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
          'encrypt',
          'decrypt',
        ]),
      );
    },
    store: {
      async sealWithIsolatedKey(
        name: string,
        plain: Uint8Array<ArrayBuffer>,
        context: string,
      ): Promise<Uint8Array<ArrayBuffer>> {
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const data = new Uint8Array(
          await crypto.subtle.encrypt(
            { name: 'AES-GCM', iv, additionalData: additionalData(name, context) },
            keyOf(name),
            plain,
          ),
        );
        const out = new Uint8Array(1 + iv.length + data.length);
        out[0] = 1;
        out.set(iv, 1);
        out.set(data, 1 + iv.length);
        return out;
      },
      async openWithIsolatedKey(
        name: string,
        sealed: Uint8Array<ArrayBuffer>,
        context: string,
      ): Promise<Uint8Array<ArrayBuffer>> {
        const key = keyOf(name);
        try {
          return new Uint8Array(
            await crypto.subtle.decrypt(
              {
                name: 'AES-GCM',
                iv: sealed.slice(1, 13),
                additionalData: additionalData(name, context),
              },
              key,
              sealed.slice(13),
            ),
          );
        } catch {
          throw new IsolatedKeyFailure('wrongKey');
        }
      },
    },
  };
}
