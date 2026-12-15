/**
 * Test-only Supabase client double.
 *
 * Every `supabase.from(table)...` chain is recorded as a `QueryCall` so tests can
 * assert exactly which table, filters and payloads were used (authorization scoping,
 * upsert conflict keys, etc). The result of each chain is decided by `respond()`.
 *
 * Usage in a test file:
 *   vi.mock('./supabase', async () => ({ supabase: (await import('../test/supabaseMock')).supabaseMock.client }));
 */
import { vi } from 'vitest';

export interface QueryOp {
  method: string;
  args: any[];
}

export interface QueryCall {
  table: string;
  ops: QueryOp[];
}

export interface QueryResult {
  data?: any;
  error?: any;
}

type Responder = (call: QueryCall) => QueryResult | Promise<QueryResult>;

const CHAIN_METHODS = [
  'select', 'insert', 'update', 'upsert', 'delete',
  'eq', 'neq', 'in', 'is', 'order', 'limit', 'range',
  'single', 'maybeSingle',
];

function createSupabaseMock() {
  const calls: QueryCall[] = [];
  let responder: Responder = () => ({ data: null, error: null });

  /** `supabase.rpc(fn, args)` is recorded as a call on table `rpc:<fn>`. */
  const rpc = vi.fn((fn: string, args?: any) => {
    const builder = from(`rpc:${fn}`);
    calls[calls.length - 1].ops.push({ method: 'rpc', args: [args] });
    return builder;
  });

  const from = vi.fn((table: string) => {
    const call: QueryCall = { table, ops: [] };
    calls.push(call);
    const builder: any = {};
    for (const m of CHAIN_METHODS) {
      builder[m] = (...args: any[]) => {
        call.ops.push({ method: m, args });
        return builder;
      };
    }
    // Make the chain awaitable like the real PostgrestBuilder.
    builder.then = (onFulfilled: any, onRejected: any) =>
      Promise.resolve()
        .then(() => responder(call))
        .then((r) => ({ data: r?.data ?? null, error: r?.error ?? null }))
        .then(onFulfilled, onRejected);
    return builder;
  });

  const mfa = {
    getAuthenticatorAssuranceLevel: vi.fn(async (): Promise<any> => ({ data: { currentLevel: 'aal1', nextLevel: 'aal1' }, error: null })),
    listFactors: vi.fn(async (): Promise<any> => ({ data: { all: [], totp: [], phone: [] }, error: null })),
    enroll: vi.fn(async (): Promise<any> => ({ data: null, error: null })),
    challengeAndVerify: vi.fn(async (): Promise<any> => ({ data: {}, error: null })),
    unenroll: vi.fn(async (): Promise<any> => ({ data: {}, error: null })),
  };

  const auth = {
    signOut: vi.fn(async () => ({ error: null })),
    getSession: vi.fn(async () => ({ data: { session: null }, error: null })),
    admin: { signOut: vi.fn(async () => ({ error: null })) },
    mfa,
  };

  const functions = { invoke: vi.fn(async () => ({ data: null, error: null })) };

  return {
    client: { from, rpc, auth, functions } as any,
    calls,
    /** Decide what each query resolves to. Throwing simulates a network failure. */
    respond(fn: Responder) {
      responder = fn;
    },
    reset() {
      calls.length = 0;
      responder = () => ({ data: null, error: null });
      from.mockClear();
      rpc.mockClear();
      auth.signOut.mockClear();
      auth.admin.signOut.mockClear();
      functions.invoke.mockClear();
      for (const fn of Object.values(mfa)) fn.mockReset();
      mfa.getAuthenticatorAssuranceLevel.mockResolvedValue({ data: { currentLevel: 'aal1', nextLevel: 'aal1' }, error: null });
      mfa.listFactors.mockResolvedValue({ data: { all: [], totp: [], phone: [] }, error: null });
      mfa.enroll.mockResolvedValue({ data: null, error: null });
      mfa.challengeAndVerify.mockResolvedValue({ data: {}, error: null });
      mfa.unenroll.mockResolvedValue({ data: {}, error: null });
    },
    /** Helpers for assertions */
    op(call: QueryCall, method: string): QueryOp | undefined {
      return call.ops.find((o) => o.method === method);
    },
    eqFilters(call: QueryCall): Record<string, any> {
      const out: Record<string, any> = {};
      for (const o of call.ops) if (o.method === 'eq') out[o.args[0]] = o.args[1];
      return out;
    },
  };
}

export const supabaseMock = createSupabaseMock();
