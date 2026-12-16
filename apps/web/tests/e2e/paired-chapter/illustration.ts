import { expect, type Page, type Response, type Route } from "@playwright/test";
import type { BrowserRole, createBackend } from "./backend";

type Backend = ReturnType<typeof createBackend>;
const illustrationPath = "/api/chapter-illustration";

type IllustrationPage = {
  on(event: "response", listener: (response: Response) => void): void;
  off(event: "response", listener: (response: Response) => void): void;
};

export async function observeIllustrations(
  pages: readonly IllustrationPage[],
  sceneVersion: number,
  processTurn: () => Promise<void>,
  refresh: () => Promise<void>,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const unsubscribe: (() => void)[] = [];
  const matches = (response: Response) => {
    const request = response.request();
    return (
      new URL(response.url()).pathname === illustrationPath &&
      request.method() === "POST" &&
      request.postDataJSON()?.sceneVersion === sceneVersion
    );
  };

  try {
    // Browser polling can observe a committed scene before the worker finishes settling it.
    const responses = pages.map(
      (page) =>
        new Promise<Response>((resolve) => {
          const listener = (response: Response) => {
            if (matches(response)) resolve(response);
          };
          page.on("response", listener);
          unsubscribe.push(() => page.off("response", listener));
        }),
    );
    await processTurn();

    const timeoutMs = 5_000;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new Error(
              `Illustration scene ${sceneVersion} did not respond on both browsers within ${timeoutMs}ms`,
            ),
          ),
        timeoutMs,
      );
    });
    const [replies] = await Promise.all([
      Promise.race([Promise.all(responses), deadline]),
      refresh(),
    ]);
    return replies;
  } finally {
    clearTimeout(timer);
    for (const detach of unsubscribe) detach();
  }
}

export async function routeIllustration(route: Route, backend: Backend, role: BrowserRole) {
  const request = route.request();
  if (new URL(request.url()).pathname !== illustrationPath) return false;
  expect(request.method()).toBe("POST");

  const body = request.postDataBuffer();
  const input = request.postDataJSON() as { sceneVersion?: unknown } | null;
  const { callId } = backend.binding();
  const chapterId = backend.row("chapters")._id;
  const scene = backend.db.tables.chapterTurnScenes?.find(
    (row) => row.chapterId === chapterId && row.version === input?.sceneVersion,
  );
  expect(scene).toMatchObject({ source: "reviewed_sample", fallback: false });
  if (typeof scene?.version !== "number") throw new Error("Missing saved illustration scene");
  const joined = backend.chapterJoins.find((join) => join.role === role);
  if (!joined) throw new Error("Missing illustration participant");
  expect(input).toEqual({
    callId,
    participantSid: joined.participantSid,
    sceneVersion: scene.version,
  });

  const response = await backend.illustration(
    role,
    new Request(request.url(), {
      method: request.method(),
      headers: await request.allHeaders(),
      body: body ? Uint8Array.from(body) : undefined,
    }),
  );
  const bytes = Buffer.from(await response.arrayBuffer());
  if (response.status === 403) {
    expect(bytes).toHaveLength(0);
    expect(response.headers.get("content-type")).toBeNull();
  }
  expect(response.headers.get("location")).toBeNull();
  expect(response.headers.get("cache-control")).toBe("private, no-store, no-transform");
  await route.fulfill({
    status: response.status,
    headers: Object.fromEntries(response.headers),
    body: bytes,
  });
  return true;
}

export async function decodedIllustration(page: Page) {
  const image = page.locator("img.calls-turn-private-art");
  await expect(image).toBeVisible();
  await expect(image).toHaveAttribute("src", /^blob:/);
  return image.evaluate(async (img: HTMLImageElement) => {
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = 16;
    canvas.height = 12;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Canvas is unavailable");
    context.drawImage(img, 0, 0, canvas.width, canvas.height);
    const bytes = await (await fetch(img.currentSrc)).arrayBuffer();
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    return {
      byteLength: bytes.byteLength,
      sha256: Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(
        "",
      ),
      width: img.naturalWidth,
      height: img.naturalHeight,
      pixels: Array.from(context.getImageData(0, 0, canvas.width, canvas.height).data),
    };
  });
}

export function fetchIllustration(
  page: Page,
  input: { callId: string; participantSid: string; sceneVersion: number },
) {
  return page.evaluate(async (command) => {
    const response = await fetch("/api/chapter-illustration", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(command),
      cache: "no-store",
      redirect: "manual",
    });
    return {
      status: response.status,
      bytes: (await response.arrayBuffer()).byteLength,
      location: response.headers.get("location"),
    };
  }, input);
}
