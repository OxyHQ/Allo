import type { Engine } from './engine';
export interface ChatHost {
  api: string;
  account: string;
  platform: 'web' | 'android';
  name: string;
  clientId: string;
  token(): Promise<string | null>;
  appAssertion(): Promise<string | null>;
}
export class StepError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
  ) {
    super(code);
  }
}

export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
export async function request<T>(
  api: string,
  target: string,
  method: Method,
  headers: Record<string, string>,
  text?: string,
): Promise<T> {
  if (!target.startsWith('/') || target.startsWith('//')) throw new Error('invalid_target');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const response = await fetch(api + target, {
      method,
      headers: {
        ...headers,
        ...(text === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: text,
      signal: controller.signal,
      redirect: 'error',
      credentials: 'omit',
    });
    const raw = await response.text();
    if (!response.ok) {
      let code = 'status_' + response.status;
      if (raw && response.headers.get('content-type')?.includes('json'))
        code = JSON.parse(raw)?.error?.code ?? code;
      throw new StepError(code, response.status);
    }
    return (raw ? JSON.parse(raw) : null) as T;
  } finally {
    clearTimeout(timer);
  }
}

export class ChatApi {
  constructor(
    readonly host: ChatHost,
    private readonly engine: Engine,
    private readonly revoked: () => Promise<void>,
  ) {}
  async token() {
    const token = await this.host.token();
    if (!token) throw new StepError('signed_out', 401);
    return token;
  }
  async plain<T>(
    method: Method,
    target: string,
    body?: unknown,
    extra: Record<string, string> = {},
  ): Promise<T> {
    return request<T>(
      this.host.api,
      target,
      method,
      { ...extra, authorization: 'Bearer ' + (await this.token()) },
      JSON.stringify(body),
    );
  }
  async signed<T>(
    method: Method,
    target: string,
    body?: unknown,
    extra: Record<string, string> = {},
  ): Promise<T> {
    const text = JSON.stringify(body);
    const signature = await this.engine.call<Record<string, string>>('signRequest', {
      method,
      target,
      timestampMs: Date.now(),
      body: text ?? '',
    });
    const headers = { ...signature, ...extra, authorization: 'Bearer ' + (await this.token()) };
    try {
      return await request<T>(this.host.api, target, method, headers, text);
    } catch (error) {
      if (error instanceof StepError && error.code === 'instance_revoked') await this.revoked();
      throw error;
    }
  }
}
