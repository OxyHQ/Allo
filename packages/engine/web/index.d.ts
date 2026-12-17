export declare function engineCreate(): Promise<number>;
export declare function engineFromState(state: string): Promise<number>;
export declare function engineHandle(handle: number, request: string): Promise<string>;
export declare function engineFree(handle: number): Promise<boolean>;
/** `request` (`exportSealed`, `restoreSealed`) with the storage key read from the vault `vault` at `key`. */
export declare function engineHandleKeyed(
  handle: number,
  request: string,
  vault: string,
  key: string,
): Promise<string>;
/** A new storage key kept in the vault `vault` at `key`: `SecretVault`'s code (0 kept). */
export declare function makeStorageKey(vault: string, key: string): Promise<number>;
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
