import type { WebBrowserResultType } from "expo-web-browser";
import { describe, expect, it, vi } from "vitest";
import { adultSignInCallbackPath, createAdultSignInAttempt } from "./adultSignIn";

type Attempt = ReturnType<typeof createAdultSignInAttempt>;
type StartSSOFlow = Parameters<Attempt["start"]>[2];
type Result = Awaited<ReturnType<StartSSOFlow>>;

const redirectUrl = "storytime://onboarding";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function success(url = `${redirectUrl}?rotating_token_nonce=fixture`) {
  const setActive = vi.fn(async () => {});
  return {
    authSessionResult: { type: "success" as const, url },
    createdSessionId: "synthetic-session",
    setActive,
  };
}

describe("adult mobile sign-in", () => {
  it("uses the onboarding callback and serializes taps through session activation", async () => {
    const attempt = createAdultSignInAttempt();
    const browser = deferred<Result>();
    const activating = deferred<void>();
    const activation = deferred<void>();
    const result = success();
    result.setActive.mockImplementationOnce(() => {
      activating.resolve();
      return activation.promise;
    });
    const startSSOFlow = vi.fn<StartSSOFlow>(() => browser.promise);

    const first = attempt.start("oauth_google", redirectUrl, startSSOFlow);
    await attempt.start("oauth_apple", redirectUrl, startSSOFlow);
    expect(adultSignInCallbackPath).toBe("onboarding");
    expect(startSSOFlow).toHaveBeenCalledTimes(1);
    expect(startSSOFlow).toHaveBeenCalledWith({
      strategy: "oauth_google",
      redirectUrl,
    });
    expect(attempt.getState()).toEqual({ status: "connecting", strategy: "oauth_google" });
    expect(result.setActive).not.toHaveBeenCalled();

    browser.resolve(result);
    await activating.promise;
    await attempt.start("oauth_apple", redirectUrl, startSSOFlow);
    expect(attempt.getState()).toEqual({ status: "activating", strategy: "oauth_google" });
    expect(startSSOFlow).toHaveBeenCalledTimes(1);
    expect(result.setActive).toHaveBeenCalledTimes(1);
    expect(result.setActive).toHaveBeenCalledWith({ session: "synthetic-session" });
    activation.resolve();
    await first;
    expect(attempt.getState()).toEqual({ status: "unconfirmed" });
  });

  it.each(["cancel", "dismiss"] as const)("recovers from browser %s", async (type) => {
    const attempt = createAdultSignInAttempt();
    const result = success();
    const startSSOFlow = vi
      .fn<StartSSOFlow>()
      .mockResolvedValueOnce({
        ...result,
        authSessionResult: {
          type: type as WebBrowserResultType.CANCEL | WebBrowserResultType.DISMISS,
        },
      })
      .mockResolvedValueOnce(result);

    await attempt.start("oauth_google", redirectUrl, startSSOFlow);
    expect(attempt.getState()).toEqual({ status: "canceled" });
    expect(result.setActive).not.toHaveBeenCalled();

    await attempt.start("oauth_apple", redirectUrl, startSSOFlow);
    expect(startSSOFlow).toHaveBeenLastCalledWith({ strategy: "oauth_apple", redirectUrl });
    expect(result.setActive).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["missing session", { createdSessionId: null }],
    ["missing activation", { setActive: undefined }],
    ["missing browser result", { authSessionResult: null }],
    [
      "dashboard callback",
      { authSessionResult: success("storytime://dashboard").authSessionResult },
    ],
    [
      "lookalike path",
      { authSessionResult: success("storytime://onboarding-extra").authSessionResult },
    ],
    ["different scheme", { authSessionResult: success("other://onboarding").authSessionResult }],
  ] satisfies [string, Partial<Result>][])("reports an incomplete %s", async (_label, override) => {
    const attempt = createAdultSignInAttempt();
    const result = success();
    const startSSOFlow = vi.fn<StartSSOFlow>().mockResolvedValue({ ...result, ...override });

    await attempt.start("oauth_google", redirectUrl, startSSOFlow);
    expect(attempt.getState()).toEqual({ status: "incomplete" });
    expect(result.setActive).not.toHaveBeenCalled();
  });

  it("ignores a late callback after leaving and waits before opening a new attempt", async () => {
    const attempt = createAdultSignInAttempt();
    const previousBrowser = deferred<Result>();
    const previousResult = success();
    const retryResult = success();
    const startSSOFlow = vi
      .fn<StartSSOFlow>()
      .mockReturnValueOnce(previousBrowser.promise)
      .mockResolvedValueOnce(retryResult);

    const previous = attempt.start("oauth_google", redirectUrl, startSSOFlow);
    attempt.abandon();
    expect(attempt.getState()).toEqual({ status: "settling" });
    await attempt.start("oauth_apple", redirectUrl, startSSOFlow);
    expect(startSSOFlow).toHaveBeenCalledTimes(1);

    previousBrowser.resolve(previousResult);
    await previous;
    expect(attempt.getState()).toEqual({ status: "idle" });
    expect(previousResult.setActive).not.toHaveBeenCalled();

    await attempt.start("oauth_apple", redirectUrl, startSSOFlow);
    expect(retryResult.setActive).toHaveBeenCalledTimes(1);
  });

  it("suppresses an activation rejection that arrives after leaving", async () => {
    const attempt = createAdultSignInAttempt();
    const activating = deferred<void>();
    const activation = deferred<void>();
    const result = success();
    result.setActive.mockImplementationOnce(() => {
      activating.resolve();
      return activation.promise;
    });
    const startSSOFlow = vi.fn<StartSSOFlow>().mockResolvedValue(result);

    const previous = attempt.start("oauth_google", redirectUrl, startSSOFlow);
    await activating.promise;
    attempt.abandon();
    activation.reject(new Error("synthetic provider details"));
    await previous;

    expect(attempt.getState()).toEqual({ status: "idle" });
  });

  it("exposes only fixed failure states for browser and activation errors and allows recovery", async () => {
    const attempt = createAdultSignInAttempt();
    const result = success();
    const startSSOFlow = vi
      .fn<StartSSOFlow>()
      .mockRejectedValueOnce(new Error("synthetic browser details"))
      .mockResolvedValue(result);
    result.setActive.mockRejectedValueOnce(new Error("synthetic activation details"));

    await attempt.start("oauth_google", redirectUrl, startSSOFlow);
    expect(attempt.getState()).toEqual({ status: "failed" });
    await attempt.start("oauth_google", redirectUrl, startSSOFlow);
    expect(attempt.getState()).toEqual({ status: "failed" });
    await attempt.start("oauth_google", redirectUrl, startSSOFlow);
    expect(attempt.getState()).toEqual({ status: "unconfirmed" });
  });
});
