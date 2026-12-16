import { parseCostInput, type Rate, type Scope, type Usage } from "./costInput";

type Amount = { numerator: bigint; denominator: bigint };
type Status = "within_tolerance" | "outside_tolerance" | "incomplete";
type Discrepancies = {
  scopesMissingUsage: number;
  scopesMissingInvoice: number;
  usageMissingRate: number;
  usageWithUnknownUnits: number;
  unexpectedUsage: number;
  unexpectedRates: number;
  unexpectedInvoiceLines: number;
  scopesOutsideTolerance: number;
};
type ScopeAmounts = {
  scope: Scope;
  estimated: Amount;
  invoiced: bigint;
  usageCount: number;
  invoiceCount: number;
  missingRates: number;
  unknownUnits: number;
};

const zero = { numerator: 0n, denominator: 1n };

function gcd(left: bigint, right: bigint): bigint {
  while (right !== 0n) {
    [left, right] = [right, left % right];
  }
  return left;
}

function add(left: Amount, right: Amount): Amount {
  const common = gcd(left.denominator, right.denominator);
  const leftFactor = right.denominator / common;
  const rightFactor = left.denominator / common;
  const numerator = left.numerator * leftFactor + right.numerator * rightFactor;
  const denominator = left.denominator * leftFactor;
  const divisor = gcd(numerator, denominator);
  return { numerator: numerator / divisor, denominator: denominator / divisor };
}

function scopeKey({ provider, category }: Scope): string {
  return JSON.stringify([provider, category]);
}

function rateKey({ provider, category, rateVersion, unit }: Rate | Usage): string {
  return JSON.stringify([provider, category, rateVersion, unit]);
}

function uniqueRows<T extends object>(rows: T[], getDigest: (row: T) => string): T[] {
  const seen = new Map<string, T>();
  for (const row of rows) {
    const digest = getDigest(row);
    const prior = seen.get(digest);
    if (!prior) {
      seen.set(digest, row);
      continue;
    }
    const fields = Object.keys(row) as (keyof T)[];
    if (fields.some((field) => row[field] !== prior[field])) {
      throw new Error("Invalid cost input");
    }
  }
  return [...seen.values()];
}

function comparison(estimated: Amount | null, invoiced: bigint | null) {
  let status: Status = "incomplete";
  if (estimated !== null && invoiced !== null) {
    const scaledInvoice = invoiced * estimated.denominator;
    const difference = estimated.numerator - scaledInvoice;
    const absoluteDifference = difference < 0n ? -difference : difference;
    // Compare exactly against 1/20 of the invoice. An explicit zero invoice
    // permits only an exact zero estimate.
    status = absoluteDifference * 20n <= scaledInvoice ? "within_tolerance" : "outside_tolerance";
  }
  return {
    status,
    // Round half up to whole USD micros for display only. Decimal strings
    // preserve totals above Number.MAX_SAFE_INTEGER through JSON serialization.
    estimatedUsdMicros:
      estimated === null
        ? null
        : (
            (2n * estimated.numerator + estimated.denominator) /
            (2n * estimated.denominator)
          ).toString(),
    invoicedUsdMicros: invoiced === null ? null : invoiced.toString(),
  };
}

export function reconcileCosts(value: unknown) {
  const input = parseCostInput(value);
  const usage = uniqueRows(input.usage, (row) => row.eventDigest);
  const invoices = uniqueRows(input.invoices, (row) => row.lineDigest);
  const discrepancies: Discrepancies = {
    scopesMissingUsage: 0,
    scopesMissingInvoice: 0,
    usageMissingRate: 0,
    usageWithUnknownUnits: 0,
    unexpectedUsage: 0,
    unexpectedRates: 0,
    unexpectedInvoiceLines: 0,
    scopesOutsideTolerance: 0,
  };
  const scopes = new Map<string, ScopeAmounts>();
  for (const scope of input.expected) {
    scopes.set(scopeKey(scope), {
      scope,
      estimated: zero,
      invoiced: 0n,
      usageCount: 0,
      invoiceCount: 0,
      missingRates: 0,
      unknownUnits: 0,
    });
  }
  const rates = new Map<string, Rate>();
  for (const rate of input.rates) {
    if (!scopes.has(scopeKey(rate))) {
      discrepancies.unexpectedRates += 1;
      continue;
    }
    rates.set(rateKey(rate), rate);
  }

  const ratedUnits = new Map<string, bigint>();
  for (const event of usage) {
    const scope = scopes.get(scopeKey(event));
    if (!scope) {
      discrepancies.unexpectedUsage += 1;
      continue;
    }
    scope.usageCount += 1;
    const key = rateKey(event);
    const rate = rates.get(key);
    if (!rate) scope.missingRates += 1;
    if (event.units === null) scope.unknownUnits += 1;
    if (rate && event.units !== null) {
      ratedUnits.set(key, (ratedUnits.get(key) ?? 0n) + BigInt(event.units));
    }
  }
  for (const [key, rate] of rates) {
    const units = ratedUnits.get(key);
    const scope = scopes.get(scopeKey(rate));
    if (units === undefined || !scope) continue;
    scope.estimated = add(scope.estimated, {
      numerator: units * BigInt(rate.usdMicros),
      denominator: BigInt(rate.perUnits),
    });
  }
  for (const invoice of invoices) {
    const scope = scopes.get(scopeKey(invoice));
    if (!scope) {
      discrepancies.unexpectedInvoiceLines += 1;
      continue;
    }
    scope.invoiceCount += 1;
    scope.invoiced += BigInt(invoice.usdMicros);
  }

  let estimatedTotal: Amount | null = discrepancies.unexpectedUsage > 0 ? null : zero;
  let invoicedTotal: bigint | null = discrepancies.unexpectedInvoiceLines > 0 ? null : 0n;
  const orderedScopes = [...scopes].sort(([left], [right]) => (left < right ? -1 : 1));
  const results = orderedScopes.map(([, amounts]) => {
    if (amounts.usageCount === 0) discrepancies.scopesMissingUsage += 1;
    if (amounts.invoiceCount === 0) discrepancies.scopesMissingInvoice += 1;
    discrepancies.usageMissingRate += amounts.missingRates;
    discrepancies.usageWithUnknownUnits += amounts.unknownUnits;
    const estimated =
      amounts.usageCount === 0 || amounts.missingRates > 0 || amounts.unknownUnits > 0
        ? null
        : amounts.estimated;
    const invoiced = amounts.invoiceCount === 0 ? null : amounts.invoiced;
    estimatedTotal =
      estimatedTotal === null || estimated === null ? null : add(estimatedTotal, estimated);
    invoicedTotal = invoicedTotal === null || invoiced === null ? null : invoicedTotal + invoiced;
    const result = comparison(estimated, invoiced);
    if (result.status === "outside_tolerance") discrepancies.scopesOutsideTolerance += 1;
    return { ...amounts.scope, ...result };
  });
  const total = comparison(estimatedTotal, invoicedTotal);
  let status = total.status;
  if (status === "within_tolerance" && discrepancies.scopesOutsideTolerance > 0) {
    status = "outside_tolerance";
  }
  if (discrepancies.unexpectedRates > 0) status = "incomplete";
  return {
    status,
    evidence: "supplied_records_only",
    month: input.month,
    environment: input.environment,
    currency: input.currency,
    scopes: results,
    total,
    discrepancies,
  };
}
