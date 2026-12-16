const categories = [
  "stt",
  "llm",
  "moderation",
  "image",
  "participant",
  "egress",
  "rawStorage",
  "replayStorage",
  "cpu",
  "gpu",
  "bandwidth",
  "notification",
] as const;
const environments = ["development", "test", "production"] as const;
const scopeFields = ["provider", "category"] as const;

export type Category = (typeof categories)[number];
export type Scope = { provider: string; category: Category };
export type Usage = Scope & {
  eventDigest: string;
  chapterDigest: string;
  occurredAt: number;
  units: number | null;
  rateVersion: string;
  unit: string;
};
export type Rate = Scope & {
  rateVersion: string;
  unit: string;
  usdMicros: number;
  perUnits: number;
};
export type Invoice = Scope & {
  lineDigest: string;
  month: string;
  environment: CostInput["environment"];
  usdMicros: number;
};
export type CostInput = {
  month: string;
  environment: (typeof environments)[number];
  currency: "USD";
  expected: Scope[];
  usage: Usage[];
  rates: Rate[];
  invoices: Invoice[];
};

function record(value: unknown, fields: readonly string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error();
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw new Error();
  if (
    Reflect.ownKeys(value).length !== fields.length ||
    fields.some((field) => {
      const descriptor = Object.getOwnPropertyDescriptor(value, field);
      return !descriptor?.enumerable || !Object.hasOwn(descriptor, "value");
    })
  ) {
    throw new Error();
  }
  return value as Record<string, unknown>;
}

function list<T>(value: unknown, parse: (entry: unknown) => T): T[] {
  if (!Array.isArray(value)) throw new Error();
  const entries: T[] = [];
  for (let index = 0; index < value.length; index++) {
    if (!Object.hasOwn(value, index)) throw new Error();
    entries.push(parse(value[index]));
  }
  return entries;
}

function member<T extends string>(value: unknown, allowed: readonly T[]): T {
  const match = allowed.find((entry) => entry === value);
  if (match === undefined) throw new Error();
  return match;
}

function matchingString(value: unknown, pattern: RegExp): string {
  if (typeof value !== "string" || !pattern.test(value)) throw new Error();
  return value;
}

function opaqueCode(value: unknown): string {
  return matchingString(value, /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u);
}

function digest(value: unknown): string {
  return matchingString(value, /^[a-f0-9]{64}$/u);
}

function integer(value: unknown, min = 0): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) throw new Error();
  return value;
}

function scope(entry: Record<string, unknown>): Scope {
  return { provider: opaqueCode(entry.provider), category: member(entry.category, categories) };
}

function unique<T>(entries: T[], key: (entry: T) => string): T[] {
  if (new Set(entries.map(key)).size !== entries.length) throw new Error();
  return entries;
}

export function parseCostInput(value: unknown): CostInput {
  try {
    const input = record(value, [
      "month",
      "environment",
      "currency",
      "expected",
      "usage",
      "rates",
      "invoices",
    ]);
    const month = matchingString(input.month, /^\d{4}-(?:0[1-9]|1[0-2])$/u);
    const environment = member(input.environment, environments);
    const currency = member(input.currency, ["USD"] as const);
    const start = Date.parse(`${month}-01T00:00:00.000Z`);
    const end = new Date(start);
    end.setUTCMonth(end.getUTCMonth() + 1);

    const expected = unique(
      list(input.expected, (entry) => scope(record(entry, scopeFields))),
      ({ provider, category }) => JSON.stringify([provider, category]),
    );
    if (expected.length === 0) throw new Error();

    const usage = list(input.usage, (value): Usage => {
      const entry = record(value, [
        ...scopeFields,
        "eventDigest",
        "chapterDigest",
        "occurredAt",
        "units",
        "rateVersion",
        "unit",
      ]);
      const occurredAt = integer(entry.occurredAt);
      if (occurredAt < start || occurredAt >= end.getTime()) throw new Error();
      return {
        ...scope(entry),
        eventDigest: digest(entry.eventDigest),
        chapterDigest: digest(entry.chapterDigest),
        occurredAt,
        units: entry.units === null ? null : integer(entry.units),
        rateVersion: opaqueCode(entry.rateVersion),
        unit: opaqueCode(entry.unit),
      };
    });
    const rates = unique(
      list(input.rates, (value): Rate => {
        const entry = record(value, [
          ...scopeFields,
          "rateVersion",
          "unit",
          "usdMicros",
          "perUnits",
        ]);
        return {
          ...scope(entry),
          rateVersion: opaqueCode(entry.rateVersion),
          unit: opaqueCode(entry.unit),
          usdMicros: integer(entry.usdMicros),
          perUnits: integer(entry.perUnits, 1),
        };
      }),
      ({ provider, category, rateVersion, unit }) =>
        JSON.stringify([provider, category, rateVersion, unit]),
    );
    const invoices = list(input.invoices, (value): Invoice => {
      const entry = record(value, [
        ...scopeFields,
        "lineDigest",
        "month",
        "environment",
        "usdMicros",
      ]);
      if (entry.month !== month || entry.environment !== environment) throw new Error();
      return {
        ...scope(entry),
        lineDigest: digest(entry.lineDigest),
        month,
        environment,
        usdMicros: integer(entry.usdMicros),
      };
    });

    return { month, environment, currency, expected, usage, rates, invoices };
  } catch {
    throw new Error("Invalid cost input");
  }
}
