// Is a secret usable? Placeholders entered while deploying (dummy, xxxx and so on) must not count as set.
// A guessable key for the admin session, in particular, would let anyone forge a login.
export interface SecretEnv {
  OWNER_GITHUB_ID?: string; GITHUB_CLIENT_ID?: string; GITHUB_CLIENT_SECRET?: string; ADMIN_SESSION_SECRET?: string;
  R2_ACCOUNT_ID?: string; R2_ACCESS_KEY_ID?: string; R2_SECRET_ACCESS_KEY?: string; R2_BUCKET_NAME?: string;
}

/** Long enough and not one repeated character. Does not assume a character set, in case GitHub or Cloudflare change their formats. */
const random = (v: string | undefined, min: number, kinds: number) => { const s = (v ?? '').trim(); return s.length >= min && new Set(s).size >= kinds && !/\s/.test(s); };

const CHECKS: Record<keyof SecretEnv, (v: string | undefined) => boolean> = {
  OWNER_GITHUB_ID: (v) => /^[1-9][0-9]*$/.test((v ?? '').trim()),
  GITHUB_CLIENT_ID: (v) => random(v, 16, 6),
  GITHUB_CLIENT_SECRET: (v) => random(v, 32, 8),
  ADMIN_SESSION_SECRET: (v) => random(v, 32, 8),
  R2_ACCOUNT_ID: (v) => /^[0-9a-f]{32}$/i.test((v ?? '').trim()),
  R2_ACCESS_KEY_ID: (v) => random(v, 16, 6),
  R2_SECRET_ACCESS_KEY: (v) => random(v, 32, 8),
  R2_BUCKET_NAME: (v) => /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test((v ?? '').trim()),
};
export const usable = (env: SecretEnv, k: keyof SecretEnv) => CHECKS[k](env[k]);

export const REQUIRED = ['OWNER_GITHUB_ID', 'GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET'] as const;
export const setupDone = (env: SecretEnv) => REQUIRED.every((k) => usable(env, k));
export const r2Ready = (env: SecretEnv) => (['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET_NAME'] as const).every((k) => usable(env, k));

/** Key that signs admin sessions. null if there is no usable value (then nobody can log in). */
export const sessionSecret = (env: SecretEnv): string | null =>
  usable(env, 'ADMIN_SESSION_SECRET') ? env.ADMIN_SESSION_SECRET! : usable(env, 'GITHUB_CLIENT_SECRET') ? env.GITHUB_CLIENT_SECRET! : null;
