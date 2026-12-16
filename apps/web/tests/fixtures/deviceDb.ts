type Table = "users" | "trustedDevices" | "auditLogs";
type Row = Record<string, unknown> & { _id: string };
type IndexRange = { eq: (field: string, value: unknown) => IndexRange };

const indexes = {
  users: { by_auth_subject: ["authSubject"] },
  trustedDevices: {
    by_environment_binding: ["environment", "sessionBindingHash"],
    by_adult_environment: ["adultUserId", "environment"],
    by_environment_push_ref: ["environment", "pushTokenRef"],
  },
  auditLogs: {},
} as const;

function adult(subject: string, attributes: Record<string, unknown> = {}): Row {
  return {
    _id: `users:${subject}`,
    authSubject: subject,
    authProvider: "clerk",
    status: "active",
    ...attributes,
  };
}

export function createDeviceDb() {
  const tables: Record<Table, Row[]> = {
    users: [
      adult("anna"),
      adult("ben"),
      adult("disabled", { identityStatus: "disabled" }),
      adult("mock", { authProvider: "mock" }),
    ],
    trustedDevices: [],
    auditLogs: [],
  };

  function query(table: Table) {
    return {
      withIndex(name: string, configure: (range: IndexRange) => unknown) {
        const fields = (indexes[table] as Record<string, readonly string[]>)[name];
        if (!fields) throw new Error(`Unknown fixture index ${name}`);
        const clauses: Array<[string, unknown]> = [];
        const range = {
          eq(field: string, value: unknown) {
            if (fields[clauses.length] !== field)
              throw new Error(`Unexpected index field ${field}`);
            clauses.push([field, value]);
            return range;
          },
        };
        configure(range);
        const matches = tables[table].filter((row) =>
          clauses.every(([field, value]) => row[field] === value),
        );
        return {
          async unique() {
            if (matches.length > 1) throw new Error("Expected a single fixture row");
            return matches[0] ?? null;
          },
          async first() {
            return matches[0] ?? null;
          },
          async take(limit: number) {
            return matches.slice(0, limit);
          },
          order(direction: "asc" | "desc") {
            const ordered = direction === "desc" ? matches.slice().reverse() : matches;
            return {
              async paginate({ cursor, numItems }: { cursor: string | null; numItems: number }) {
                const start = Number(cursor ?? 0);
                const end = start + numItems;
                return {
                  page: ordered.slice(start, end),
                  continueCursor: String(end),
                  isDone: end >= ordered.length,
                };
              },
            };
          },
        };
      },
    };
  }

  async function get(id: string) {
    return (
      Object.values(tables)
        .flat()
        .find((row) => row._id === id) ?? null
    );
  }

  return {
    tables,
    asAdult(subject: string | null, sid?: string, issuer = "https://test.clerk.example") {
      return {
        auth: {
          async getUserIdentity() {
            return subject ? { subject, sid, issuer } : null;
          },
        },
        db: {
          query,
          get,
          async insert(table: Table, values: Record<string, unknown>) {
            const _id = `${table}:${tables[table].length + 1}`;
            tables[table].push({ ...values, _id });
            return _id;
          },
          async patch(id: string, values: Record<string, unknown>) {
            const row = await get(id);
            if (!row) throw new Error("Cannot patch missing fixture row");
            for (const [field, value] of Object.entries(values)) {
              if (value === undefined) delete row[field];
              else row[field] = value;
            }
          },
        },
      };
    },
  };
}

export type DeviceTestContext = ReturnType<ReturnType<typeof createDeviceDb>["asAdult"]>;
