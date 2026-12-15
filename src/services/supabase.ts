/**
 * AI-BoD data and sign-in, on Bearable's Google Cloud.
 *
 * This keeps the small part of the Supabase client API the app uses
 * (supabase.from(...), supabase.rpc(...), supabase.auth.*) so the rest of the
 * app is unchanged, but:
 *   - sign-in is Firebase Auth (the same user pool as Rosie), and
 *   - data goes to our own server (/api/db), which runs each query as the
 *     signed-in user against Cloud SQL with row level security.
 */
import {
  onAuthStateChanged,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  signOut as firebaseSignOut,
  sendEmailVerification,
  sendPasswordResetEmail,
  updatePassword,
  updateProfile as updateFirebaseProfile,
  type User as FirebaseUser,
} from 'firebase/auth';
import { firebaseAuth } from './firebase';
import { AuthResponse, SignUpData, SignInData, AuthError, AuthErrorCode } from '../types/auth';

// ---------------------------------------------------------------------------
// Users and sessions, shaped like Supabase's so existing code keeps working.
// ---------------------------------------------------------------------------
export interface AppUser {
  id: string;
  email: string;
  email_confirmed_at: string | null;
  user_metadata: { full_name?: string };
  created_at: string;
}

export interface AppSession {
  user: AppUser;
  access_token: string;
  /** Seconds since 1970, like Supabase. */
  expires_at: number;
}

export interface ApiError {
  message: string;
  code?: string;
  details?: unknown;
  status?: number;
}

type AuthEvent =
  | 'INITIAL_SESSION'
  | 'SIGNED_IN'
  | 'SIGNED_OUT'
  | 'TOKEN_REFRESHED'
  | 'USER_UPDATED';

function toAppUser(u: FirebaseUser): AppUser {
  return {
    id: u.uid,
    email: u.email || '',
    email_confirmed_at: u.emailVerified
      ? u.metadata.lastSignInTime || u.metadata.creationTime || null
      : null,
    user_metadata: { full_name: u.displayName || undefined },
    created_at: u.metadata.creationTime
      ? new Date(u.metadata.creationTime).toISOString()
      : new Date().toISOString(),
  };
}

async function toSession(u: FirebaseUser | null, forceRefresh = false): Promise<AppSession | null> {
  if (!u) return null;
  const t = await u.getIdTokenResult(forceRefresh);
  return {
    user: toAppUser(u),
    access_token: t.token,
    expires_at: Math.floor(new Date(t.expirationTime).getTime() / 1000),
  };
}

function authErr(err: any): ApiError {
  return { message: err?.message || 'Sign-in error', code: err?.code };
}

const auth = {
  async signInWithPassword({ email, password }: { email: string; password: string }) {
    try {
      const a = await firebaseAuth();
      const cred = await signInWithEmailAndPassword(a, email, password);
      const session = await toSession(cred.user);
      return { data: { user: session!.user, session }, error: null };
    } catch (err: any) {
      return { data: { user: null, session: null }, error: authErr(err) };
    }
  },

  async signUp({
    email,
    password,
    options,
  }: {
    email: string;
    password: string;
    options?: { data?: { full_name?: string } };
  }) {
    try {
      const a = await firebaseAuth();
      const cred = await createUserWithEmailAndPassword(a, email, password);
      const fullName = options?.data?.full_name?.trim();
      if (fullName)
        await updateFirebaseProfile(cred.user, { displayName: fullName }).catch(() => {});
      await withContinueFallback(withUrl =>
        sendEmailVerification(
          cred.user,
          withUrl ? { url: `${window.location.origin}/` } : undefined
        )
      ).catch(() => {});
      const session = await toSession(cred.user, true);
      if (fullName) {
        await supabase
          .from('users')
          .update({ full_name: fullName })
          .eq('id', cred.user.uid)
          .then(
            () => undefined,
            () => undefined
          );
      }
      return { data: { user: session!.user, session }, error: null };
    } catch (err: any) {
      return { data: { user: null, session: null }, error: authErr(err) };
    }
  },

  async signOut() {
    try {
      await firebaseSignOut(await firebaseAuth());
      return { error: null };
    } catch (err: any) {
      return { error: authErr(err) };
    }
  },

  async getSession() {
    try {
      const a = await firebaseAuth();
      await a.authStateReady();
      return { data: { session: await toSession(a.currentUser) }, error: null };
    } catch (err: any) {
      return { data: { session: null }, error: authErr(err) };
    }
  },

  async refreshSession() {
    try {
      const a = await firebaseAuth();
      await a.authStateReady();
      const session = await toSession(a.currentUser, true);
      return { data: { session, user: session?.user ?? null }, error: null };
    } catch (err: any) {
      return { data: { session: null, user: null }, error: authErr(err) };
    }
  },

  async getUser() {
    try {
      const a = await firebaseAuth();
      await a.authStateReady();
      return { data: { user: a.currentUser ? toAppUser(a.currentUser) : null }, error: null };
    } catch (err: any) {
      return { data: { user: null }, error: authErr(err) };
    }
  },

  onAuthStateChange(callback: (event: AuthEvent, session: AppSession | null) => void) {
    let unsubscribe: (() => void) | null = null;
    let cancelled = false;
    let first = true;
    firebaseAuth()
      .then(a => {
        if (cancelled) return;
        unsubscribe = onAuthStateChanged(a, async u => {
          const event: AuthEvent = first ? 'INITIAL_SESSION' : u ? 'SIGNED_IN' : 'SIGNED_OUT';
          first = false;
          callback(event, await toSession(u).catch(() => null));
        });
      })
      .catch(err => {
        console.error('Sign-in is not available:', err?.message || err);
        if (!cancelled) callback('INITIAL_SESSION', null);
      });
    return {
      data: {
        subscription: {
          unsubscribe: () => {
            cancelled = true;
            unsubscribe?.();
          },
        },
      },
    };
  },

  async resetPasswordForEmail(email: string, opts?: { redirectTo?: string }) {
    try {
      const a = await firebaseAuth();
      // Firebase shows its own reset page; afterwards, send people back to the
      // home page to sign in (the old Supabase /reset-password page isn't used).
      void opts;
      const url = `${window.location.origin}/`;
      await withContinueFallback(withUrl =>
        sendPasswordResetEmail(a, email, withUrl ? { url } : undefined)
      );
      return { data: {}, error: null };
    } catch (err: any) {
      // Don't reveal whether an account exists.
      if (err?.code === 'auth/user-not-found') return { data: {}, error: null };
      return { data: null, error: authErr(err) };
    }
  },

  async updateUser({ password }: { password?: string }) {
    try {
      const a = await firebaseAuth();
      await a.authStateReady();
      if (!a.currentUser) return { data: { user: null }, error: { message: 'Not signed in' } };
      if (password) await updatePassword(a.currentUser, password);
      return { data: { user: toAppUser(a.currentUser) }, error: null };
    } catch (err: any) {
      return { data: { user: null }, error: authErr(err) };
    }
  },

  async resend(_args: { type: string; email: string }) {
    try {
      const a = await firebaseAuth();
      await a.authStateReady();
      if (!a.currentUser) return { data: null, error: { message: 'Please sign in first' } };
      const current = a.currentUser;
      await withContinueFallback(withUrl =>
        sendEmailVerification(current, withUrl ? { url: `${window.location.origin}/` } : undefined)
      );
      return { data: null, error: null };
    } catch (err: any) {
      return { data: null, error: authErr(err) };
    }
  },
};

// ---------------------------------------------------------------------------
// Data: a small query builder that sends one request to /api/db/query.
// ---------------------------------------------------------------------------
type Filter = { column: string; op: string; value: unknown };
interface DbResult<T = any> {
  data: T;
  error: ApiError | null;
  count: number | null;
  status: number;
}

async function postDb(path: string, body: unknown): Promise<DbResult> {
  try {
    // The Authorization header is added by installAuthFetch().
    const r = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const json = await r.json().catch(() => ({}));
    if (!r.ok) {
      const e = json?.error;
      const error: ApiError =
        typeof e === 'object' && e
          ? {
              message: e.message || 'Request failed',
              code: e.code,
              details: e.details,
              status: r.status,
            }
          : {
              message: typeof e === 'string' ? e : `Request failed (${r.status})`,
              status: r.status,
            };
      return { data: null, error, count: null, status: r.status };
    }
    return { data: json.data ?? null, error: null, count: json.count ?? null, status: r.status };
  } catch (err: any) {
    return {
      data: null,
      error: { message: err?.message || 'Network error', code: 'network_error' },
      count: null,
      status: 0,
    };
  }
}

function parseOrValue(op: string, raw: string): unknown {
  if (op === 'in') {
    return raw
      .replace(/^\(/, '')
      .replace(/\)$/, '')
      .split(',')
      .map(s => s.trim().replace(/^"(.*)"$/, '$1'));
  }
  if (op === 'is')
    return raw === 'null' ? null : raw === 'true' ? true : raw === 'false' ? false : raw;
  return raw.replace(/^"(.*)"$/, '$1');
}

/** Parse Supabase's or() string, e.g. "a.eq.x,b.in.(1,2)". */
export function parseOrFilter(expr: string): Filter[] {
  const parts: string[] = [];
  let depth = 0;
  let quoted = false;
  let cur = '';
  for (const ch of expr) {
    if (ch === '"') quoted = !quoted;
    if (!quoted && ch === '(') depth++;
    if (!quoted && ch === ')') depth--;
    if (!quoted && depth === 0 && ch === ',') {
      parts.push(cur);
      cur = '';
    } else cur += ch;
  }
  if (cur) parts.push(cur);
  return parts.map(p => {
    const m = /^\s*([a-z_][a-z0-9_]*)\.([a-z]+)\.(.*)$/i.exec(p);
    if (!m) throw new Error(`Unsupported or() filter: ${p}`);
    return { column: m[1], op: m[2], value: parseOrValue(m[2], m[3]) };
  });
}

class QueryBuilder<T = any> implements PromiseLike<DbResult<T>> {
  private req: Record<string, any>;

  constructor(table: string) {
    this.req = { table, op: 'select', filters: [] as Filter[], or: [] as Filter[][], order: [] };
  }

  select(columns?: string, _opts?: { count?: string; head?: boolean }) {
    if (this.req.op === 'select') this.req.columns = columns;
    else this.req.returning = columns && columns.trim() ? columns : true;
    return this;
  }
  insert(values: any) {
    this.req.op = 'insert';
    this.req.values = values;
    return this;
  }
  upsert(values: any, opts?: { onConflict?: string; ignoreDuplicates?: boolean }) {
    this.req.op = 'upsert';
    this.req.values = values;
    if (opts?.onConflict) this.req.onConflict = opts.onConflict;
    if (opts?.ignoreDuplicates) this.req.ignoreDuplicates = true;
    return this;
  }
  update(values: any) {
    this.req.op = 'update';
    this.req.values = values;
    return this;
  }
  delete() {
    this.req.op = 'delete';
    return this;
  }

  private f(column: string, op: string, value: unknown) {
    this.req.filters.push({ column, op, value });
    return this;
  }
  eq(c: string, v: unknown) {
    return this.f(c, 'eq', v);
  }
  neq(c: string, v: unknown) {
    return this.f(c, 'neq', v);
  }
  gt(c: string, v: unknown) {
    return this.f(c, 'gt', v);
  }
  gte(c: string, v: unknown) {
    return this.f(c, 'gte', v);
  }
  lt(c: string, v: unknown) {
    return this.f(c, 'lt', v);
  }
  lte(c: string, v: unknown) {
    return this.f(c, 'lte', v);
  }
  like(c: string, v: string) {
    return this.f(c, 'like', v);
  }
  ilike(c: string, v: string) {
    return this.f(c, 'ilike', v);
  }
  in(c: string, v: unknown[]) {
    return this.f(c, 'in', v);
  }
  contains(c: string, v: unknown) {
    return this.f(c, 'contains', v);
  }
  is(c: string, v: null | boolean) {
    return this.f(c, 'is', v);
  }
  or(expr: string) {
    this.req.or.push(parseOrFilter(expr));
    return this;
  }
  order(column: string, opts?: { ascending?: boolean; nullsFirst?: boolean }) {
    this.req.order.push({
      column,
      ascending: opts?.ascending !== false,
      nullsFirst: opts?.nullsFirst,
    });
    return this;
  }
  limit(n: number) {
    this.req.limit = n;
    return this;
  }
  range(from: number, to: number) {
    this.req.offset = from;
    this.req.limit = to - from + 1;
    return this;
  }
  single() {
    this.req.single = 'single';
    return this;
  }
  maybeSingle() {
    this.req.single = 'maybe';
    return this;
  }

  then<R1 = DbResult<T>, R2 = never>(
    onfulfilled?: ((value: DbResult<T>) => R1 | PromiseLike<R1>) | null,
    onrejected?: ((reason: any) => R2 | PromiseLike<R2>) | null
  ): PromiseLike<R1 | R2> {
    return postDb('/api/db/query', this.req).then(onfulfilled as any, onrejected as any);
  }
}

// If this site isn't on Firebase's allowed list for return links, send the
// email without a return link rather than failing.
async function withContinueFallback(send: (withUrl: boolean) => Promise<void>) {
  try {
    await send(true);
  } catch (err: any) {
    const code = err?.code || '';
    if (code === 'auth/unauthorized-continue-uri' || code === 'auth/invalid-continue-uri') {
      await send(false);
    } else {
      throw err;
    }
  }
}

export const supabase = {
  auth,
  from<T = any>(table: string) {
    return new QueryBuilder<T>(table);
  },
  rpc<T = any>(name: string, args: Record<string, unknown> = {}): PromiseLike<DbResult<T>> {
    return postDb(`/api/db/rpc/${encodeURIComponent(name)}`, args);
  },
};

/** Shared client for older services that used to call createClient(url, key). */
export function createClient(..._args: unknown[]) {
  return supabase;
}

export interface Database {
  public: {
    Tables: {
      users: {
        Row: {
          id: string;
          email: string;
          full_name: string | null;
          avatar_url: string | null;
          subscription_tier: 'founder' | 'scale-up' | 'enterprise';
          trial_start_date: string | null;
          trial_end_date: string | null;
          is_trial_active: boolean | null;
          email_verified: boolean | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          email: string;
          full_name?: string | null;
          avatar_url?: string | null;
          subscription_tier?: 'founder' | 'scale-up' | 'enterprise';
          trial_start_date?: string | null;
          trial_end_date?: string | null;
          is_trial_active?: boolean | null;
          email_verified?: boolean | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          email?: string;
          full_name?: string | null;
          avatar_url?: string | null;
          subscription_tier?: 'founder' | 'scale-up' | 'enterprise';
          trial_start_date?: string | null;
          trial_end_date?: string | null;
          is_trial_active?: boolean | null;
          email_verified?: boolean | null;
          updated_at?: string;
        };
      };
      celebrity_advisors: {
        Row: {
          id: string;
          name: string;
          title: string;
          company: string;
          expertise: string[];
          personality_traits: string[];
          communication_style: string;
          avatar_url: string | null;
          bio: string;
          investment_thesis: string | null;
          display_order: number | null;
          created_at: string;
        };
      };
      custom_advisors: {
        Row: {
          id: string;
          user_id: string;
          name: string;
          title: string;
          company: string | null;
          expertise: string[];
          personality_description: string;
          communication_style: string;
          background_context: string;
          avatar_emoji: string | null;
          avatar_image: string | null;
          created_at: string;
          updated_at: string;
        };
      };
      conversations: {
        Row: {
          id: string;
          user_id: string;
          advisor_id: string;
          advisor_type: 'celebrity' | 'custom';
          mode: 'pitch_practice' | 'strategic_planning' | 'due_diligence' | 'quick_consultation';
          messages: any;
          metadata: any;
          created_at: string;
          updated_at: string;
        };
      };
      documents: {
        Row: {
          id: string;
          user_id: string;
          filename: string;
          file_type: string;
          file_size: number;
          content_text: string | null;
          upload_date: string;
          analysis_status: 'pending' | 'processing' | 'completed' | 'error';
          analysis_results: any | null;
        };
      };
      voice_sessions: {
        Row: {
          id: string;
          user_id: string;
          type: 'pitch_practice' | 'advisor_conversation';
          duration: number;
          transcript: string;
          analysis: any | null;
          created_at: string;
        };
      };
      usage_stats: {
        Row: {
          id: string;
          user_id: string;
          ai_advisor_hours_used: number;
          document_analyses_used: number;
          pitch_practice_sessions_used: number;
          custom_advisors_created: number;
          updated_at: string;
        };
      };
    };
  };
}

/** True when our server and sign-in are reachable. */
export const testSupabaseConnectivity = async (timeoutMs: number = 3000) => {
  try {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), timeoutMs);
    const r = await fetch('/api/auth/config', { signal: controller.signal });
    clearTimeout(t);
    return r.ok;
  } catch {
    return false;
  }
};

const categorizeAuthError = (error: any): AuthError => {
  const code: string = error?.code || '';
  const message: string = error?.message || '';
  if (
    [
      'auth/invalid-credential',
      'auth/wrong-password',
      'auth/user-not-found',
      'auth/invalid-email',
    ].includes(code)
  ) {
    return {
      message:
        'Invalid email or password. Please check your credentials or sign up for a new account.',
      code: AuthErrorCode.INVALID_CREDENTIALS,
    };
  }
  if (code === 'auth/email-already-in-use') {
    return {
      message:
        'This email already has a Bearable account (the same sign-in works for Rosie). Sign in with that password, or use Forgot Password to set a new one.',
      code: AuthErrorCode.EMAIL_EXISTS,
    };
  }
  if (code === 'auth/weak-password' || code === 'auth/password-does-not-meet-requirements') {
    return {
      message: 'Please choose a stronger password (at least 6 characters).',
      code: AuthErrorCode.WEAK_PASSWORD,
    };
  }
  if (code === 'auth/network-request-failed' || /network|fetch/i.test(message)) {
    return {
      message: 'Could not reach the sign-in service. Please check your connection and try again.',
      code: AuthErrorCode.NETWORK_ERROR,
    };
  }
  if (code === 'auth/too-many-requests') {
    return {
      message: 'Too many attempts. Please wait a few minutes and try again.',
      code: AuthErrorCode.UNKNOWN,
    };
  }
  return {
    message: 'Something went wrong signing in. Please try again.',
    code: AuthErrorCode.UNKNOWN,
  };
};

export const signIn = async (
  email: string,
  password: string
): Promise<AuthResponse<SignInData>> => {
  const { data, error } = await supabase.auth.signInWithPassword({ email, password });
  if (error) return { data: null, error: categorizeAuthError(error) };
  return { data: data as any, error: null };
};

export const signUp = async (
  email: string,
  password: string,
  fullName?: string
): Promise<AuthResponse<SignUpData>> => {
  const { data, error } = await supabase.auth.signUp({
    email,
    password,
    options: { data: { full_name: fullName } },
  });
  if (error) return { data: null, error: categorizeAuthError(error) };
  return { data: data as any, error: null };
};

export const signOut = async () => supabase.auth.signOut();

export const getCurrentUser = async () => {
  const { data, error } = await supabase.auth.getUser();
  return { user: data.user, error };
};

/** Type of the shared client, for code that used Supabase's SupabaseClient type. */
export type SupabaseClient = typeof supabase;
