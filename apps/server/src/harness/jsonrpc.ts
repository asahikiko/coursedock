import type { Writable } from 'node:stream';
import { AsyncQueue, readLines } from '../util/async.ts';
import type { ProcessHandle } from '../sandbox/process.ts';

export type RpcIncoming =
  | { kind: 'notification'; method: string; params: any }
  | { kind: 'request'; id: number | string; method: string; params: any }
  | { kind: 'exit'; code: number | null };

/** Newline-delimited JSON-RPC 2.0 over a child's stdio, as Codex app-server speaks it. */
export class JsonRpcPeer {
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  readonly incoming = new AsyncQueue<RpcIncoming>();
  private stdin: Writable;
  private closed = false;

  constructor(private proc: ProcessHandle, private onStderr?: (line: string) => void) {
    this.stdin = proc.stdin;
    void this.pump();
    void this.pumpStderr();
  }

  private async pump() {
    try {
      for await (const line of readLines(this.proc.stdout)) {
        let msg: any;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
          const p = this.pending.get(msg.id);
          if (p) {
            this.pending.delete(msg.id);
            if (msg.error) p.reject(new Error(msg.error.message ?? JSON.stringify(msg.error)));
            else p.resolve(msg.result);
          }
        } else if (msg.method && msg.id !== undefined) {
          this.incoming.push({ kind: 'request', id: msg.id, method: msg.method, params: msg.params });
        } else if (msg.method) {
          this.incoming.push({ kind: 'notification', method: msg.method, params: msg.params });
        }
      }
    } catch { /* stream closed */ }
    const code = await this.proc.exited;
    this.closed = true;
    for (const p of this.pending.values()) p.reject(new Error('agent process exited'));
    this.pending.clear();
    this.incoming.push({ kind: 'exit', code });
    this.incoming.end();
  }

  private async pumpStderr() {
    try {
      for await (const line of readLines(this.proc.stderr)) this.onStderr?.(line);
    } catch { /* closed */ }
  }

  private write(obj: unknown) {
    if (this.closed || !this.stdin.writable) return;
    this.stdin.write(JSON.stringify(obj) + '\n');
  }

  request<T = any>(method: string, params?: unknown): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.write({ jsonrpc: '2.0', id, method, params: params ?? {} });
    });
  }
  notify(method: string, params?: unknown) {
    this.write({ jsonrpc: '2.0', method, params: params ?? {} });
  }
  respond(id: number | string, result: unknown) {
    this.write({ jsonrpc: '2.0', id, result });
  }
  respondError(id: number | string, message: string) {
    this.write({ jsonrpc: '2.0', id, error: { code: -32000, message } });
  }
  endInput() {
    try { this.stdin.end(); } catch { /* already closed */ }
  }
}
