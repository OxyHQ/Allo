export class EngineError extends Error {
  constructor(
    readonly code: string,
    readonly accounts: string[] = [],
    readonly head?: number,
    readonly wanted?: number,
  ) {
    super(code);
  }
}

export type Command =
  | { action: 'open'; account: string; legacy?: string }
  | { action: 'call'; op: string; fields: Record<string, unknown> }
  | { action: 'save' | 'forget' | 'close' };

export type Endpoint = (command: Command) => Promise<string>;
export interface Installation {
  request: Endpoint;
  read(key: string): string | null;
  write(key: string, value: string | null): void;
  lock<T>(work: () => Promise<T>): Promise<T>;
  dispose(): void;
}

export function unwrap<T>(raw: string): T {
  const reply = JSON.parse(raw) as {
    ok: T;
    error?: { code: string; accounts?: string[]; head?: number; wanted?: number };
  };
  if (reply.error) {
    const { code, accounts, head, wanted } = reply.error;
    throw new EngineError(code, accounts, head, wanted);
  }
  return reply.ok;
}

// The only operations available to the page are opening its own device,
// invoking the engine API and saving or closing that device. State wrapping
// and all vault access stay in the worker or the native module.
export class Engine {
  constructor(private readonly endpoint: Endpoint) {}
  async open(account: string, legacy?: string) {
    return unwrap<boolean>(await this.endpoint({ action: 'open', account, legacy }));
  }
  async call<T = unknown>(op: string, fields: Record<string, unknown> = {}) {
    return unwrap<T>(await this.endpoint({ action: 'call', op, fields }));
  }
  async save() {
    unwrap(await this.endpoint({ action: 'save' }));
  }
  async close() {
    unwrap(await this.endpoint({ action: 'close' }));
  }
  async forget() {
    unwrap(await this.endpoint({ action: 'forget' }));
  }
}
