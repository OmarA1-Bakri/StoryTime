import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";

const viewports = [
  { name: "desktop", width: 1440, height: 900 },
  { name: "phone", width: 390, height: 844 },
] as const;

const signInPath = "/sign-in";
const loopbackHostnames = new Set(["localhost", "127.0.0.1", "[::1]"]);

// Next dev can read app-local environment files that the Playwright process has not loaded.
const hasLocalEnvironmentFile = [
  ".env.development.local",
  ".env.local",
  ".env.development",
  ".env",
].some((file) => existsSync(join(__dirname, "../..", file)));

function isLoopbackHostname(hostname: string) {
  return loopbackHostnames.has(hostname.toLowerCase());
}

/**
 * Next dev may normalize a loopback origin between 127.0.0.1 and localhost while
 * redirecting, so accept only the configured scheme, port, and host, or a local
 * loopback equivalent, and then require the exact credential-free sign-in path.
 */
function expectTrustedSignInUrl(page: Page, baseURL: string | undefined) {
  if (!baseURL) throw new Error("Playwright baseURL is required for the sign-in redirect.");
  const configured = new URL(baseURL);
  const actual = new URL(page.url());

  expect(actual.protocol, "sign-in URL scheme").toBe(configured.protocol);
  expect(actual.port, "sign-in URL port").toBe(configured.port);
  expect(
    actual.hostname === configured.hostname ||
      (isLoopbackHostname(actual.hostname) && isLoopbackHostname(configured.hostname)),
    `sign-in URL host ${actual.hostname} must match ${configured.hostname} or a local loopback equivalent`,
  ).toBe(true);
  expect(actual.pathname, "sign-in URL path").toBe(signInPath);
  expect(actual.search, "sign-in URL query").toBe("");
  expect(actual.hash, "sign-in URL hash").toBe("");
  expect(actual.username, "sign-in URL username").toBe("");
  expect(actual.password, "sign-in URL password").toBe("");

  return actual;
}

async function expectUnavailableAlert(page: Page) {
  const alert = page.getByRole("main").getByRole("alert");
  await expect(alert).toHaveCount(1);
  await expect(alert).toHaveText("Account access is unavailable right now.");
}

for (const { name, width, height } of viewports) {
  test.describe(`protected account access on ${name}`, () => {
    test.use({ viewport: { width, height } });
    test.skip(
      Boolean(process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY?.trim()) || hasLocalEnvironmentFile,
      "Missing-configuration regression uses the credential-free Next dev server.",
    );

    test("recovers a direct family navigation at the public sign-in page", async ({
      page,
      baseURL,
    }) => {
      test.slow(); // Allow for cold Next dev route compilation and one full reload.
      page.setDefaultNavigationTimeout(60_000);
      const familyMarker = "synthetic-private-family";
      const response = await page.goto(`/app/family?family=${familyMarker}`);
      expect(response?.status()).toBe(200);

      const originalRequest = response?.request().redirectedFrom();
      expect(originalRequest?.redirectedFrom()).toBeNull();
      const redirect = await originalRequest?.response();
      expect(redirect?.status()).toBe(307);
      expect(redirect?.headers()["cache-control"]).toBe("no-store");

      const finalSignIn = expectTrustedSignInUrl(page, baseURL);
      await expect(
        page.getByRole("heading", { name: "Sign in to your family space" }),
      ).toBeVisible();
      await expectUnavailableAlert(page);
      await expect(page.getByRole("heading", { name: "Family setup" })).toHaveCount(0);
      await expect(page.locator("body")).not.toContainText(familyMarker);

      const retry = page.getByRole("link", { name: "Try again", exact: true });
      await expect(retry).toHaveAttribute("href", signInPath);
      const [retried] = await Promise.all([
        page.waitForResponse(
          (result) => result.url() === finalSignIn.href && result.request().isNavigationRequest(),
          { timeout: 60_000 },
        ),
        retry.click(),
      ]);
      expect(retried.status()).toBe(200);
      expect(retried.request().redirectedFrom()).toBeNull();
      expectTrustedSignInUrl(page, baseURL);
      await expectUnavailableAlert(page);
    });
  });
}
