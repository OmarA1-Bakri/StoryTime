import { existsSync } from "node:fs";
import type { ComponentProps, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SignInPage from "../app/sign-in/[[...sign-in]]/page";
import SignUpPage from "../app/sign-up/[[...sign-up]]/page";
import { config } from "../middleware";

type ClerkStatus = "loading" | "ready" | "degraded" | "error";
type SignInProps = ComponentProps<typeof import("@clerk/nextjs").SignIn>;
type SignUpProps = ComponentProps<typeof import("@clerk/nextjs").SignUp>;

const clerk = vi.hoisted(() => ({
  status: "ready" as ClerkStatus,
  mountingForm: false,
  signIn: vi.fn<(props: SignInProps) => ReactNode>(),
  signUp: vi.fn<(props: SignUpProps) => ReactNode>(),
}));

vi.mock("@clerk/nextjs", () => ({
  ClerkLoading: ({ children }: { children: ReactNode }) =>
    clerk.status === "loading" ? children : null,
  ClerkLoaded: ({ children }: { children: ReactNode }) =>
    clerk.status === "ready" || clerk.status === "degraded" ? children : null,
  ClerkFailed: ({ children }: { children: ReactNode }) =>
    clerk.status === "error" ? children : null,
  ClerkDegraded: ({ children }: { children: ReactNode }) =>
    clerk.status === "degraded" ? children : null,
  SignIn: clerk.signIn,
  SignUp: clerk.signUp,
}));

vi.mock("@clerk/nextjs/server", () => ({ clerkMiddleware: vi.fn() }));

beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY", "synthetic-publishable-key");
  vi.stubEnv("CLERK_SECRET_KEY", "synthetic-server-key");
  clerk.status = "ready";
  clerk.mountingForm = false;
  clerk.signIn.mockImplementation(({ fallback }) =>
    clerk.mountingForm ? fallback : "Synthetic Clerk sign-in form",
  );
  clerk.signUp.mockImplementation(({ fallback }) =>
    clerk.mountingForm ? fallback : "Synthetic Clerk sign-up form",
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe("adult authentication routes", () => {
  const routes = [
    {
      path: "/sign-in",
      page: SignInPage,
      form: clerk.signIn,
      otherForm: clerk.signUp,
      loadingText: "Loading sign-in…",
      formText: "Synthetic Clerk sign-in form",
      switchProps: { signUpUrl: "/sign-up", signUpForceRedirectUrl: "/app" },
    },
    {
      path: "/sign-up",
      page: SignUpPage,
      form: clerk.signUp,
      otherForm: clerk.signIn,
      loadingText: "Loading account setup…",
      formText: "Synthetic Clerk sign-up form",
      switchProps: { signInUrl: "/sign-in", signInForceRedirectUrl: "/app" },
    },
  ];

  it.each(routes)("mounts the correct provider flow at $path with a fixed destination", (route) => {
    const markup = renderToStaticMarkup(route.page());

    expect(markup).toContain(route.formText);
    expect(route.form.mock.calls[0]?.[0]).toMatchObject({
      routing: "path",
      path: route.path,
      forceRedirectUrl: "/app",
      ...route.switchProps,
    });
    expect(route.otherForm).not.toHaveBeenCalled();
    expect(config.matcher).toContain("/app/:path*");
    expect(existsSync(new URL("../app/app/page.tsx", import.meta.url))).toBe(true);
    expect(markup).not.toContain("synthetic-server-key");
  });

  it.each(["NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY", "CLERK_SECRET_KEY"])(
    "renders a safe retry on both routes when %s is missing",
    (missingKey) => {
      vi.stubEnv(missingKey, undefined);

      for (const route of routes) {
        const markup = renderToStaticMarkup(route.page());
        expect(markup).toContain('role="alert">Account access is unavailable right now.');
        expect(markup).toContain(`href="${route.path}">Try again`);
        expect(markup).toMatch(/<a\b[^>]*\bhref="\/"[^>]*>StoryTime<\/a>/);
        expect(markup).toContain('aria-label="StoryTime home"');
      }
      expect(clerk.signIn).not.toHaveBeenCalled();
      expect(clerk.signUp).not.toHaveBeenCalled();
    },
  );

  it.each(routes)(
    "renders a loading status until the provider is ready at $path",
    async (route) => {
      let finishLoading!: () => void;
      const ready = new Promise<void>((resolve) => {
        finishLoading = resolve;
      }).then(() => {
        clerk.status = "ready";
      });
      clerk.status = "loading";

      const loading = renderToStaticMarkup(route.page());
      expect(loading).toContain(`role="status">${route.loadingText}`);
      expect(route.form).not.toHaveBeenCalled();

      finishLoading();
      await ready;

      clerk.mountingForm = true;
      const mounting = renderToStaticMarkup(route.page());
      expect(mounting).toContain(`role="status">${route.loadingText}`);
      expect(mounting).toContain(`href="${route.path}">Reload account access`);
      clerk.mountingForm = false;
      const mounted = renderToStaticMarkup(route.page());
      expect(mounted).toContain(route.formText);
      expect(mounted).not.toContain(route.loadingText);
    },
  );

  it.each(routes)("offers a clean retry when the provider fails at $path", (route) => {
    clerk.status = "error";
    const failed = renderToStaticMarkup(route.page());

    expect(failed).toContain('role="alert">We couldn’t load account access.');
    expect(failed).toContain(`href="${route.path}">Try again`);
    expect(route.form).not.toHaveBeenCalled();

    clerk.status = "ready";
    const retried = renderToStaticMarkup(route.page());
    expect(retried).toContain(route.formText);
    expect(retried).not.toContain("Try again");
  });

  it.each(routes)("keeps the provider form and offers a retry when degraded at $path", (route) => {
    clerk.status = "degraded";
    const markup = renderToStaticMarkup(route.page());

    expect(markup).toContain('role="alert">Account access may be interrupted.');
    expect(markup).toContain(`href="${route.path}">Try again`);
    expect(markup).toContain(route.formText);
  });

  it("points password recovery to the sign-in flow and offers a clean restart", () => {
    const markup = renderToStaticMarkup(SignInPage());

    expect(markup).toContain("<summary>Need help signing in?</summary>");
    expect(markup).toContain("Forgot password?");
    expect(markup).toContain('href="/sign-in">Start sign-in again');
  });
});
