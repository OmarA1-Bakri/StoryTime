import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BETA_VAULT_LIMIT_BYTES } from "@storytime/validators/src/chapterVault";
import { VaultStorage } from "../app/app/library/VaultStorage";
import { watchVault, type Snapshot } from "../app/app/library/model";

const owner = { familyId: "family" };
const limit = BETA_VAULT_LIMIT_BYTES;
const storage = (usedBytes: number | null) => ({ usedBytes, limitBytes: limit, calculatedAt: 1 });

function render(props: Parameters<typeof VaultStorage>[0]) {
  return renderToStaticMarkup(createElement(VaultStorage, props));
}

beforeEach(() => vi.stubGlobal("React", { createElement }));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("Library storage status", () => {
  it("omits the storage summary outside the owner scope, even with a snapshot", () => {
    expect(render({ storage: storage(limit) })).toBe("");
    expect(render({ scope: { ...owner, profileId: "shared" }, storage: storage(limit) })).toBe("");
  });

  it.each([
    undefined,
    storage(null),
    { ...storage(42), limitBytes: null },
    { ...storage(42), limitBytes: 0 },
  ])("shows unavailable storage without inventing totals for %j", (snapshot) => {
    const markup = render({ scope: owner, storage: snapshot });
    expect(markup).toContain('role="status"');
    expect(markup).toContain("Storage usage or limit is unavailable");
    expect(markup).toContain("refreshes automatically");
    expect(markup).not.toMatch(/bytes used|nearly full|storage is full/);
  });

  it("shows exact available usage, including zero and just below the warning threshold", () => {
    expect(render({ scope: owner, storage: storage(0) })).toContain("0 of 10,000,000,000 bytes");
    const markup = render({ scope: owner, storage: storage(8_999_999_999) });
    expect(markup).toContain("8,999,999,999 of 10,000,000,000 bytes used");
    expect(markup).not.toMatch(/nearly full|storage is full|Delete chapter/);
  });

  it("warns at 90% and points to manual deletion", () => {
    const markup = render({ scope: owner, storage: storage(9_000_000_000) });
    expect(markup).toContain("Family storage is nearly full.");
    expect(markup).toContain("choose Delete chapter");
    expect(markup).not.toContain("Family storage is full.");
  });

  it.each([limit, limit + 1])(
    "shows full storage at %i bytes and explains delayed reclaim",
    (used) => {
      const markup = render({ scope: owner, storage: storage(used) });
      expect(markup).toContain("Family storage is full.");
      expect(markup).toContain("start a new chapter once usage is below the limit");
      expect(markup).toContain("take time to update after the replay is removed");
      expect(markup).not.toMatch(/nearly full|<button/);
    },
  );

  it("clears the full message once a later vault read reports reclaimed space", async () => {
    vi.useFakeTimers();
    const read = vi.fn<() => Promise<Snapshot>>();
    read
      .mockResolvedValueOnce({
        kind: "list",
        scope: owner,
        scopes: [owner],
        storage: storage(limit),
      })
      .mockResolvedValueOnce({ kind: "list", scope: owner, scopes: [owner], storage: storage(42) });
    let markup = "";
    const stop = watchVault(read, (snapshot) => {
      if (snapshot.kind === "list") markup = render(snapshot);
    });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(markup).toContain("Family storage is full.");
      await vi.advanceTimersByTimeAsync(15_000);
      expect(markup).toContain("42 of 10,000,000,000 bytes used");
      expect(markup).not.toMatch(/storage is full|Delete chapter/);
    } finally {
      stop();
    }
  });
});
