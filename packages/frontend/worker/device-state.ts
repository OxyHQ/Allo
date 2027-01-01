import * as binding from '@allo/engine';
import { type Command, unwrap } from '../lib/chat/engine';
import * as keys from './storage/isolated-key';
import * as vault from './storage/secret-vault';
import { fromByteArray, toByteArray } from 'base64-js';

// These are engine configuration functions, independent of React.
const { useKeys: installKeys, useVault: installVault } = binding;
installKeys(keys);
installVault(vault);

function requireOK(status: number) {
  if (status !== vault.OK) throw new Error('vault_' + status);
}

async function read(store: string, name: string) {
  const [status, ...bytes] = await vault.secretVaultGet(store, name);
  if (status === vault.ABSENT) return undefined;
  requireOK(status);
  return fromByteArray(Uint8Array.from(bytes));
}

// One worker per session. Only the existing engine can unseal a device,
// including an older device that still has its original vault entry.
// Never treat an unreadable vault as a fresh installation.
export function deviceState() {
  let handle = 0;
  let store = '';
  let key = '';
  async function save() {
    const sealed = unwrap<string>(await binding.engineExportWrapped(handle, key));
    requireOK(
      await vault.secretVaultPut(store, 'sealed', Array.from(toByteArray(sealed)), 'device'),
    );
  }
  async function close() {
    if (handle) await binding.engineFree(handle);
    handle = 0;
  }
  async function open(account: string, legacy?: string) {
    if (!/^[a-zA-Z0-9_-]+$/.test(account)) throw new Error('invalid_account');
    const name = 'allo.' + account;
    if (store && store !== name) throw new Error('wrong_account');
    store = name;
    key = name + '.state';
    await close();
    const sealed = await read(store, 'sealed');
    const previous = (await read(store, 'state')) ?? legacy;
    handle = await binding.engineCreate();
    if (sealed) {
      unwrap(await binding.engineRestoreWrapped(handle, key, sealed));
    } else if (previous) {
      unwrap(
        await binding.engineHandleKeyed(
          handle,
          JSON.stringify({ op: 'restoreSealed', sealed: previous }),
          store,
          'storage-key',
        ),
      );
      await keys.createIsolatedKey(key);
      await save();
      const check = await binding.engineCreate();
      try {
        const written = await read(store, 'sealed');
        if (!written) throw new Error('vault_unavailable');
        unwrap(await binding.engineRestoreWrapped(check, key, written));
      } finally {
        await binding.engineFree(check);
      }
    } else {
      await keys.createIsolatedKey(key);
    }
    if (previous) {
      requireOK(await vault.secretVaultDelete(store, 'storage-key'));
      requireOK(await vault.secretVaultDelete(store, 'state'));
    }
    return Boolean(sealed || previous);
  }
  return async function dispatch(command: Command): Promise<string> {
    if (command.action === 'open')
      return JSON.stringify({ ok: await open(command.account, command.legacy) });
    if (command.action === 'close') {
      await close();
      return '{"ok":true}';
    }
    if (!handle) throw new Error('device_closed');
    switch (command.action) {
      case 'call':
        return binding.engineHandle(handle, JSON.stringify({ ...command.fields, op: command.op }));
      case 'save':
        await save();
        break;
      case 'forget':
        await close();
        requireOK(await vault.secretVaultWipe(store));
        await keys.deleteIsolatedKey(key);
        break;
      default:
        throw new Error('invalid_action');
    }
    return '{"ok":true}';
  };
}
