# Monthly cost reconciliation

Use the offline worker CLI to compare estimated usage cost with normalized invoice amounts for one UTC calendar month, one environment, and USD. [AT-EN-007](../acceptance-test-plan.md) requires variance within ±5%. [PRD §12](../../PRD.md#12-analytics-and-unit-economics) and AT-EN-006 define the chapter usage coverage expected upstream. The CLI checks supplied records. Coverage and source accuracy depend on the evidence assembled before the run.

## Assemble the input

- Set `month` to UTC `YYYY-MM`, `environment` to `development`, `test`, or `production`, and `currency` to `USD`. Supply exactly the fields shown below. Each usage `occurredAt` is an epoch timestamp in milliseconds in that UTC month. Each invoice line must declare the same month and environment as the input.
- In `expected`, list every active provider and category pair for the month, including active scopes with missing evidence. Use the billing and usage inventories to establish the list before comparing amounts. The list must be nonempty and unique. Categories are `stt`, `llm`, `moderation`, `image`, `participant`, `egress`, `rawStorage`, `replayStorage`, `cpu`, `gpu`, `bandwidth`, and `notification`.
- Supply normalized billable `usage`, approved versioned `rates`, and separately normalized `invoices`. Each usage row must have a rate matching its provider, category, rate version, and unit. Rate keys must be unique. Quantities and USD micros are nonnegative safe integers, and `perUnits` must be positive. One USD is 1,000,000 micros. Use opaque provider, unit, and rate codes of 1–64 ASCII letters, digits, dots, hyphens, or underscores, starting with a letter or digit.
- Use stable 64-character lowercase hexadecimal digests for events, chapters, and invoice lines. Identical rows with the same event or line digest count once. Distinct billable attempts or invoice lines need distinct digests. A digest reused with conflicting data makes the input invalid.
- Each active scope needs usage and invoice evidence. Use `units: null` for an unmeasured quantity. Use `units: 0` and a matching rate when zero usage is evidenced, and an explicit invoice line with `usdMicros: 0` when the invoice evidence supports zero. Leave missing rows absent until evidence is available.
- Keep normalized input in approved private handling. Use opaque codes and digests throughout. Exclude family content, names, transcripts, prompts, original invoice identifiers, object keys, URLs, tokens, and secrets. Retain only approved evidence under the applicable privacy and deletion rules.

## Run the synthetic example

Save the following UTF-8 JSON as `monthly-cost.json` outside the checkout in a private local directory. The provider, rate, usage, and invoice are synthetic.

```json
{
  "month": "2026-07",
  "environment": "test",
  "currency": "USD",
  "expected": [{ "provider": "synthetic-stt", "category": "stt" }],
  "usage": [
    {
      "provider": "synthetic-stt",
      "category": "stt",
      "eventDigest": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "chapterDigest": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      "occurredAt": 1782864000000,
      "units": 21,
      "rateVersion": "fixture-v1",
      "unit": "seconds"
    }
  ],
  "rates": [
    {
      "provider": "synthetic-stt",
      "category": "stt",
      "rateVersion": "fixture-v1",
      "unit": "seconds",
      "usdMicros": 500000,
      "perUnits": 10
    }
  ],
  "invoices": [
    {
      "provider": "synthetic-stt",
      "category": "stt",
      "lineDigest": "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
      "month": "2026-07",
      "environment": "test",
      "usdMicros": 1000000
    }
  ]
}
```

From the repository root with Node 22 and Corepack pnpm 9.15.9, supply the JSON on stdin. The CLI accepts up to 8 MiB of UTF-8 JSON and emits one sanitized JSON line on stdout. Keep input out of command arguments and logs. Use `--dir` for automation because a filtered pnpm invocation can collapse distinct CLI exit codes.

```sh
corepack pnpm --dir apps/worker exec tsx src/reconcileCosts.ts < /path/to/monthly-cost.json
status=$?
```

In PowerShell, read the file as a string and capture `$LASTEXITCODE` immediately.

```powershell
Get-Content -Raw -LiteralPath 'C:/private/monthly-cost.json' |
  corepack pnpm --dir apps/worker exec tsx src/reconcileCosts.ts
$status = $LASTEXITCODE
```

The estimate is 1,050,000 USD micros and the invoice is 1,000,000 USD micros. The difference is exactly 5%, so the CLI reports `within_tolerance` and exits 0. With `"invoices": []` the same input reports `incomplete`, increases `scopesMissingInvoice` to 1, displays the invoice amount as `null`, and exits 2.

## Run the synthetic storage lifetime example

Use the storage CLI when deriving monthly usage from provider object versions. A Vault balance measures saved storage at a point in time. Monthly storage usage also includes time billed for versions that were removed during the month or never published to the Vault. Include each billable raw, staging, orphaned, and published object version, including failed-attempt outputs. Classify raw captures as `rawStorage` and replay outputs, including their staging versions, as `replayStorage`.

Supply a `{ "cost": ..., "versions": [...] }` envelope. `cost.usage` holds only non-storage usage. Declare all active scopes in `cost.expected` and use approved `byte_ms` rates for storage. For each version, use provider evidence of its immutable size and creation time, plus verified removal time or evidence of presence through the end of the month. Use opaque version and chapter digests. An application retention deadline or deletion request alone cannot establish provider removal.

Save this synthetic envelope as UTF-8 `monthly-storage.json` in a private directory outside the checkout.

```json
{
  "cost": {
    "month": "2026-07",
    "environment": "test",
    "currency": "USD",
    "expected": [
      { "provider": "synthetic-storage", "category": "rawStorage" },
      { "provider": "synthetic-storage", "category": "replayStorage" }
    ],
    "usage": [],
    "rates": [
      {
        "provider": "synthetic-storage",
        "category": "rawStorage",
        "rateVersion": "fixture-v1",
        "unit": "byte_ms",
        "usdMicros": 1,
        "perUnits": 1000
      },
      {
        "provider": "synthetic-storage",
        "category": "replayStorage",
        "rateVersion": "fixture-v1",
        "unit": "byte_ms",
        "usdMicros": 1,
        "perUnits": 1000
      }
    ],
    "invoices": [
      {
        "provider": "synthetic-storage",
        "category": "rawStorage",
        "lineDigest": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "month": "2026-07",
        "environment": "test",
        "usdMicros": 100
      },
      {
        "provider": "synthetic-storage",
        "category": "replayStorage",
        "lineDigest": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        "month": "2026-07",
        "environment": "test",
        "usdMicros": 200
      }
    ]
  },
  "versions": [
    {
      "versionDigest": "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
      "chapterDigest": "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
      "environment": "test",
      "provider": "synthetic-storage",
      "category": "rawStorage",
      "rateVersion": "fixture-v1",
      "bytes": 100,
      "createdAt": 1782863999000,
      "removedAt": 1782864001000,
      "presentThrough": null
    },
    {
      "versionDigest": "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
      "chapterDigest": "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
      "environment": "test",
      "provider": "synthetic-storage",
      "category": "replayStorage",
      "rateVersion": "fixture-v1",
      "bytes": 200,
      "createdAt": 1785542399000,
      "removedAt": null,
      "presentThrough": 1785542400000
    }
  ]
}
```

```sh
corepack pnpm --dir apps/worker exec tsx src/reconcileStorageCosts.ts < /path/to/monthly-storage.json
status=$?
```

```powershell
Get-Content -Raw -LiteralPath 'C:/private/monthly-storage.json' |
  corepack pnpm --dir apps/worker exec tsx src/reconcileStorageCosts.ts
$status = $LASTEXITCODE
```

The CLI clips each lifetime to the half-open UTC month and multiplies bytes by milliseconds of overlap. July includes 1,000 ms of each version, yielding 100,000 raw and 200,000 replay `byte_ms`. The estimate and invoice both total 300 USD micros, so the CLI emits one sanitized `within_tolerance` JSON line and exits 0. Set the replay version’s `presentThrough` to `null` with `removedAt` still `null`. Its quantity is then unknown, `usageWithUnknownUnits` is 1, the total estimate is `null`, and the CLI exits 2 with one `incomplete` line.

The CLI accepts up to 8 MiB of UTF-8 JSON, up to 100,000 version records, and up to 100,000 combined usage rows after expansion. It splits large `byte_ms` quantities into exact safe-integer rows. Identical version records with the same digest count once. Conflicting versions, manually supplied storage usage, or exceeded limits return `invalid` and exit 3. A pass covers supplied records only. Check version inventory completeness and removal or presence evidence against the provider, and reconcile against separately normalized invoice evidence.

## Interpret and recover

The CLI sums `units × usdMicros / perUnits` using exact arithmetic. It compares the absolute estimate-to-invoice difference against 5% of the invoice, inclusively, at each scope and on the total. An explicit zero invoice requires an exact zero estimate. Amounts are displayed as decimal strings in USD micros, with estimates rounded half up for display only. A scope can be outside tolerance even when the total passes. Use the top-level status for the overall result and the scope statuses and discrepancy counts to diagnose it.

| Exit | Status              | Operator action                                                                                                                       |
| ---- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| 0    | `within_tolerance`  | Record the sanitized result with the approved evidence reference after checking upstream coverage.                                    |
| 1    | `outside_tolerance` | Trace the variance to the affected scope or total. Check units, rate versions, UTC cutoff, duplicates, and invoice allocations.       |
| 2    | `incomplete`        | Resolve missing usage, invoice lines, rates, or quantities and investigate unexpected scopes. Rerun after correcting the evidence.    |
| 3    | `invalid`           | Check UTF-8, size, JSON shape, period, environment, duplicate keys and digest conflicts locally. The result contains only the status. |

Scope rows show the declared provider/category codes and amounts. Reports include aggregate discrepancy counts and omit usage, chapter, and invoice digests. Review the completeness of independently normalized source records even when the CLI reports `within_tolerance` with `evidence: "supplied_records_only"`.

## Check upstream evidence

- Reconcile metering against provider usage and invoice evidence. Include billed failures and retries where applicable. A gateway enqueue is a lower-bound observation of replay delivery and can miss delivery when metering retries fail. Use verified billing evidence for bandwidth and reconcile notification delivery against provider evidence.
- For storage byte-days, one byte-day equals 86,400,000 `byte_ms`. Use the provider’s approved normalization for storage billable units and rates.
- Use verified billable compute quantities for the `cpu` and `gpu` scopes. The owner dashboard’s composition CPU subtotal covers observed FFmpeg user and system CPU across attempts, including reported observations from failed or unsealed attempts. Missing observations are unknown, and a sealed attempt can still contain unknown observations. A measured zero stays zero. Keep the partial subtotal out of normalized billable rows. Whole-job CPU, GPU, and billing each require their own evidence.
- Keep authorized deletion and quarantine in force while investigating. Use approved, content-free evidence that remains available after deletion. Record evidence gaps when removal prevents reconstruction and keep the result incomplete where required evidence is absent.
- The synthetic example verifies the local arithmetic and exit contract. Monthly billing acceptance requires a separately verified complete set of normalized billable usage, approved rates, and invoice evidence for the target month and environment.
