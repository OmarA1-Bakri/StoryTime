import { getFunctionName, type FunctionReference } from "convex/server";
import { ConvexError } from "convex/values";
import * as React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AdultReverificationError } from "../../lib/adultReverification";
import type { PrivacyExportRequest, PrivacyExportStatus } from "../../lib/privacyExport";
import type { FamilyId } from "../../lib/profileSetup";
import { PrivacyExport } from "./PrivacyExport";

type Effect = {
  deps: readonly unknown[];
  cleanup?: () => void;
};

const fixture = vi.hoisted(() => ({
  client: {},
  mutate: vi.fn(),
  download: vi.fn(),
  share: vi.fn(),
  verify: vi.fn(),
  query: vi.fn(),
  slots: [] as unknown[],
  cursor: 0,
  effects: new Map<number, Effect>(),
  commits: [] as (() => void)[],
  appState: { currentState: "active" },
  listeners: new Map<string, (next: string) => void>(),
}));

vi.mock("react", async (importOriginal) => {
  const original = await importOriginal<typeof React>();
  return {
    ...original,
    useCallback: <T>(callback: T, deps: readonly unknown[]) => {
      const index = fixture.cursor++;
      const previous = fixture.slots[index] as
        { callback: T; deps: readonly unknown[] } | undefined;
      if (previous && deps.every((value, i) => Object.is(previous.deps[i], value)))
        return previous.callback;
      fixture.slots[index] = { callback, deps };
      return callback;
    },
    useState: <T>(initial: T | (() => T)) => {
      const index = fixture.cursor++;
      if (!(index in fixture.slots))
        fixture.slots[index] = initial instanceof Function ? initial() : initial;
      return [
        fixture.slots[index],
        (next: T | ((value: T) => T)) => {
          fixture.slots[index] = next instanceof Function ? next(fixture.slots[index] as T) : next;
        },
      ];
    },
    useRef: <T>(current: T) => {
      const index = fixture.cursor++;
      if (!(index in fixture.slots)) fixture.slots[index] = { current };
      return fixture.slots[index];
    },
    useLayoutEffect: (run: () => void | (() => void), deps: readonly unknown[]) => {
      const index = fixture.cursor++;
      const previous = fixture.effects.get(index);
      if (previous && deps.every((value, i) => Object.is(previous.deps[i], value))) return;
      fixture.commits.push(() => {
        previous?.cleanup?.();
        fixture.effects.set(index, { deps, cleanup: run() ?? undefined });
      });
    },
  };
});
vi.mock("convex/react", () => ({
  useConvex: () => fixture.client,
  useMutation: (reference: FunctionReference<"mutation">) => {
    switch (getFunctionName(reference)) {
      case "privacyExport:request":
        return fixture.mutate;
      case "privacyExportDelivery:download":
        return fixture.download;
      default:
        throw new Error("Unexpected mutation");
    }
  },
  useQuery: (reference: FunctionReference<"query">, args: unknown) =>
    args === "skip" ? undefined : fixture.query(getFunctionName(reference), args),
}));
vi.mock("expo-router", async () => {
  const { useLayoutEffect } = await import("react");
  return { useFocusEffect: (effect: () => () => void) => useLayoutEffect(effect, [effect]) };
});
vi.mock("react-native", () => ({
  AppState: Object.assign(fixture.appState, {
    addEventListener(event: string, callback: (next: string) => void) {
      fixture.listeners.set(event, callback);
      return { remove: () => fixture.listeners.delete(event) };
    },
  }),
  Platform: { OS: "android" },
  Share: { share: fixture.share },
}));
vi.mock("./AdultReverification", () => ({
  useAdultReverification: () => ({ runWithProof: fixture.verify }),
}));
vi.mock("./SetupControls", () => ({ SetupStatus: "status" }));
vi.mock("../ui/Button", () => ({ Button: "button" }));
vi.mock("../ui/Text", () => ({ Text: "text" }));

const familyId = "family_fixture" as FamilyId;
const session = "owner_session_fixture";
const knownRequestId = "242bd666-65b2-4182-8bfe-227823506203";

function receipt(status: PrivacyExportStatus["status"], requestId = knownRequestId) {
  return { requestId, status, updatedAt: 100 };
}

function barrier<T>() {
  let release!: (value: T) => void;
  const waiting = new Promise<T>((resolve) => {
    release = resolve;
  });
  return { release, waiting };
}

type TestProps = {
  children?: React.ReactNode;
  accessibilityRole?: string;
  onPress?: () => void | Promise<void>;
};

function descendants(node: React.ReactNode): React.ReactElement<TestProps>[] {
  if (Array.isArray(node)) return node.flatMap(descendants);
  if (!React.isValidElement<TestProps>(node)) return [];
  return [node, ...descendants(node.props.children)];
}

function mount(currentSession = session, currentFamily = familyId) {
  return function render() {
    fixture.cursor = 0;
    const tree = PrivacyExport({ familyId: currentFamily, session: currentSession });
    for (const commit of fixture.commits.splice(0)) commit();
    const elements = descendants(tree);
    const buttons = elements.filter(({ type }) => type === "button");
    return {
      messages: elements
        .filter(({ type }) => type === "status" || type === "text")
        .map(({ props }) => props.children),
      buttons: buttons.map(({ props }) => props.children),
      alerts: elements
        .filter(({ props }) => props.accessibilityRole === "alert")
        .map(({ props }) => props.children),
      headings: elements
        .filter(({ props }) => props.accessibilityRole === "header")
        .map(({ props }) => props.children),
      press(label: string) {
        const button = buttons.find(({ props }) => props.children === label);
        if (!button?.props.onPress) throw new Error(`Missing button ${label}`);
        return button.props.onPress();
      },
    };
  };
}

function unmount() {
  for (const effect of fixture.effects.values()) effect.cleanup?.();
  fixture.effects.clear();
  fixture.slots = [];
}

function queries(latest: unknown, exact: unknown) {
  fixture.query.mockImplementation((name: string) => {
    switch (name) {
      case "privacyExport:latest":
        return latest;
      case "privacyExport:status":
        return exact;
      default:
        throw new Error(`Unexpected query ${name}`);
    }
  });
}

function snapshot(requestedAt = Date.now()) {
  return {
    schemaVersion: 1,
    policy: "synthetic_v1",
    requestedAt,
    ownerMembership: { role: "owner", createdAt: 10 },
  };
}

function appState(next: string) {
  fixture.appState.currentState = next;
  fixture.listeners.get("change")?.(next);
}

beforeEach(() => {
  vi.resetAllMocks();
  // Vitest transforms Expo JSX with the classic runtime.
  vi.stubGlobal("React", React);
  fixture.client = {};
  fixture.appState.currentState = "active";
  queries(null, null);
  fixture.verify.mockImplementation((_command, send: (proof: string) => Promise<unknown>) =>
    send("synthetic_adult_proof"),
  );
});

afterEach(() => {
  unmount();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("mounted native privacy export controls", () => {
  it("waits for latest, shows an empty state and requires explicit confirmation", () => {
    queries(undefined, undefined);
    const render = mount();
    expect(render()).toMatchObject({ messages: ["Checking for a privacy export…"], buttons: [] });
    expect(fixture.query).toHaveBeenCalledWith("privacyExport:latest", { familyId });
    queries(null, null);
    expect(render().messages).toContain("No privacy export has been requested.");
    render().press("Request a free privacy export");
    expect(render().buttons).toEqual(["Verify and request export", "Cancel export request"]);
    render().press("Cancel export request");
    expect(render().buttons).toEqual(["Request a free privacy export"]);
    expect(fixture.verify).not.toHaveBeenCalled();
    expect(fixture.mutate).not.toHaveBeenCalled();
  });

  it.each([
    ["queued", "Your export request is queued.", false],
    ["processing", "StoryTime is preparing your export.", false],
    ["failed", "StoryTime couldn’t prepare your export. You can request a new one.", true],
    ["expired", "Your export expired. You can request a new one.", true],
  ] as const)(
    "renders reactive %s status and only valid controls",
    (status, message, canRequest) => {
      const render = mount();
      queries(receipt(status), null);
      expect(render().messages).toEqual([message]);
      expect(render().buttons).toEqual(canRequest ? ["Request a free privacy export"] : []);
    },
  );

  it("drops repeated confirmation taps and retries with the same UUID after remount", async () => {
    const entered = barrier<PrivacyExportRequest>();
    const failed = barrier<void>();
    fixture.mutate.mockImplementationOnce(async (args: PrivacyExportRequest) => {
      entered.release(args);
      await failed.waiting;
      throw new Error("connection lost");
    });
    const render = mount();
    render().press("Request a free privacy export");
    const confirmation = render();
    const original = confirmation.press("Verify and request export");
    await confirmation.press("Verify and request export");
    const first = await entered.waiting;
    expect(fixture.verify).toHaveBeenCalledTimes(1);
    expect(fixture.mutate).toHaveBeenCalledTimes(1);
    expect(render().buttons).toEqual([]);
    unmount();
    queries(null, undefined);
    const reconnected = mount();
    expect(reconnected()).toMatchObject({
      messages: ["Checking your previous export request…"],
      buttons: [],
    });
    expect(fixture.query).toHaveBeenCalledWith("privacyExport:status", {
      familyId,
      requestId: first.requestId,
    });
    failed.release();
    await original;
    queries(null, null);
    const retried = barrier<PrivacyExportRequest>();
    fixture.mutate.mockImplementationOnce(async (args: PrivacyExportRequest) => {
      retried.release(args);
      return receipt("queued", args.requestId);
    });
    const retry = reconnected().press("Verify and retry export request");
    expect(await retried.waiting).toEqual(first);
    await retry;
    expect(fixture.verify).toHaveBeenCalledTimes(2);
    queries(receipt("processing", first.requestId), receipt("processing", first.requestId));
    expect(reconnected().messages).toContain("StoryTime is preparing your export.");
  });

  it("never starts a mutation when verification finishes after unmount", async () => {
    const release = barrier<void>();
    fixture.verify.mockImplementationOnce(
      async (_command, send: (proof: string) => Promise<unknown>) => {
        await release.waiting;
        return send("synthetic_adult_proof");
      },
    );
    const previous = mount();
    previous().press("Request a free privacy export");
    const original = previous().press("Verify and request export");
    unmount();
    const next = mount("replacement_session");
    release.release();
    await original;
    expect(next().messages).toEqual(["No privacy export has been requested."]);
    expect(fixture.mutate).not.toHaveBeenCalled();
  });

  it("drops late mutation results from the prior session", async () => {
    const entered = barrier<PrivacyExportRequest>();
    const response = barrier<unknown>();
    fixture.mutate.mockImplementationOnce((args: PrivacyExportRequest) => {
      entered.release(args);
      return response.waiting;
    });
    const previous = mount();
    previous().press("Request a free privacy export");
    const original = previous().press("Verify and request export");
    const { requestId } = await entered.waiting;
    unmount();
    const next = mount("replacement_session");
    next();
    response.release(receipt("ready", requestId));
    await original;
    expect(next()).toMatchObject({
      messages: ["No privacy export has been requested."],
      buttons: ["Request a free privacy export"],
    });
  });

  it("uses the server receipt after a lost acknowledgement without sending again", async () => {
    fixture.mutate.mockRejectedValueOnce(new Error("acknowledgement lost"));
    const render = mount();
    render().press("Request a free privacy export");
    await render().press("Verify and request export");
    const [{ requestId }] = fixture.mutate.mock.calls[0] as [PrivacyExportRequest];
    expect(render().buttons).toEqual(["Verify and retry export request"]);
    queries(receipt("queued", requestId), receipt("queued", requestId));
    render();
    expect(render()).toMatchObject({ messages: ["Your export request is queued."], buttons: [] });
    expect(fixture.mutate).toHaveBeenCalledTimes(1);
  });

  it("renders a safe denial after an owner authority error", async () => {
    fixture.mutate.mockRejectedValueOnce(new ConvexError({ code: "privacy_export_denied" }));
    const render = mount();
    render().press("Request a free privacy export");
    await render().press("Verify and request export");
    expect(render()).toMatchObject({
      messages: ["StoryTime couldn’t verify access to privacy exports for this family."],
      buttons: [],
    });
  });

  it("renders an unavailable state when synthetic policy is disabled on the server", async () => {
    fixture.mutate.mockRejectedValueOnce(new ConvexError({ code: "privacy_export_unavailable" }));
    const render = mount();
    render().press("Request a free privacy export");
    await render().press("Verify and request export");
    expect(render()).toMatchObject({
      messages: ["Privacy exports are unavailable right now."],
      buttons: [],
    });
  });
});

describe("mounted native privacy export delivery controls", () => {
  const view = "Verify and view export";
  const retry = "Verify and retry opening export";
  const share = "Share export JSON";
  const close = "Close export preview";

  beforeEach(() => queries(receipt("ready"), null));

  it("does nothing until explicit verification, then previews JSON and shares only on a separate action", async () => {
    const data = snapshot();
    const json = JSON.stringify(data, null, 2);
    const response = barrier<unknown>();
    fixture.download.mockReturnValueOnce(response.waiting);
    const render = mount();
    const ready = render();
    expect(ready).toMatchObject({ messages: ["Your test export is ready."], buttons: [view] });
    expect(fixture.verify).not.toHaveBeenCalled();
    expect(fixture.download).not.toHaveBeenCalled();
    expect(fixture.share).not.toHaveBeenCalled();

    const pending = ready.press(view);
    await ready.press(view);
    expect(render().buttons).toEqual([]);
    expect(fixture.verify).toHaveBeenCalledTimes(1);
    expect(fixture.verify).toHaveBeenCalledWith(
      {
        action: "privacyExportDelivery:download",
        payload: { familyId, requestId: knownRequestId },
      },
      expect.any(Function),
    );
    expect(fixture.download).toHaveBeenCalledTimes(1);
    expect(fixture.download).toHaveBeenCalledWith({
      familyId,
      requestId: knownRequestId,
      recentAuthProof: "synthetic_adult_proof",
    });
    expect(fixture.mutate).not.toHaveBeenCalled();
    response.release(data);
    await pending;
    const preview = render();
    expect(preview.headings).toEqual(["Privacy export JSON"]);
    expect(preview.messages).toContain(json);
    expect(preview.messages).toContain(
      "Sharing sends this JSON text outside StoryTime to the app or action you choose.",
    );
    expect(preview.buttons).toEqual([share, close]);
    expect(fixture.share).not.toHaveBeenCalled();

    const sheet = barrier<unknown>();
    fixture.share.mockReturnValueOnce(sheet.waiting);
    const sharing = preview.press(share);
    await preview.press(share);
    expect(fixture.share).toHaveBeenCalledTimes(1);
    expect(fixture.share).toHaveBeenCalledWith({ message: json });
    sheet.release({ action: "dismissedAction" });
    await sharing;
    expect(render().messages).toContain(json);
    render().press(close);
    expect(render().messages).not.toContain(json);
    expect(render().buttons).toEqual([view]);
    await preview.press(share);
    expect(fixture.share).toHaveBeenCalledTimes(1);
  });

  it("uses fresh verification after cancellation, transport loss or an expired proof", async () => {
    fixture.verify.mockRejectedValueOnce(new AdultReverificationError("cancelled"));
    fixture.verify.mockImplementationOnce((_command, send) => send("first_proof"));
    fixture.verify.mockImplementationOnce((_command, send) => send("second_proof"));
    fixture.verify.mockImplementationOnce((_command, send) => send("third_proof"));
    fixture.download
      .mockRejectedValueOnce(new Error("private transport detail"))
      .mockRejectedValueOnce(new ConvexError({ code: "recent_authentication_required" }))
      .mockResolvedValueOnce(snapshot());
    const render = mount();
    await render().press(view);
    expect(fixture.download).not.toHaveBeenCalled();
    await render().press(view);
    expect(render().alerts).toEqual([
      "StoryTime couldn’t open your export. Check your connection and try again.",
    ]);
    await render().press(retry);
    expect(render().alerts).toEqual(["Verify your adult account again to view this export."]);
    await render().press(retry);
    expect(render().buttons).toEqual([share, close]);
    expect(fixture.verify).toHaveBeenCalledTimes(4);
    expect(fixture.download.mock.calls.map(([args]) => args.recentAuthProof)).toEqual([
      "first_proof",
      "second_proof",
      "third_proof",
    ]);
    expect(fixture.share).not.toHaveBeenCalled();
  });

  it.each([
    ["privacy_export_denied", "StoryTime couldn’t verify access to this export."],
    ["privacy_export_unavailable", "This export is unavailable. It may have expired."],
    ["privacy_export_rate_limited", "You’ve reached the access limit for this export."],
  ])(
    "shows a safe terminal state for %s until the ready receipt changes",
    async (code, message) => {
      fixture.download.mockRejectedValueOnce(new ConvexError({ code, detail: "private value" }));
      const render = mount();
      await render().press(view);
      expect(render()).toMatchObject({ alerts: [message], buttons: [] });
      appState("background");
      appState("active");
      expect(render().buttons).toEqual([]);
      queries(receipt("expired"), null);
      expect(render().buttons).toEqual(["Request a free privacy export"]);
      expect(fixture.share).not.toHaveBeenCalled();
    },
  );

  it("drops verification across background and foreground before mutation", async () => {
    const proof = barrier<string>();
    fixture.verify.mockImplementationOnce(async (_command, send) => send(await proof.waiting));
    const render = mount();
    const pending = render().press(view);
    appState("background");
    appState("active");
    proof.release("stale_proof");
    await pending;
    expect(fixture.download).not.toHaveBeenCalled();
    expect(render().buttons).toEqual([view]);
  });

  it.each(["background", "session", "family", "receipt", "unmount"] as const)(
    "drops a retrieval result after %s invalidation",
    async (event) => {
      const response = barrier<unknown>();
      fixture.download.mockReturnValueOnce(response.waiting);
      const previous = mount();
      const pending = previous().press(view);
      expect(fixture.download).toHaveBeenCalledTimes(1);
      let render = previous;
      switch (event) {
        case "background":
          appState("background");
          appState("active");
          break;
        case "session":
          render = mount("next_session");
          break;
        case "family":
          render = mount(session, "another_family" as FamilyId);
          break;
        case "receipt":
          queries(receipt("expired"), null);
          break;
        case "unmount":
          unmount();
          break;
      }
      render();
      response.release(snapshot());
      await pending;
      expect(render().headings).toEqual([]);
      expect(render().buttons).not.toContain(share);
      expect(fixture.share).not.toHaveBeenCalled();
    },
  );

  it("clears the displayed preview on Android blur and ignores an old Share control", async () => {
    fixture.download.mockResolvedValueOnce(snapshot());
    const render = mount();
    await render().press(view);
    const preview = render();
    fixture.listeners.get("blur")?.("");
    fixture.listeners.get("focus")?.("");
    await preview.press(share);
    expect(render().headings).toEqual([]);
    expect(fixture.share).not.toHaveBeenCalled();
  });

  it("clears the preview at expiry even before the receipt updates", async () => {
    vi.useFakeTimers();
    fixture.download.mockResolvedValueOnce(snapshot(Date.now() - 15 * 60_000 + 100));
    const render = mount();
    await render().press(view);
    const preview = render();
    expect(preview.buttons).toContain(share);
    vi.advanceTimersByTime(100);
    expect(render()).toMatchObject({ headings: [], buttons: [] });
    await preview.press(share);
    expect(fixture.share).not.toHaveBeenCalled();
  });

  it("retries a failed Share sheet without retrieving again and drops its late completion", async () => {
    const sheet = barrier<unknown>();
    fixture.download.mockResolvedValueOnce(snapshot());
    fixture.share
      .mockRejectedValueOnce(new Error("private native error"))
      .mockReturnValueOnce(sheet.waiting);
    const render = mount();
    await render().press(view);
    await render().press(share);
    expect(render().alerts).toEqual(["StoryTime couldn’t open system sharing. Try again."]);
    const sharing = render().press(share);
    const replacement = mount("next_session");
    replacement();
    sheet.release({ action: "sharedAction" });
    await sharing;
    expect(replacement()).toMatchObject({ headings: [], alerts: [], buttons: [view] });
    expect(fixture.download).toHaveBeenCalledTimes(1);
    expect(fixture.share).toHaveBeenCalledTimes(2);
  });
});
