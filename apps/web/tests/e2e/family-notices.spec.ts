import { expect, test, type Locator, type Page } from "@playwright/test";

const viewports = [
  { name: "desktop", width: 1440, height: 900 },
  { name: "phone", width: 390, height: 844 },
] as const;

async function tabTo(page: Page, link: Locator) {
  await page.keyboard.press("Tab");
  await expect(link).toBeFocused();
  await expect(link).toBeInViewport({ ratio: 1 });
  await expect(link).toHaveCSS("outline-style", /^(auto|solid)$/);
  await expect(link).toHaveCSS("outline-width", /^[1-9]\d*px$/);
}

async function expectReflow(page: Page) {
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth))
    .toBeLessThanOrEqual(0);
}

for (const { name, width, height } of viewports) {
  test.describe(`family notices on ${name} (${width}px)`, () => {
    test.use({
      viewport: { width, height },
      contextOptions: { reducedMotion: "reduce", serviceWorkers: "block" },
    });

    test("follows child privacy, family controls, and terms into the sample story", async ({
      page,
      baseURL,
    }) => {
      test.slow(); // Allow for cold Next dev route compilation across the multi-page journey.
      const app = new URL("/", baseURL);
      const unexpectedTraffic: string[] = [];
      await page.route(
        (url) => url.origin !== app.origin || /^\/api(?:\/|$)/.test(url.pathname),
        async (route) => {
          const request = route.request();
          const category =
            new URL(request.url()).origin === app.origin ? "API" : "external request";
          unexpectedTraffic.push(`${request.method()} ${category}`);
          await route.abort();
        },
      );
      await page.routeWebSocket(
        (url) => url.host !== app.host || url.pathname !== "/_next/webpack-hmr",
        async (socket) => {
          unexpectedTraffic.push("WebSocket");
          await socket.close();
        },
      );

      const notices = page.getByRole("navigation", { name: "Family notices" });
      const noticeLink = (name: string) => notices.getByRole("link", { name, exact: true });
      const heading = (name: string, level: number) => page.getByRole("heading", { name, level });
      const followByKeyboard = async (link: Locator, path: string) => {
        await expect(link).toHaveAttribute("href", path);
        await tabTo(page, link);
        await Promise.all([
          page.waitForURL(new URL(path, app).href, { waitUntil: "commit" }),
          page.keyboard.press("Enter"),
        ]);
      };
      const expectNotice = async (title: string) => {
        await expect(heading(title, 1)).toBeVisible();
        await expect(notices.locator('[aria-current="page"]')).toHaveText([title]);
        await expect(page.getByText(/Preview notice reference/)).toBeVisible();
        await expectReflow(page);
      };

      await page.goto("/");
      await expect(heading("Make up a story together.", 1)).toBeVisible();
      await expectReflow(page);
      await page
        .getByRole("navigation", { name: "Footer navigation" })
        .getByRole("link", { name: "Child privacy", exact: true })
        .click();

      await expect(page).toHaveURL(new URL("/child-privacy", app).href);
      await expectNotice("Child privacy");
      await expect(heading("For kids who want help", 2)).toBeVisible();
      await expect(page.getByText(/Only the audio from a submitted story turn/)).toBeVisible();

      const withdrawal = page.getByRole("link", { name: "withdrawal and deletion" });
      await page.getByRole("link", { name: "StoryTime", exact: true }).focus();
      await tabTo(page, noticeLink("Child privacy"));
      await tabTo(page, noticeLink("Privacy"));
      await tabTo(page, noticeLink("Terms"));
      await followByKeyboard(withdrawal, "/privacy#family-controls");

      const controlsName = "Withdrawal, access, and deletion";
      const controls = page.getByRole("region", { name: controlsName, exact: true });
      const controlsHeading = controls.getByRole("heading", {
        level: 2,
        name: controlsName,
        exact: true,
      });
      await expect(controlsHeading).toHaveAttribute("id", "family-controls");
      await expect(controlsHeading).toBeInViewport({ ratio: 1 });
      await expect(controlsHeading).toBeFocused();
      await expect(controlsHeading).toHaveCSS("outline-style", /^(auto|solid)$/);
      await expect(controlsHeading).toHaveCSS("outline-width", /^[1-9]\d*px$/);
      await expectNotice("Privacy");
      await expect(page.getByText(/production privacy notice.*pending approval/)).toBeVisible();
      await expect(controls.getByText(/guardian can withdraw permission/)).toBeVisible();
      await expect(
        controls.getByText(/privacy-rights export does not require a paid plan/),
      ).toBeVisible();
      await expect(
        controls.getByText(/blocks new access and further playback requests/),
      ).toBeVisible();

      await noticeLink("Privacy").focus();
      await followByKeyboard(noticeLink("Terms"), "/terms");

      await expectNotice("Terms");
      await expect(page.getByText(/service terms are pending legal review/)).toBeVisible();
      await expect(page.getByText(/does not grant consent or accept recording/)).toBeVisible();
      await expect(
        page.getByText(/without recording a call or sending a story turn to AI/),
      ).toBeVisible();

      await noticeLink("Terms").focus();
      await followByKeyboard(
        page.getByRole("link", { name: "sample story", exact: true }),
        "/demo",
      );

      await expect(heading("Before StoryTime can record", 1)).toBeVisible();
      await expect(
        page.getByText("Sample adventure · No recording", { exact: true }),
      ).toBeVisible();
      await expectReflow(page);
      expect(unexpectedTraffic).toEqual([]);
    });
  });
}
