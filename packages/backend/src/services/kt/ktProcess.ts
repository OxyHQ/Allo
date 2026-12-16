/**
 * The `allo-kt serve` child process (packages/engine/kt): one JSON request per line on its stdin, one reply per line
 * on its stdout, answered in order. Calls are queued so exactly one is in flight. The binary is `ALLO_KT_BIN`
 * (default `allo-kt` on the PATH).
 */
import type { Subprocess } from 'bun';

type Reply = { ok?: unknown; error?: string };

export class KtProcessError extends Error {}

export class KtProcess {
  private readonly child: Subprocess<'pipe', 'pipe', 'inherit'>;
  private readonly pending: Array<{ resolve: (v: unknown) => void; reject: (e: Error) => void }> =
    [];
  private tail: Promise<unknown> = Promise.resolve();
  private closed = false;
  /** Resolves when the child is gone, however it went (killed, crashed, `close`). */
  readonly exited: Promise<number>;

  constructor(binary: string = process.env.ALLO_KT_BIN ?? 'allo-kt') {
    this.child = Bun.spawn([binary, 'serve'], { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' });
    void this.read();
    this.exited = this.child.exited.then((code) => {
      this.fail(new KtProcessError('allo-kt exited'));
      return code;
    });
  }

  private fail(error: Error): void {
    this.closed = true;
    for (const waiter of this.pending.splice(0)) waiter.reject(error);
  }

  private async read(): Promise<void> {
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of this.child.stdout) {
      buffer += decoder.decode(chunk, { stream: true });
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        const waiter = this.pending.shift();
        if (waiter) {
          try {
            const reply = JSON.parse(line) as Reply;
            if (reply.error !== undefined) waiter.reject(new KtProcessError(reply.error));
            else waiter.resolve(reply.ok);
          } catch {
            waiter.reject(new KtProcessError('allo-kt answered something that is not JSON'));
          }
        }
        newline = buffer.indexOf('\n');
      }
    }
  }

  get pid(): number {
    return this.child.pid;
  }

  /** One request; replies come back in order, so calls are serialised. */
  call<T>(request: Record<string, unknown>): Promise<T> {
    const next = this.tail.then(
      () =>
        new Promise<unknown>((resolve, reject) => {
          if (this.closed) {
            reject(new KtProcessError('allo-kt is not running'));
            return;
          }
          this.pending.push({ resolve, reject });
          this.child.stdin.write(`${JSON.stringify(request)}\n`);
          void this.child.stdin.flush();
        }),
    );
    this.tail = next.catch(() => undefined);
    return next as Promise<T>;
  }

  async close(): Promise<void> {
    this.closed = true;
    try {
      this.child.stdin.end();
    } catch {}
    this.child.kill();
    await this.child.exited;
  }
}
