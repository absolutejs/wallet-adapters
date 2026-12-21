// What the Stripe wallet adapter saw while it ran, for the checks in
// `@absolutejs/wallet-stripe/health`: Stripe calls to open deposit checkouts,
// webhook deliveries, and reconciliation outcomes.
//
// The log is per process and lives on `globalThis` under a registered symbol,
// so every bundled entry point shares one log. Only call names and outcome
// kinds are kept: never a session, event, customer, amount or key.

export type StripeWalletHealthSeries = "checkout" | "reconcile" | "webhooks";

export type StripeWalletFailureKind =
  | "busy"
  | "credentials"
  | "down"
  | "error"
  | "invalid"
  | "rejected"
  | "signature"
  | "timeout";

export type StripeWalletHealthEvent = {
  at: number;
  key: string;
  kind: StripeWalletFailureKind | "success";
  ok: boolean;
};

export type StripeWalletHealthCounts = { failed: number; ok: number };

type StripeWalletHealthLog = {
  counts: Map<string, Map<number, StripeWalletHealthCounts>>;
  lastSuccess: Map<string, number>;
  series: Map<StripeWalletHealthSeries, StripeWalletHealthEvent[]>;
};

const MINUTE = 60_000;
const RETENTION_MS = 60 * MINUTE;
const MAX_EVENTS = 500;
const MAX_KEYS = 1_000;
const SUCCESS_SPACING_MS = 1_000;
const STATE = Symbol.for("@absolutejs/wallet-stripe/health-log");

const isLog = (value: unknown): value is StripeWalletHealthLog =>
  value instanceof Object &&
  Reflect.get(value, "series") instanceof Map &&
  Reflect.get(value, "lastSuccess") instanceof Map;

const sharedLog = () => {
  const existing: unknown = Reflect.get(globalThis, STATE);
  if (isLog(existing)) return existing;
  const fresh: StripeWalletHealthLog = {
    counts: new Map(),
    lastSuccess: new Map(),
    series: new Map(),
  };
  Reflect.set(globalThis, STATE, fresh);
  return fresh;
};

const log = sharedLog();

const capped = <Key>(entries: {
  size: number;
  delete: (key: Key) => boolean;
  keys: () => Iterable<Key>;
}) => {
  for (const key of entries.keys()) {
    if (entries.size <= MAX_KEYS) return;
    entries.delete(key);
  }
};

const count = (
  name: string,
  added: Partial<StripeWalletHealthCounts>,
  when: number,
) => {
  let minutes = log.counts.get(name);
  if (!minutes) {
    minutes = new Map();
    log.counts.set(name, minutes);
    capped(log.counts);
  }
  const minute = Math.floor(when / MINUTE) * MINUTE;
  let counts = minutes.get(minute);
  if (!counts) {
    counts = { failed: 0, ok: 0 };
    minutes.set(minute, counts);
    for (const at of minutes.keys())
      if (at < when - RETENTION_MS) minutes.delete(at);
  }
  counts.failed += added.failed ?? 0;
  counts.ok += added.ok ?? 0;
};

const append = (
  series: StripeWalletHealthSeries,
  event: StripeWalletHealthEvent,
) => {
  const events = log.series.get(series) ?? [];
  events.push(event);
  if (events.length >= MAX_EVENTS * 2) events.splice(0, MAX_EVENTS);
  log.series.set(series, events);
};

/** Success events are spaced a second apart, but the first one after a failure
 *  is always kept: "in a row" must mean nothing worked in between. */
export const recordStripeWalletSuccess = (
  series: StripeWalletHealthSeries,
  key: string,
  when = Date.now(),
) => {
  const name = `${series}:${key}`;
  count(name, { ok: 1 }, when);
  const last = log.lastSuccess.get(name);
  if (last !== undefined && when - last < SUCCESS_SPACING_MS) return;
  log.lastSuccess.set(name, when);
  capped(log.lastSuccess);
  append(series, { at: when, key, kind: "success", ok: true });
};

export const recordStripeWalletProblem = (
  series: StripeWalletHealthSeries,
  key: string,
  kind: StripeWalletFailureKind,
  when = Date.now(),
) => {
  const name = `${series}:${key}`;
  count(name, { failed: 1 }, when);
  log.lastSuccess.delete(name);
  append(series, { at: when, key, kind, ok: false });
};

const read = (value: unknown, name: string): unknown =>
  value instanceof Object ? Reflect.get(value, name) : undefined;

const MAX_CAUSES = 5;
const causesOf = (error: unknown) => {
  const chain: unknown[] = [];
  for (
    let link = error;
    link instanceof Object &&
    chain.length < MAX_CAUSES &&
    !chain.includes(link);
    link = read(link, "cause")
  )
    chain.push(link);
  return chain;
};

const kindOf = (error: unknown): StripeWalletFailureKind | "refused" => {
  const text = ["name", "code", "message"]
    .map((name) => read(error, name))
    .filter((part) => typeof part === "string")
    .join(" ");
  const status = Number(read(error, "status") ?? read(error, "statusCode"));
  // A card declined, a deposit outside the wallet's policy or a request that
  // isn't from Stripe at all: the adapter working.
  if (
    /StripeCardError|card_declined|insufficient_funds|expired_card|incorrect_cvc|do not honor|outside policy|must not be blank|Unexpected Stripe wallet route|Stripe signature required/iu.test(
      text,
    )
  )
    return "refused";
  // Stripe sent something the wallet can't use: a test event to a live
  // endpoint, or a session without a total.
  if (/Unexpected Stripe event mode|has no total/iu.test(text))
    return "invalid";
  if (
    /SignatureVerification|signature|webhook_signature|No signatures found/iu.test(
      text,
    )
  )
    return "signature";
  if (/StripeAuthenticationError|StripePermissionError|api.?key/iu.test(text))
    return "credentials";
  if (/StripeRateLimitError|lock_timeout/iu.test(text)) return "busy";
  if (/StripeConnectionError|StripeAPIError/iu.test(text)) return "down";
  if (/StripeInvalidRequestError|StripeIdempotencyError/iu.test(text))
    return "rejected";
  if (
    status === 401 ||
    status === 403 ||
    /unauthori[sz]ed|access.?denied|forbidden|permission denied|invalid token/iu.test(
      text,
    )
  )
    return "credentials";
  if (
    status === 429 ||
    /rate.?limit|throttl|slow.?down|too many requests/iu.test(text)
  )
    return "busy";
  if (
    status === 408 ||
    status === 504 ||
    /TimeoutError|ETIMEDOUT|timed? ?out/iu.test(text)
  )
    return "timeout";
  if (
    (status >= 500 && status < 600) ||
    /ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EPIPE|fetch failed|unable to connect/iu.test(
      text,
    )
  )
    return "down";
  if (status >= 400 && status < 500) return "rejected";
  return "error";
};

/** The first cause that says more than "it failed". */
export const stripeWalletFailureKind = (
  error: unknown,
): StripeWalletFailureKind | "refused" =>
  causesOf(error)
    .map(kindOf)
    .find((kind) => kind !== "error") ?? "error";

export const recordStripeWalletFailure = (
  series: StripeWalletHealthSeries,
  key: string,
  error: unknown,
) => {
  const kind = stripeWalletFailureKind(error);
  if (kind === "refused") recordStripeWalletSuccess(series, key);
  else recordStripeWalletProblem(series, key, kind);
};

/** Run something and record how it went. */
export const watchStripeWallet = async <Result>(
  series: StripeWalletHealthSeries,
  key: string,
  run: () => Promise<Result> | Result,
): Promise<Result> => {
  try {
    const result = await run();
    recordStripeWalletSuccess(series, key);
    return result;
  } catch (error) {
    recordStripeWalletFailure(series, key, error);
    throw error;
  }
};

export const stripeWalletCounts = (
  series: StripeWalletHealthSeries,
  key: string,
  since: number,
) => {
  const total: StripeWalletHealthCounts = { failed: 0, ok: 0 };
  for (const [minute, counts] of log.counts.get(`${series}:${key}`) ?? []) {
    if (minute + MINUTE <= since) continue;
    total.failed += counts.failed;
    total.ok += counts.ok;
  }
  return total;
};

export const stripeWalletHealthEvents = (series: StripeWalletHealthSeries) => {
  const oldest = Date.now() - RETENTION_MS;
  return (log.series.get(series) ?? []).filter((event) => event.at >= oldest);
};

/** Forget everything recorded, for tests. */
export const clearStripeWalletHealthLog = () => {
  log.counts.clear();
  log.lastSuccess.clear();
  log.series.clear();
};
