import { AsyncLocalStorage } from 'node:async_hooks';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
const toolContext = new AsyncLocalStorage<AbortSignal | undefined>();

/** Process-local pacing and cooldown, shared by authentication and data requests. */
export class RequestGate {
  private readonly context = new AsyncLocalStorage<boolean>();
  private tail: Promise<unknown> = Promise.resolve();
  private pending = 0;
  private nextStart = 0;
  private blockedUntil = 0;
  constructor(
    private readonly now = () => Date.now(),
    public sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)),
  ) {}
  async run<T>(fn: () => Promise<T>): Promise<T> {
    // got may refresh authentication inside a data response hook. Let that
    // nested request finish without waiting for its own outer request.
    if (this.context.getStore()) return this.execute(fn);
    if (this.pending >= 128) throw new Error('AnyList queue full; request not sent. Retry later.');
    this.pending++;
    const task = this.tail.then(() => this.context.run(true, () => this.execute(fn)));
    this.tail = task.catch(() => {});
    try { return await task; } finally { this.pending--; }
  }
  private async execute<T>(fn: () => Promise<T>): Promise<T> {
    this.checkCooldown();
    await this.sleep(Math.max(0, this.nextStart - this.now()));
    this.checkCooldown();
    if (toolContext.getStore()?.aborted) throw new Error('AnyList request cancelled; request not sent. Reconcile any earlier writes before retrying.');
    this.nextStart = this.now() + 1000;
    try { return await fn(); }
    catch (error) {
      const response = (error as { response?: { statusCode?: number; headers?: Record<string, unknown> } }).response;
      if (response?.statusCode === 429) {
        const raw = String(response.headers?.['retry-after'] ?? '');
        const seconds = /^\d+(\.\d+)?$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw) - this.now();
        this.blockedUntil = this.now() + Math.max(60_000, Number.isFinite(seconds) ? seconds : 300_000);
        throw new Error(`AnyList rate limited this request; retry after ${new Date(this.blockedUntil).toISOString()}. A write may need reconciliation; no automatic replay.`);
      }
      throw error;
    }
  }
  private checkCooldown() {
    if (this.now() < this.blockedUntil) {
      throw new Error(`AnyList cooling down until ${new Date(this.blockedUntil).toISOString()}; request not sent. Retry later.`);
    }
  }
}

// Keep complete MCP operations ordered, including duplicate lookup and verification.
let toolTail: Promise<unknown> = Promise.resolve();
let queuedTools = 0;
export function serialTool<A extends unknown[]>(fn: (...args: A) => Promise<CallToolResult>): (...args: A) => Promise<CallToolResult> {
  return ((...args: A) => {
    if (queuedTools >= 128) return Promise.resolve({ isError: true, content: [{ type: 'text', text: 'AnyList tool queue full; request not sent. Retry later.' }] });
    queuedTools++;
    const task = toolTail.then(() => {
      const signal = (args[1] as { signal?: AbortSignal } | undefined)?.signal;
      if (signal?.aborted) return { isError: true, content: [{ type: 'text' as const, text: 'AnyList request cancelled while queued; request not sent.' }] };
      return toolContext.run(signal, () => fn(...args));
    });
    toolTail = task.catch(() => {});
    return task.finally(() => { queuedTools--; });
  });
}

export function requestCancelled() { return toolContext.getStore()?.aborted ?? false; }
