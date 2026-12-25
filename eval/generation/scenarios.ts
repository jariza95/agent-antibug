/**
 * Catalog of demo-shop scenarios from which the synthetic dataset is generated.
 * The labels come from here: the LLM only writes the text of each report.
 */

export type Layer =
  | "frontend"
  | "backend"
  | "database"
  | "architecture"
  | "infrastructure"
  | "server_outage"
  | "unknown";

export type Severity = "cosmetic" | "minor" | "major" | "critical";

export interface Scenario {
  /** Also the `dup_group` of its reports. */
  key: string;
  layer: Layer;
  service: string;
  severity: Severity;
  /** Probability that a report of this scenario describes someone who is blocked. */
  blockedRate: number;
  /** Relative number of reports. */
  weight: number;
  /** Symptom description, in English, given to the writer. */
  brief: string;
}

function s(
  key: string,
  layer: Layer,
  service: string,
  severity: Severity,
  blockedRate: number,
  weight: number,
  brief: string,
): Scenario {
  return { key, layer, service, severity, blockedRate, weight, brief };
}

export const SCENARIOS: readonly Scenario[] = [
  // Frontend (storefront-web)
  s("cart-total-rounding", "frontend", "storefront-web", "minor", 0.1, 3, "The cart total shown in the browser is one cent lower than the sum of the items (e.g. Sticker Pack $4.35 shows total $4.34). The charged amount differs from what the cart shows."),
  s("pay-button-dead", "frontend", "storefront-web", "critical", 0.95, 2, "Clicking the Pay button on the checkout page does nothing at all: no spinner, no error, no order."),
  s("cart-lost-on-reload", "frontend", "storefront-web", "major", 0.3, 2, "Reloading the page or closing the tab empties the shopping cart."),
  s("mobile-layout-overlap", "frontend", "storefront-web", "minor", 0.15, 2, "On a phone screen the product cards overlap and the 'Add to cart' buttons are half hidden."),
  s("dark-mode-contrast", "frontend", "storefront-web", "cosmetic", 0, 1, "With the system in dark mode some text is light grey on white and hard to read."),
  s("image-placeholder-broken", "frontend", "storefront-web", "cosmetic", 0, 1, "Product pictures show as broken image icons in the product list."),
  s("qty-negative-accepted", "frontend", "storefront-web", "minor", 0.05, 1, "The cart lets you type a negative or decimal quantity and shows a negative total."),
  s("safari-blank-page", "frontend", "storefront-web", "critical", 0.95, 1, "The shop shows a completely white page in Safari on iPhone, while it works on other browsers."),
  s("back-button-wrong-page", "frontend", "storefront-web", "minor", 0.05, 1, "Pressing the browser back button from checkout jumps to the home page and not to the cart."),
  s("double-click-add", "frontend", "storefront-web", "minor", 0.05, 1, "One click on 'Add to cart' adds two units."),
  s("search-box-not-clearing", "frontend", "storefront-web", "minor", 0, 1, "After clearing the search box the old results stay on screen until the page is reloaded."),

  // Catalog API
  s("search-slow", "database", "orders-db", "major", 0.35, 3, "Searching for products takes many seconds (spinner 'Searching…' stays for a long time), then results appear. It got worse as the shop accumulated orders."),
  s("search-500", "backend", "catalog-api", "major", 0.4, 2, "Searching with characters such as % or a very long query returns an internal server error."),
  s("search-accents", "backend", "catalog-api", "minor", 0.1, 1, "Search finds nothing when the query has accents or different casing than the product name."),
  s("product-404", "backend", "catalog-api", "major", 0.3, 2, "Opening a product that appears in the list says 'Product not found' (404)."),
  s("catalog-wrong-price", "database", "orders-db", "major", 0.2, 1, "Product prices in the list are wrong or old, different from the price announced."),
  s("catalog-empty", "backend", "catalog-api", "critical", 0.9, 1, "The product page loads but the list is empty and shows 'Could not load products (500)'."),
  s("catalog-pagination", "backend", "catalog-api", "major", 0.1, 1, "The product list repeats the same items and some products never show up."),

  // Checkout API
  s("pay-500-empty-coupon", "backend", "checkout-api", "critical", 0.9, 5, "Payment fails with 'Error 500: Internal server error' after the user typed a coupon code and then erased it, leaving the coupon field empty."),
  s("coupon-not-applied", "backend", "checkout-api", "major", 0.2, 2, "A valid coupon (WELCOME10) is accepted but the discount is not applied to the amount charged."),
  s("coupon-invalid", "backend", "checkout-api", "minor", 0.2, 1, "A coupon from a promotion email is rejected with 'Invalid coupon'."),
  s("double-charge", "architecture", "checkout-api", "critical", 0.4, 3, "The user was charged twice for one order after pressing Pay again because the first attempt seemed stuck."),
  s("oversell-race", "architecture", "checkout-api", "major", 0.3, 2, "Two customers bought the last unit at the same time; one order was later cancelled for lack of stock."),
  s("paid-order-pending-forever", "architecture", "checkout-api", "critical", 0.3, 2, "Money was taken but the order still appears as unpaid / 'awaiting payment', as if the payment step and the order record disagree."),
  s("stock-error-wrong", "backend", "checkout-api", "major", 0.7, 1, "Checkout says 'Not enough stock' (409) for a product that shows units available."),
  s("order-total-mismatch-server", "backend", "checkout-api", "major", 0.4, 1, "The confirmation shows an amount far higher than the cart, as if quantities were counted twice on the server."),

  // Payment provider
  s("provider-timeout", "infrastructure", "payment-provider", "critical", 0.95, 3, "Payment ends with 'Payment provider did not respond (504)' after a long wait."),
  s("provider-declines-valid", "infrastructure", "payment-provider", "critical", 0.85, 2, "Valid cards that work elsewhere are declined ('Card declined') for many customers since today."),
  s("provider-3ds-loop", "infrastructure", "payment-provider", "major", 0.8, 1, "The bank verification step of the card processor loops and never comes back to the shop."),

  // Auth API
  s("login-rejects-correct", "backend", "auth-api", "critical", 0.95, 3, "Login says 'Wrong email or password' although the password is correct, even after checking it."),
  s("signup-duplicate-error", "backend", "auth-api", "minor", 0.4, 1, "Signing up says the email is already registered, although the person never created an account."),
  s("session-expires-fast", "backend", "auth-api", "major", 0.5, 2, "The session expires after a few minutes and checkout answers 'Please log in again' (401)."),
  s("login-500", "backend", "auth-api", "critical", 0.95, 2, "Login returns an internal server error for every user."),
  s("password-reset-missing", "backend", "auth-api", "major", 0.8, 1, "The password reset email never arrives."),
  s("email-case-sensitive", "backend", "auth-api", "minor", 0.3, 1, "Login fails if the email is typed with a capital letter."),

  // Order worker and queue
  s("worker-down-pending", "infrastructure", "order-worker", "major", 0.4, 4, "Paid orders stay in 'pending' status for hours and are never confirmed; it started after maintenance that restarted the queue server."),
  s("confirmation-email-missing", "backend", "order-worker", "major", 0.3, 3, "The order is confirmed on screen but the confirmation email never arrives."),
  s("duplicate-emails", "backend", "order-worker", "minor", 0.05, 1, "The customer receives the same confirmation email several times."),
  s("stock-not-reserved", "backend", "order-worker", "major", 0.1, 1, "After confirmed orders the stock shown in the shop never goes down."),
  s("queue-backlog", "infrastructure", "queue", "major", 0.4, 2, "Order confirmations arrive hours late during peak time because the job queue keeps growing."),
  s("queue-memory", "infrastructure", "queue", "critical", 0.7, 1, "New orders fail with an error mentioning Redis 'OOM command not allowed'."),

  // Database
  s("db-connections-exhausted", "database", "orders-db", "critical", 0.9, 2, "Random pages fail with errors like 'too many clients already' or timeouts when reading data."),
  s("db-migration-missing-column", "database", "orders-db", "critical", 0.9, 1, "After an update, orders fail with a database error about a column that does not exist."),
  s("orders-history-missing", "database", "orders-db", "major", 0.2, 2, "Old orders disappeared from the 'My orders' page after a data update."),
  s("data-corrupted-names", "database", "orders-db", "minor", 0.05, 1, "Product names and addresses show garbled characters (e.g. 'CamisÃ©ta') after an import."),
  s("disk-full", "database", "orders-db", "critical", 0.95, 1, "Nothing can be saved: errors mention 'could not extend file: No space left on device'."),

  // Infrastructure and outage
  s("certificate-expired", "infrastructure", "storefront-web", "critical", 0.95, 2, "The browser warns that the shop's certificate expired and refuses the connection."),
  s("dns-wrong", "infrastructure", "unknown", "critical", 0.9, 1, "The shop domain does not resolve ('server IP address could not be found') from some networks."),
  s("cdn-old-assets", "infrastructure", "storefront-web", "major", 0.5, 1, "After a deployment the page loads old broken files until the cache is cleared."),
  s("site-down", "server_outage", "unknown", "critical", 1, 5, "The whole shop is unreachable: every page shows 'Cannot reach the server', 502 or 503."),
  s("api-down", "server_outage", "unknown", "critical", 0.95, 3, "The page shell loads but every action says 'Cannot reach the server'."),
  s("slow-everything", "architecture", "unknown", "major", 0.4, 2, "Every page of the shop is slow when many people use it at once, because services call each other one by one."),
  s("inconsistent-status", "architecture", "order-worker", "major", 0.2, 2, "The email says the order was confirmed but the website says cancelled; two parts of the system disagree."),
  s("catalog-cart-contract", "architecture", "storefront-web", "major", 0.6, 1, "After an update the web page and the API disagree on field names, so prices show as NaN."),
];

/** Reports too vague to classify. Each one is its own `dup_group`. */
export const UNKNOWN_BRIEFS: readonly string[] = [
  "Says something does not work, with no hint of what or where.",
  "Asks for help urgently without describing any problem.",
  "Says the app is weird lately, nothing concrete.",
  "Complains angrily about the shop in general, no specific failure.",
  "Says 'it happened again' referring to an unexplained earlier conversation.",
  "Says an error appeared but they closed it and do not remember it.",
  "Very short message such as a greeting plus 'it fails'.",
  "Mentions a friend had trouble, with no details.",
];
