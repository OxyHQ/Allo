export declare function engineCreate(): Promise<number>;
export declare function engineFromState(state: string): Promise<number>;
export declare function engineHandle(handle: number, request: string): Promise<string>;
export declare function engineFree(handle: number): Promise<boolean>;
/** The state at rest: `{ok: envelope}` (version 2), its data key sealed under the isolated key `key`. Throws `'absent'`. */
export declare function engineExportWrapped(handle: number, key: string): Promise<string>;
/** The engine made the one an envelope holds, its data key opened under `key`: the reply. Throws `'wrongKey'` or `'absent'`. */
export declare function engineRestoreWrapped(
  handle: number,
  key: string,
  sealed: string,
): Promise<string>;
/** A state saved before the envelope (`restoreSealed` only), with the raw storage key read from the vault `vault` at `key`. */
export declare function engineHandleKeyed(
  handle: number,
  request: string,
  vault: string,
  key: string,
): Promise<string>;
/** A tool's own isolated keys (outside a Bloom build): seal and open under the key `name`, throwing `'absent'` or `'wrongKey'`. */
export declare function useKeys(store: {
  sealWithIsolatedKey(
    name: string,
    plain: Uint8Array<ArrayBuffer>,
    context: string,
  ): Promise<Uint8Array<ArrayBuffer>>;
  openWithIsolatedKey(
    name: string,
    sealed: Uint8Array<ArrayBuffer>,
    context: string,
  ): Promise<Uint8Array<ArrayBuffer>>;
}): void;
/** A tool's own vault store (outside a Bloom build): `[0, bytes…]` there, `[1]` absent; `0` kept. */
export declare function useVault(store: {
  secretVaultGet(vault: string, key: string): Promise<number[]>;
  secretVaultPut(
    vault: string,
    key: string,
    bytes: readonly number[],
    policy: string,
  ): Promise<number>;
}): void;
/** Isolated keys in memory (the bench, the backend's harness): `create(name)`, and `store` for `useKeys`. */
export declare function memoryIsolatedKeys(): {
  create(name: string): Promise<void>;
  store: Parameters<typeof useKeys>[0];
};
