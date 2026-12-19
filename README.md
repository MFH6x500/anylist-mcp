# AnyList MCP Server

A [Model Context Protocol](https://modelcontextprotocol.io/) (MCP) server that connects AI assistants to [AnyList](https://www.anylist.com/) — giving them access to your shopping lists, recipes, and meal plans.

## Features

- **Shopping Lists** — View lists and item categories, assign categories, add freeform items or recipe ingredients
- **Recipes** — Search and retrieve full recipe details including ingredients and steps
- **Meal Planning** — View and schedule meals on your AnyList calendar
- **Grocery Helpers** — Add ingredients from one or multiple recipes to a list with duplicate handling

## Prerequisites

- Node.js >= 22.13 (built-in `node:sqlite`, no separate database service)
- An AnyList account (email/password)

## Setup

1. Clone this repository:

   ```
   git clone <this-repo> anylist-mcp
   cd anylist-mcp
   ```

2. Install dependencies:

   ```
   npm install
   ```

3. Build:

   ```
   npm run build
   ```

## Configuration

The server requires your AnyList credentials as environment variables:

| Variable | Description |
|---|---|
| `ANYLIST_EMAIL` | Your AnyList account email |
| `ANYLIST_PASSWORD` | Your AnyList account password |
| `ANYLIST_STATE_DIR` | Optional machine-local shared-state directory; all connector processes for an account must use the same directory. Default: `~/.cache/anylist-mcp`. Never place it in Dropbox or another shared mount. |

### Claude Desktop

Add to your Claude Desktop config (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "anylist": {
      "command": "node",
      "args": ["/path/to/anylist-mcp/dist/index.js"],
      "env": {
        "ANYLIST_EMAIL": "your-email@example.com",
        "ANYLIST_PASSWORD": "your-password"
      }
    }
  }
}
```

### Other MCP Clients

Run the server via stdio transport:

```
ANYLIST_EMAIL=you@example.com ANYLIST_PASSWORD=secret node dist/index.js
```

Or for development:

```
ANYLIST_EMAIL=you@example.com ANYLIST_PASSWORD=secret npm run dev
```

## Tools

### Lists

| Tool | Description |
|---|---|
| `get_lists` | List all shopping lists with item counts |
| `get_list_items` | Get list items with quantities, categoryMatchId and categoryName |
| `get_categories` | Get account category names and match IDs, including custom categories |
| `set_item_category` | Assign an existing item to a category with fresh-read verification, or return it to Other |
| `add_items_to_list` | Add or restore up to 100 distinct groceries in one verified update |
| `add_item_to_list` | Add or restore an item; an explicit quantity also updates an existing item, verified by a fresh read |
| `set_item_quantity` | Set or clear an existing item’s absolute quantity by ID, preserving its checked state |
| `add_ingredient_to_list` | Add a recipe ingredient to a list with proper categorization |

### Recipes

| Tool | Description |
|---|---|
| `get_recipes` | List all recipes, optionally filtered by name |
| `get_recipe_details` | Get full recipe details including ingredients and steps |

### Groceries

| Tool | Description |
|---|---|
| `add_recipe_ingredients_to_list` | Add all ingredients from a recipe to a list |
| `add_ingredients_to_list` | Batch add ingredients from multiple recipes to a list |

### Meal Planning

| Tool | Description |
|---|---|
| `get_meal_plan` | Get meal plan events for a date range (defaults to current week) |
| `add_meal_plan_event` | Schedule a recipe or event on a specific day |

## Tool Details

### `get_categories` and `set_item_category`

Call `get_categories` to discover category names and `categoryMatchId` values.
The category record's `id` is different from the match ID used to assign items.
Names and match IDs come from the account, including its custom categories;
the server does not guess aisle IDs from names.

To categorise an item, call `set_item_category` with:

- `list_name` (required): exact shopping list name.
- `item_id` (required): the item's `id` returned by `get_list_items`.
- Exactly one of `category_name` (exact name, ignoring case and surrounding
  whitespace) or `category_match_id` (a `categoryMatchId` from `get_categories`).

Example: `{"list_name":"Groceries","item_id":"<item-id>","category_name":"Dairy"}`.
Use the same tool with `category_name: "Other"` to undo an assignment, or choose
another category. Repeating the current assignment does not send another write.
Unknown categories, ambiguous category names and duplicate list names are refused.
The tool changes only the selected item's category; it does not create categories
or categorise other items automatically. Account categories can be hidden or
ordered differently by a list's display settings, which this tool does not change.

`get_list_items` now includes `categoryMatchId` and `categoryName`; an unmapped
match ID remains visible with a null name. Saving errors, ignored writes and failed verification reads are reported as tool
errors. Success after a write requires a fresh server read to return the requested
category. An error after sending a write does not imply that it was rolled back;
a later call refreshes the item before retrying.

Category discovery uses `_getUserData` from the lockfile-pinned `anylist` library,
because that library has no public category reader. Its retired protobuf API is supplied by the compatibility adapter described below.
Keep the category tests when upgrading it. `npm test` builds TypeScript and runs the MCP protocol tests with
synthetic protobuf responses and captured HTTP writes. These cover the actual
library's protobuf encoding and multipart request, custom categories, ambiguity,
ignored writes, read-back failures, retries and returning to Other; they never
connect to a real account. The category writer sends the full decoded item in
`listItem` and the match ID in `originalValue`. The pinned library's generic
`Item.save()` puts it in `updatedValue`, which the service ignores. Other item
fields, including per-list category assignments, are preserved; this tool still
changes the account category match ID, not per-list category-group settings.

After landing this branch, build the deployed connector with `npm ci` and
`npm run build`, then restart or reconnect its MCP client to discover the new
tools. Repeat on every machine using a separate connector checkout. Building a
private worktree does not update an already-running server.

### Request pacing and rate limits (b5299)

All MCP tool operations share a bounded serial queue (128 pending operations).
Duplicate lookup, mutation and verification run together, so parallel calls do
not race the duplicate check. A queued cancelled request is not executed.
Authentication and data requests share a second bounded queue and start at
least one second apart. Concurrent connection attempts share one login.
Authentication refreshes initiated by the HTTP library remain supported.

HTTP 429 starts a process-wide cooldown: respect `Retry-After` seconds or an
HTTP date, with a minimum of 60 seconds; missing/invalid headers use five
minutes. Queued and newly submitted requests fail with the retry time without
contacting the service during that cooldown. Retry explicitly after it expires;
there is no automatic replay of uncertain writes or generic reconnect/retry.

### Shared sessions across Claude processes (b5300)

Servers for the same account on one Mac share a SQLite transaction around login,
HTTP requests and token refresh. They reuse the saved client ID and tokens instead
of starting another password login for each Claude session. Access and refresh
tokens are encrypted with AES-256-GCM using a key derived from the configured
password; the password is never saved. The state directory is mode 0700 and each
account database is mode 0600, named by a SHA-256 hash of the normalised email.
It holds one replaceable row: encrypted tokens, next request start and cooldown.
It stores no shopping data or append-only history and needs no retention job.

Processes reload tokens before requests, so refreshes made by another server are
reused. Requests start at least one second apart across these processes; a 429
persists its cooldown for other processes and future sessions. Nested auth refresh
uses the same transaction without waiting for itself. A crashed process releases
its SQLite lock automatically. Waiting for another process is bounded at 30
seconds; a busy error does not send a request or replay a write. Existing per-process
queues remain bounded at 128. Whole MCP operations are serial only within each
server; this does not make multi-request shopping mutations atomic across servers.

For password changes or an unusable saved session, stop all connector clients and
run `node dist/index.js --reset-session` with the normal credential environment.
Then restart the clients. This clears saved tokens under the same transaction,
allowing the next login to replace them. It deliberately retains service cooldown
and pacing; deleting state to retry a rate-limited account is not recovery.
A changed password cannot decrypt old tokens until this reset is run.

Update and build every deployed connector on both Macs, check `node --version`
against the new minimum, and reconnect **all** old MCP sessions: old binaries
continue their independent logins until stopped. Both Macs keep separate local
state. Other clients and the other Mac can still consume the service's account
limit; this change cannot guarantee that AnyList will never return 429. No live
account requests are needed to validate the coordination mechanism.

Bulk recipe failures report confirmed additions/restores, already-present items,
the unconfirmed ingredient remainder and recipes not attempted. A failed write
may have persisted: refresh before resubmitting. `add_ingredients_to_list` accepts
saved recipe selectors, not an arbitrary freeform shopping list. For freeform
items use `add_items_to_list` and retain any unconfirmed names and quantities. Success is server readback, not proof
that a particular phone has synced. Blank phone lists alongside items visible
to another household member do not prove lost writes or a general outage.

### `add_items_to_list`

Send one batch at a time, with 1–100 distinct names. For example

```json
{"list_name":"Groceries","items":[{"item_name":"Limes","quantity":"4"},{"item_name":"Basil"}]}
```

Combine repeated names first. The tool checks the entire batch before writing,
sends at most one update and verifies changed batches in one fresh read.
Both freeform tools prefer the sole active match. With only checked matches
they restore one by ascending ID and leave the other copies alone. Quantity
rules below apply to both. The result separates `confirmed` and `unconfirmed`
inputs. On failure without readback, treat the entire batch as uncertain.
Wait out any cooldown, refresh with `get_list_items` and retry only outstanding
changes.

### `add_item_to_list`

Add a freeform item to a shopping list. If the item already exists and is checked off, it will be unchecked instead of duplicated.

- `item_name` (required) — Name of the item
- `list_name` (required) — Target list name
- `quantity` (optional) — e.g. "2 lbs", "3", "1 1/2 cups" or "to taste".

Quantities are preserved as freeform text in `quantityPb.rawQuantity`, with
`deprecatedQuantity` retained for older readers. For a new item, empty or omitted quantities
mean no quantity. For an existing item, an omitted quantity preserves its value;
an explicit empty string clears it. `get_list_items` reads raw quantity text, structured amount
and unit fields, or the older quantity field as available. The connector does
not infer units or convert amounts.

A new item is reported as added only after a fresh read confirms its name and
quantity. An error after sending a write does not imply rollback; retrying first
refreshes the list and uses the existing duplicate checks. An explicitly supplied quantity replaces the quantity of an unchecked existing
item as an absolute value; it does not add or multiply amounts. Omitting it preserves
the value. Ambiguous lists or multiple active matches refuse without a write; use an item ID
with `set_item_quantity` to distinguish duplicate item names. Restoring a checked item uses the supplied quantity,
including clearing it with an empty string; omitting quantity preserves the old
value. Both the unchecked state and quantity are verified by a fresh read. The two bulk
recipe tools use the same writer, preserving ingredient quantities and keeping
duplicate handling current across a batch.

The pinned library's `Item._encode()` uses a removed `quantity` field. The
connector encodes the current protobuf shape directly instead. `npm test`
includes MCP-to-protobuf quantity round trips, structured and older quantity
reads, duplicate/unchecked items, both bulk recipe tools and failed writes.
It uses synthetic data and never connects to an account.

### `set_item_quantity`

- `list_name` (required): exact list name, which must be unique.
- `item_id` (required): ID from `get_list_items` on that list.
- `quantity` (required): absolute freeform value, or `""` to clear it.

Returns `itemId`, `listName`, `quantity` (null when cleared), and `changed`.
Preserves checked state and other item fields. An unchanged quantity sends no
write. A failed or ignored save reports an error; a retry refreshes first and
reconciles an already-applied write instead of creating another item.

The quantity writer uses `set-list-item-quantity-v2` with `listItem.quantityPb`
and `deprecatedQuantity`, as in the [public AnyList web client](https://www.anylist.com/static/webapp/js/app.min.js)
inspected on 12 December 2026. The legacy `set-list-item-quantity` handler does
not update the current quantity field. Regression fixtures reject that legacy
path and exercise set, clear, omitted values, restore and retry through MCP.
The connector verifies the requested value on a fresh read; synthetic tests
do not establish live account acceptance.

### `add_ingredient_to_list`

Add a specific ingredient from a recipe to a shopping list. Uses AnyList's ingredient handler for proper categorization, and matches against existing or recently used items.

- `recipe_name` or `recipe_id` (one required) — The recipe to pull from
- `ingredient_name` (required) — Ingredient name (case-insensitive, partial match)
- `list_name` (optional, default: "Groceries") — Target list

### `add_recipe_ingredients_to_list`

Add all ingredients from a single recipe to a list. Handles duplicates: skips items already present, unchecks previously checked-off items.

- `recipe_name` or `recipe_id` (one required)
- `list_name` (optional, default: "Groceries")

### `add_ingredients_to_list`

Batch version — add ingredients from multiple recipes at once. Deduplicates across recipes.

- `recipe_names` or `recipe_ids` (one required, array; at most 100 entries in each array, at most 4096 characters per entry)
- `list_name` (optional, default: "Groceries")

### `get_recipe_details`

Get full recipe details including ingredients (with name, quantity, and notes) and preparation steps.

- `recipe_name` or `recipe_id` (one required)

### `add_meal_plan_event`

Schedule a recipe or titled event on the meal plan calendar.

- `date` (required) — YYYY-MM-DD format
- `recipe_name` or `recipe_id` (optional) — Recipe to schedule
- `title` (optional) — Event title (used if no recipe, or as override)
- `label` (optional) — e.g. "Breakfast", "Lunch", "Dinner"

## License

ISC

## Dependency maintenance and input limits

Install the full checkout with `npm ci`, then `npm run build`. Include `vendor/`
when packaging or copying the checkout; copying only `dist/` is insufficient.
Reconnect the MCP client after deployment. Each machine's connector installation
must be updated separately.

| Component | Purpose and maintenance contract |
|---|---|
| `src/input-limits.ts` | Reject recipe arrays above 100 entries before validating their elements; limit each selector to 4096 characters. Split larger batches into separate calls. |
| `src/index.ts` | Uses the SDK's 1 MiB **buffered incoming stdio** limit. Oversized input closes that connection; reconnect and send a smaller request. A smaller valid call remains possible after an ordinary tool-validation error. Outgoing list results are not truncated. |
| `vendor/anylist-protobuf` | Adapts only the pinned AnyList library's `newBuilder/import/build`, message constructors, getters/setters, `toBuffer` and `decode` API. Uses patched protobufjs 8.8.1 for wire processing, with its recursion limit and a 16 MiB limit at the decoder/encoder boundary. This byte check is after HTTP buffering, not a download-size guarantee. |
| `vendor/anylist-uuid` | Implements AnyList's sole `require('uuid/v4')()` call with Node's `crypto.randomUUID()`. Argument-taking UUID forms are deliberately unsupported. |
| `test/dependencies.test.cjs` and `test/fixtures/protobuf-v5.json` | Compare synthetic legacy wire fixtures, optional field presence, 64-bit values, recipe/calendar/ingredient operations, malformed nesting and decoder recovery. Fixtures were generated with the prior lockfile's protobufjs 5.0.3. Wire field ordering may differ without changing values. |
| `test/input-limits.test.cjs` | Drives the MCP tools and shipped stdio entry point through acceptance, refusal and reconnect/retry. Confirms oversized arrays do not produce one error per element. |
| `src/shared-session.ts` | Machine-local SQLite coordination, encrypted reusable tokens, persistent pacing/cooldown and token reset. One row per configured account; no append-only data. |
| `test/shared-session.test.cjs` | Real subprocesses share one pinned-library login, pacing, restart cooldown, reset/relogin and crash recovery; no account access. |
| `src/request-gate.ts` | Process-local request pacing, cooldown, bounded tool/request queues, cancellation and nested authentication refresh. |
| `test/rate-limits.test.cjs` | Virtual-clock pacing, cooldown, bounded queues, recovery, ordered tools and nested authentication refresh. MCP batch and partial-failure regressions are in `test/quantities.test.cjs`. |

The root `protobufjs` and `uuid` dependencies are local, narrowly scoped adapters,
not the original packages. The AnyList overrides refer to those root dependencies
so a clean installation resolves the same implementation. The protobuf adapter's
`protobufjs-modern` dependency is an npm alias of the maintained runtime, whose
own dependencies remain in the lockfile and the audit. No advisory is suppressed.
The schema is AnyList's bundled `definitions.json`, never a caller-supplied schema.
Do not replace these overrides with a blind major-version override: AnyList still
calls retired APIs. A future upstream migration can remove the adapters after the
wire and MCP regression suites pass.

The MCP SDK 1.32.2 brings in `cross-spawn` through its `^7.0.5` dependency.
The lockfile resolves 7.1.2, which clears the Windows process-spawning advisories
[GHSA-ghv9-86vm-4v8m](https://github.com/advisories/GHSA-ghv9-86vm-4v8m),
[GHSA-m6qr-m48x-3xhh](https://github.com/advisories/GHSA-m6qr-m48x-3xhh) and
[GHSA-w3gc-668g-rf8f](https://github.com/advisories/GHSA-w3gc-668g-rf8f)
checked on 12 December 2026. The last requires at least 7.1.1. The SDK uses it
in its stdio **client** transport; this connector runs the stdio server transport.
These advisories concern Windows command handling, so they do not establish a
failure on the deployed Macs. The compatible lockfile update removes the affected
version without a major upgrade, override or audit suppression. Use `npm ci` to
reproduce it; `npm explain cross-spawn` shows the resolved dependency route.

`npm test` runs the complete connector suite without account access. `npm audit`
checks both runtime and development dependencies; its result is time-dependent
and should be checked again when preparing a dependency update. A clean audit
is not a substitute for the input bounds or protocol tests.
