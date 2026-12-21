/**
 * `@absolutejs/wallet-stripe/health` — the health checks of the Stripe wallet
 * adapter, for `@absolutejs/health`. Each check is described, so a status page
 * can import it. All of them are for the team.
 *
 *   const checker = createHealthChecker({
 *     checks: [...createWalletHealthChecks(), ...createStripeWalletHealthChecks()],
 *   });
 *
 * Nothing to wire: `createStripeWalletAdapter` and
 * `createStripeWalletReconciler` record what they do. A deposit outside the
 * wallet's policy, or a request that isn't from Stripe, is the adapter
 * working. No message holds a session, event, customer, amount or key.
 */
import type {
  CheckResult,
  HealthCheckDefinition,
  HealthDescription,
  HealthStatus,
} from "@absolutejs/health";
import {
  stripeWalletCounts,
  stripeWalletHealthEvents,
  type StripeWalletFailureKind,
  type StripeWalletHealthEvent,
  type StripeWalletHealthSeries,
} from "./healthLog";

export {
  clearStripeWalletHealthLog,
  type StripeWalletHealthEvent,
} from "./healthLog";

export type StripeWalletHealthCheckName =
  | "wallet_stripe_checkout"
  | "wallet_stripe_webhooks"
  | "wallet_stripe_reconcile";

export type StripeWalletHealthOptions = {
  /** Suggested status page heading, for checks you make public. */
  group?: string;
  /** The window failures are counted over. Default 15 min. */
  windowMs?: number;
  /** Failures in a row, with no success between, that fail a check. Default 3.
   *  A refused API key fails at once. */
  failAfter?: number;
  /** After the checks are created, how long a failing check passes (with
   *  `observed.wouldBe`). Default 2 min. Deposits the ledger never credited
   *  are never graced. */
  graceMs?: number;
  /** Leave out checks for parts the app doesn't use. */
  exclude?: readonly StripeWalletHealthCheckName[];
  /** Per check: change its title, impact, audience, group or summary. */
  describe?: Partial<
    Record<StripeWalletHealthCheckName, Partial<HealthDescription>>
  >;
  /** Clock, for tests. */
  now?: () => number;
};

const SOURCE = "@absolutejs/wallet-stripe";
const MINUTE = 60_000;
const DEFAULT_WINDOW_MS = 15 * MINUTE;
const DEFAULT_GRACE_MS = 2 * MINUTE;
const DEFAULT_FAIL_AFTER = 3;
/* Half of them failing is broken, even when others get through. */
const BROKEN_SHARE = 0.5;
const ATTEMPTS_TO_JUDGE = 5;

/* These stay until someone changes the configuration, so one is enough. */
const LASTING: readonly StripeWalletHealthEvent["kind"][] = ["credentials"];
const REASONS: Partial<Record<StripeWalletFailureKind, string>> = {
  busy: ": Stripe is rate limiting",
  credentials: ": Stripe refuses the API key",
  down: ": Stripe can't be reached",
  invalid:
    ": Stripe sends what the wallet can't use (a test event to a live endpoint?)",
  rejected: ": Stripe refuses the request",
  signature:
    ": signatures don't match (is the stored webhook signing secret current?)",
  timeout: ": Stripe doesn't answer in time",
};

const verdict = (
  status: HealthStatus,
  message: string,
  observed?: Record<string, unknown>,
): CheckResult => ({ message, status, ...(observed && { observed }) });

const failuresInRow = (events: readonly StripeWalletHealthEvent[]) =>
  events.slice(events.findLastIndex((event) => event.ok) + 1);

const plural = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;
const times = (count: number) => plural(count, "time", "times");

const reason = (events: readonly StripeWalletHealthEvent[]) => {
  const [first] = events;
  return first &&
    first.kind !== "success" &&
    events.every((event) => event.kind === first.kind)
    ? (REASONS[first.kind] ?? "")
    : "";
};

export const createStripeWalletHealthChecks = (
  options: StripeWalletHealthOptions = {},
) => {
  const now = options.now ?? Date.now;
  const createdAt = now();
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const failAfter = options.failAfter ?? DEFAULT_FAIL_AFTER;
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
  const excluded = new Set(options.exclude ?? []);
  const inWindow = `in the last ${Math.round(windowMs / MINUTE)} min`;

  /* Results that need a person from the first moment. */
  const ungraced = new WeakSet<CheckResult>();
  const graced = (result: CheckResult): CheckResult =>
    result.status !== "pass" &&
    !ungraced.has(result) &&
    now() - createdAt < graceMs
      ? verdict("pass", `Starting: ${result.message}`, {
          ...result.observed,
          wouldBe: result.status,
        })
      : result;

  const checks: HealthCheckDefinition[] = [];
  const add = (
    name: StripeWalletHealthCheckName,
    description: Omit<HealthDescription, "impact"> &
      Partial<Pick<HealthDescription, "impact">>,
    check: () => CheckResult | Promise<CheckResult>,
  ) => {
    if (excluded.has(name)) return;
    const audience =
      options.describe?.[name]?.audience ?? description.audience ?? "team";
    checks.push({
      check: async () => graced(await check()),
      describe: {
        impact: "degraded",
        ...(options.group && audience === "public" && { group: options.group }),
        ...description,
        ...options.describe?.[name],
        audience,
        source: SOURCE,
      },
      kind: "readiness",
      name,
    });
  };

  /* Each part is judged by itself, so one that always fails can't hide behind
   * the others. */
  const judge = (
    series: StripeWalletHealthSeries,
    words: { failed: string; working: string },
    settings: { quiet?: StripeWalletFailureKind; share?: number } = {},
  ) => {
    const since = now() - windowMs;
    const tolerated = settings.share ?? 0;
    const events = stripeWalletHealthEvents(series).filter(
      (event) => event.at >= since,
    );
    const byPart = Map.groupBy(events, (event) => event.key);
    const parts = [...byPart].map(([key, own]) => {
      const counts = stripeWalletCounts(series, key, since);
      return {
        counts,
        failures: own.filter((event) => !event.ok),
        key,
        row: failuresInRow(own),
        share: counts.failed / Math.max(1, counts.failed + counts.ok),
      };
    });
    const worst = parts.toSorted((a, b) => b.row.length - a.row.length);
    const observed = {
      failing: parts
        .filter((part) => part.failures.length > 0)
        .map((part) => part.key),
      failures: parts.reduce((sum, part) => sum + part.counts.failed, 0),
      failuresInRow: worst[0]?.row.length ?? 0,
      successes: parts.reduce((sum, part) => sum + part.counts.ok, 0),
      windowMs,
    };
    const stays = worst.find(({ row }) => {
      const last = row.at(-1);
      return last !== undefined && LASTING.includes(last.kind);
    });
    if (stays)
      return verdict(
        "fail",
        `${words.failed}${reason(stays.row.slice(-1))}`,
        observed,
      );
    const [longest] = worst;
    if (longest && longest.row.length >= failAfter)
      return verdict(
        "fail",
        `${words.failed} ${times(longest.row.length)} in a row${reason(longest.row)}`,
        observed,
      );
    const message = (part: (typeof parts)[number]) =>
      `${words.failed} ${times(part.counts.failed)} ${inWindow}${reason(part.failures)}`;
    const broken = parts.find(
      ({ counts, share }) =>
        counts.failed + counts.ok >= ATTEMPTS_TO_JUDGE && share >= BROKEN_SHARE,
    );
    if (broken) return verdict("fail", message(broken), observed);
    // A quiet kind only counts in a row or as a broken share: anyone can
    // send one forged request.
    const some = parts.find(
      ({ failures, share }) =>
        failures.some((event) => event.kind !== settings.quiet) &&
        share >= tolerated,
    );
    if (some) return verdict("warn", message(some), observed);
    return verdict("pass", words.working, observed);
  };

  add(
    "wallet_stripe_checkout",
    {
      impact: "partial_outage",
      summary:
        "Stripe Checkout sessions for wallet deposits can't be opened, so nobody can add money. A deposit outside the wallet's policy is refused and doesn't count.",
      title: "Wallet deposits",
    },
    () =>
      judge("checkout", {
        failed: "Opening a deposit checkout failed",
        working: "Deposit checkouts open",
      }),
  );

  add(
    "wallet_stripe_webhooks",
    {
      impact: "partial_outage",
      summary:
        "Stripe's payment events can't be verified, looked up or recorded, so paid deposits, refunds and disputes don't reach the ledger. Signatures that stop matching usually mean the stored signing secret is out of date; one forged request doesn't count.",
      title: "Deposit events",
    },
    () =>
      judge(
        "webhooks",
        {
          failed: "Handling a Stripe wallet event failed",
          working: "Stripe wallet events are handled",
        },
        { quiet: "signature" },
      ),
  );

  add(
    "wallet_stripe_reconcile",
    {
      impact: "partial_outage",
      summary:
        "Reconciliation finds a deposit Stripe settled that the ledger never credited, or credited differently; the webhook endpoint disabled or moved; a deposit with no delivery receipt; or Stripe and the ledger unreachable.",
      title: "Deposit reconciliation",
    },
    () => {
      const since = now() - windowMs;
      const events = stripeWalletHealthEvents("reconcile").filter(
        (event) => event.at >= since,
      );
      const count = (key: string) =>
        events.filter((event) => event.key === key && !event.ok).length;
      const uncredited = count("missing");
      const differ = count("conflict");
      const lookups = events.filter((event) => event.key === "lookup");
      const observed = {
        conflicts: differ,
        lookupFailures: lookups.length,
        missingReceipts: count("delivery"),
        uncredited,
        unreadableLedger: count("journal"),
        windowMs,
      };
      if (uncredited + differ > 0) {
        const result = verdict(
          "fail",
          [
            uncredited > 0 &&
              `Stripe settled ${plural(uncredited, "deposit", "deposits")} the ledger never credited`,
            differ > 0 &&
              `${plural(differ, "deposit was", "deposits were")} credited differently from Stripe`,
          ]
            .filter(Boolean)
            .join("; "),
          observed,
        );
        ungraced.add(result);
        return result;
      }
      // The endpoint stays wrong until something past it succeeds.
      const lastEndpoint = events.findLast(
        (event) =>
          event.key === "endpoint" ||
          (event.ok && event.key !== "invalid" && event.key !== "delivery"),
      );
      if (lastEndpoint?.key === "endpoint" && !lastEndpoint.ok)
        return verdict(
          "fail",
          "The Stripe webhook endpoint is disabled, moved or doesn't send Checkout events, so deposits aren't delivered",
          observed,
        );
      const row = failuresInRow(
        events.filter((event) => event.key === "lookup" || event.ok),
      );
      if (row.length >= failAfter)
        return verdict(
          "fail",
          `Reconciling failed ${times(row.length)} in a row${reason(row)}`,
          observed,
        );
      const warnings = [
        observed.missingReceipts > 0 &&
          `${plural(observed.missingReceipts, "deposit has", "deposits have")} no delivery receipt (a webhook never arrived or wasn't recorded)`,
        observed.unreadableLedger > 0 &&
          `the ledger couldn't be read for ${plural(observed.unreadableLedger, "deposit", "deposits")}`,
        lookups.length > 0 &&
          `reconciling failed ${times(lookups.length)} ${inWindow}${reason(lookups)}`,
      ].filter((part) => typeof part === "string");
      if (warnings.length > 0) {
        const [first = "", ...rest] = warnings;
        return verdict(
          "warn",
          [first.charAt(0).toUpperCase() + first.slice(1), ...rest].join("; "),
          observed,
        );
      }
      return verdict("pass", "Deposits match the ledger", observed);
    },
  );

  return checks;
};
