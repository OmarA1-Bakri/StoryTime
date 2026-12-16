import { expect, test } from "@playwright/test";

const viewports = [
  { name: "desktop", width: 1440, height: 900 },
  { name: "phone", width: 390, height: 844 },
] as const;

const sceneHeadings = [
  "Before StoryTime can record",
  "Dad is waiting for Rania",
  "Dad wants to start a story with Rania",
  "Adults connect first",
  "Dad is connected",
  "Roll the story dice",
  "The moon-cheese rocket starts to glow.",
  "You’ve been adventuring for 15 minutes",
  "Story saved",
] as const;

test.describe("public StoryTime surface", () => {
  test("reports synthetic application health without credentials", async ({ request }) => {
    const response = await request.get("/api/health");

    expect(response.ok()).toBe(true);
    expect(response.headers()["content-type"]).toContain("application/json");
    expect(await response.json()).toMatchObject({
      ok: true,
      app: "StoryTime",
      phase: "mvp",
    });
  });

  for (const { name, width, height } of viewports) {
    test.describe(name, () => {
      test.use({ viewport: { width, height }, contextOptions: { reducedMotion: "reduce" } });

      test("shows the public value proposition, demo entry point, and child privacy", async ({
        page,
      }) => {
        await page.goto("/");

        const heading = page.getByRole("heading", {
          level: 1,
          name: "Make up a story together.",
        });
        const primary = page.getByRole("link", { name: "Try a story", exact: true });
        const illustration = page.getByRole("img", {
          name: "A rabbit astronaut flies over a garden growing on the moon.",
        });
        await expect(heading).toBeInViewport();
        await expect(illustration).toBeInViewport();
        await expect(primary).toBeInViewport({ ratio: 1 });
        await expect(primary).toHaveAttribute("href", "/demo");
        if (name === "phone") {
          await expect(page.getByRole("navigation", { name: "Primary navigation" })).toBeHidden();
        }
        await expect(page.getByRole("link", { name: "Adult sign in" })).toHaveAttribute(
          "href",
          "/sign-in",
        );
        await expect(
          page.getByRole("heading", { name: "Grown-ups get the story ready." }),
        ).toBeVisible();
        await expect(
          page.getByText(/lobby is unrecorded.*guardian consent.*hands over to the child session/),
        ).toBeVisible();
        await expect(
          page.getByRole("link", { name: "Read how child privacy works" }),
        ).toHaveAttribute("href", "/child-privacy");

        const childPrivacy = page
          .getByRole("navigation", { name: "Footer navigation" })
          .getByRole("link", { name: "Child privacy", exact: true });
        await expect(childPrivacy).toHaveAttribute("href", "/child-privacy");
        await childPrivacy.click();
        await expect(page.getByRole("heading", { level: 1, name: "Child privacy" })).toBeVisible();
        await expect(
          page.getByText(/Adult-controlled consent, deletion, and private replay/),
        ).toBeVisible();
      });

      test("walks through all nine scenes and keeps the sample local", async ({
        page,
        baseURL,
      }) => {
        const app = new URL("/demo", baseURL);
        const unexpectedTraffic: string[] = [];
        page.on("request", (request) => {
          const url = new URL(request.url());
          if (url.origin !== app.origin || url.pathname.startsWith("/api/")) {
            unexpectedTraffic.push(
              `${request.method()} ${url.origin === app.origin ? "API" : "external request"}`,
            );
          }
        });
        page.on("websocket", (socket) => {
          const url = new URL(socket.url());
          if (url.host !== app.host || url.pathname !== "/_next/webpack-hmr") {
            unexpectedTraffic.push("WebSocket");
          }
        });
        await page.goto(app.href);

        const button = (name: string) => page.getByRole("button", { name, exact: true });
        const progress = page.getByRole("progressbar", { name: "Demo progress" });
        const sampleLabel = page.getByText(/Sample adventure · No recording$/);
        const expectScene = async (scene: number) => {
          await expect(page.getByRole("heading", { level: 1 })).toHaveText(
            sceneHeadings[scene - 1],
          );
          await expect(progress).toHaveAttribute("aria-valuenow", String(scene));
          await expect(sampleLabel).toBeVisible();
          await expect(page.getByText("Recording", { exact: true })).toHaveCount(0);
        };
        const navigation = page.getByRole("navigation", { name: "Demo controls" });
        const next = navigation.getByRole("button", { name: "Next", exact: true });
        const back = navigation.getByRole("button", { name: "Back", exact: true });
        const scenes = navigation.getByText("Scenes", { exact: true });
        const primary = button("Continue to parent verification");

        await expectScene(1);
        await expect(progress).toHaveAttribute("aria-valuemin", "1");
        await expect(progress).toHaveAttribute("aria-valuemax", "9");
        await expect(back).toBeDisabled();
        await expect(next).toBeEnabled();
        await expect(primary).toBeInViewport({ ratio: 1 });
        if (name === "phone") {
          const actionBox = await primary.boundingBox();
          const menuBox = await scenes.boundingBox();
          expect(actionBox && menuBox && actionBox.y + actionBox.height <= menuBox.y).toBe(true);
          expect(
            await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
          ).toBe(true);
        }

        await primary.press("Shift+Tab");
        await page.keyboard.press("Tab");
        await expect(primary).toBeFocused();
        await expect(primary).toHaveCSS("outline-style", /^(auto|solid)$/);
        await page.keyboard.press("Enter");
        await expectScene(2);
        await back.click();
        await expectScene(1);
        await next.click();
        await expectScene(2);
        await button("Connect with Dad").click();
        await expectScene(3);
        await button("Not now").click();
        await expectScene(2);
        await expect(page.getByText("Invitation snoozed for this demo.")).toBeVisible();

        await button("Connect with Dad").click();
        await expectScene(3);
        await button("Connect with Dad").click();
        await expectScene(4);
        await button("Dad is visible").click();
        await expectScene(5);
        await button("Start child-safe mode").click();
        await expectScene(6);
        await page.getByRole("combobox", { name: "Character" }).selectOption("Rocket rabbit");
        await page.getByRole("combobox", { name: "Setting" }).selectOption("Cloud castle");
        await page.getByRole("combobox", { name: "Problem" }).selectOption("Missing map");
        await page.getByRole("combobox", { name: "Tone" }).selectOption("Mysterious");
        await page.getByRole("combobox", { name: "Visual" }).selectOption("Night sky");
        await button("Lock story seed").click();
        await expectScene(7);
        await expect(
          page.getByText(
            "The rocket rabbit is exploring the starlit cloud castle, on the trail of the missing map. Add mysterious ideas and pass the baton.",
            { exact: true },
          ),
        ).toBeVisible();
        await page.getByText("Story seed", { exact: true }).press("Enter");
        await expect(
          page.getByText("Rocket rabbit · Cloud castle · Missing map · Mysterious · Night sky", {
            exact: true,
          }),
        ).toBeVisible();

        const dadsTurn = page.getByRole("status").filter({ hasText: /Dad[’']s turn$/ });
        const raniasTurn = page.getByRole("status").filter({ hasText: /Rania[’']s turn$/ });
        await expect(dadsTurn).toBeVisible();
        await button("Pass the story baton").click();
        await expect(raniasTurn).toBeVisible();
        await button("Adult checkpoint").click();
        await expectScene(8);

        const storyScene = navigation.getByRole("button", { name: "Story room", exact: true });
        await expect(storyScene).toBeHidden();
        await scenes.press("Enter");
        await expect(storyScene).toBeVisible();
        await storyScene.click();
        await expectScene(7);
        await expect(raniasTurn).toBeVisible();
        await button("Pass the story baton").click();
        await expect(dadsTurn).toBeVisible();
        await button("Adult checkpoint").click();
        await expectScene(8);
        await button("Pause and save").click();
        await expectScene(9);
        await expect(next).toBeDisabled();
        await expect(back).toBeEnabled();

        await button("Watch sample").click();
        const sampleHeading = page.getByRole("heading", { name: "The missing map", exact: true });
        const sampleOpening = page.getByText(
          /Rania and the rocket rabbit found a starlit cloud castle.*silver footprints vanished behind a cloud/,
        );
        await expect(sampleHeading).toBeVisible();
        await expect(page.getByText("Page 1 of 3", { exact: true })).toBeVisible();
        await expect(sampleOpening).toBeVisible();
        await expect(button("Previous page")).toBeDisabled();
        await button("Next page").click();
        await expect(page.getByText("Page 2 of 3", { exact: true })).toBeVisible();
        await expect(
          page.getByText(/The rocket blinked twice, and a little light below blinked back\./),
        ).toBeVisible();
        await button("Next page").click();
        await expect(page.getByText("Page 3 of 3", { exact: true })).toBeVisible();
        await expect(page.getByText(/The missing map was waiting inside\./)).toBeVisible();
        await expect(button("Next page")).toBeDisabled();
        await button("Previous page").click();
        await expect(page.getByText("Page 2 of 3", { exact: true })).toBeVisible();
        await button("Close sample").click();
        await expect(page.getByText("Page 2 of 3", { exact: true })).toBeHidden();
        await expectScene(9);
        await expect(button("Watch sample")).toBeFocused();

        await button("Remove sample").click();
        await expect(page.getByRole("heading", { level: 1, name: "Sample removed" })).toBeVisible();
        await expect(button("Watch sample")).toBeHidden();
        await button("Restore sample").click();
        await expectScene(9);
        await button("Watch sample").click();
        await expect(page.getByText("Page 1 of 3", { exact: true })).toBeVisible();
        await expect(sampleHeading).toBeVisible();
        await expect(sampleOpening).toBeVisible();
        await button("Close sample").click();
        await button("Continue story").click();
        await expectScene(7);
        await expect(page.getByText("Continuing the sample chapter.")).toBeVisible();
        await expect(dadsTurn).toBeVisible();
        expect(unexpectedTraffic).toEqual([]);
      });
    });
  }
});
