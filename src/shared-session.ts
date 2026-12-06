import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { mkdirSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

type Tokens = { clientId?: string; accessToken?: string; refreshToken?: string };
type State = { nextStart: number; blockedUntil: number; tokens?: string };
/** One bounded row per configured account. SQLite releases ownership on process exit. */
export class SharedSession {
  private readonly context = new AsyncLocalStorage<State>();
  private readonly db: DatabaseSync;
  private readonly key: Buffer;
  constructor(email: string, password: string, directory = process.env.ANYLIST_STATE_DIR || join(homedir(), '.cache', 'anylist-mcp')) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);
    const file = join(directory, createHash('sha256').update(email.trim().toLowerCase()).digest('hex') + '.sqlite');
    this.db = new DatabaseSync(file);
    chmodSync(file, 0o600);
    this.db.exec('PRAGMA busy_timeout=30000; PRAGMA journal_mode=DELETE; CREATE TABLE IF NOT EXISTS session (id INTEGER PRIMARY KEY CHECK(id=1), state TEXT NOT NULL)');
    this.db.exec('PRAGMA busy_timeout=0');
    this.key = createHash('sha256').update(password).digest();
  }
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.context.getStore()) return fn();
    const deadline = Date.now() + 30_000;
    while (true) {
      try { this.db.exec('BEGIN IMMEDIATE'); break; }
      catch (error) {
        if ((error as {errcode?: number}).errcode !== 5) throw error;
        if (Date.now() >= deadline) throw new Error('AnyList shared session busy; request not sent. Retry later.');
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    }
    try {
      const row = this.db.prepare('SELECT state FROM session WHERE id=1').get();
      const state: State = row ? JSON.parse(String(row.state)) : { nextStart: 0, blockedUntil: 0 };
      return await this.context.run(state, async () => {
        try { return await fn(); }
        finally {
          this.db.prepare('INSERT OR REPLACE INTO session VALUES (1, ?)').run(JSON.stringify(state));
          this.db.exec('COMMIT');
        }
      });
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* COMMIT may already have completed. */ }
      throw error;
    }
  }
  private state(): State {
    const state = this.context.getStore();
    if (!state) throw new Error('Shared session requires transaction');
    return state;
  }
  load(client: Tokens) {
    const saved = this.state().tokens;
    if (!saved) return;
    const [iv, tag, body] = saved.split('.').map(s => Buffer.from(s, 'base64'));
    const cipher = createDecipheriv('aes-256-gcm', this.key, iv);
    cipher.setAuthTag(tag);
    const tokens = JSON.parse(Buffer.concat([cipher.update(body), cipher.final()]).toString());
    Object.assign(client, tokens);
  }
  save(client: Tokens) {
    if (!client.accessToken || !client.refreshToken || !client.clientId) return;
    const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const body = Buffer.concat([cipher.update(JSON.stringify({clientId:client.clientId,accessToken:client.accessToken,refreshToken:client.refreshToken})), cipher.final()]);
    this.state().tokens = [iv, cipher.getAuthTag(), body].map(b => b.toString('base64')).join('.');
  }
  async resetTokens() { await this.run(async () => { delete this.state().tokens; }); }
  close() { this.db.close(); }
  async request<T>(fn: () => Promise<T>, cancelled: () => boolean): Promise<T> {
    const state = this.state();
    const check = () => {
      if (Date.now() < state.blockedUntil) throw new Error(`AnyList cooling down until ${new Date(state.blockedUntil).toISOString()}; request not sent. Retry later.`);
      if (cancelled()) throw new Error('AnyList request cancelled; request not sent.');
    };
    check();
    await new Promise(resolve => setTimeout(resolve, Math.max(0, state.nextStart - Date.now())));
    check();
    state.nextStart = Date.now() + 1000;
    try { return await fn(); }
    catch (error) {
      const response = (error as {response?: {statusCode?: number; headers?: Record<string, unknown>}}).response;
      if (response?.statusCode === 429) {
        const raw = String(response.headers?.['retry-after'] ?? '');
        const delay = /^\d+(\.\d+)?$/.test(raw) ? Number(raw)*1000 : Date.parse(raw)-Date.now();
        state.blockedUntil = Date.now()+Math.max(60_000, Number.isFinite(delay)?delay:300_000);
        throw Object.assign(new Error(`AnyList rate limited this request; retry after ${new Date(state.blockedUntil).toISOString()}. A write may need reconciliation; no automatic replay.`), { response });
      }
      throw error;
    }
  }
}
