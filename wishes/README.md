# Wishes transaction reconciliation

Private, unpublished adapter based on the public https://wishes.inc/api-docs contract reviewed October 15, 2026. Uses the documented gateway endpoint, bearer authentication and transaction query operation. Tests use synthetic responses; no live gateway or credentials have been exercised.

`createWishesTransactionReader` retrieves a single transaction without returning customer/card details. `assertWishesSettledPurchase` verifies its transaction ID, local order, amount, currency, operation and settlement state. Neither operation credits a wallet or establishes eligibility to withdraw funds. Do not substitute transaction polling for a complete refund and dispute integration.

The public docs cover payment charges, refunds and business virtual cards, but the reviewed sections do not define seller onboarding, seller bank payouts, payout reversals, webhook signature verification, or provider idempotency semantics. These remain integration dependencies. A virtual card is not treated as bank cash-out. No invented payout API is exposed.

The reader fixes the endpoint to the documented HTTPS gateway, refuses redirects, uses a timeout, sanitizes errors and does not retry automatically. Real deployment must reconfirm the endpoint/environment, acquire a private key through the server secret store, and obtain the missing marketplace contracts. Never send keys in a browser or commit them.

Run `bun test`, `bun run typecheck` and `bun run build` in this directory.
