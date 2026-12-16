import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type * as Backend from "./backend";
import { turnSecret } from "./turn-worker";

const localRequire = createRequire(__filename);
const web = resolve(__dirname, "../../..");
const root = resolve(web, "../..");
const backendFile = join(__dirname, "backend.ts");
export const compositionSecret = "paired-chapter-composition-fixture-key";
export const purgeSecret = "paired-chapter-purge-fixture-key";
const constants = {
  APP_ENV: "test",
  NODE_ENV: "test",
  AI_MODE: "mock",
  CHAPTER_TURN_PROCESSING: "synthetic",
  VPC_PROVIDER: "mock",
  NEXT_PUBLIC_CONVEX_URL: "https://paired-fixture.convex.cloud",
  CONVEX_SITE_URL: "http://127.0.0.1:3211",
  CLERK_JWT_ISSUER_DOMAIN: "https://synthetic.example",
  CLERK_SECRET_KEY: "paired-fixture-key",
  STORYTIME_WEB_ORIGINS: "https://paired-chapter.test",
  REPLAY_GATEWAY_KEY: "paired-chapter-replay-gateway-fixture-key",
  STORYTIME_REAUTH_SECRET: "paired-chapter-synthetic-proof-key",
  STORYTIME_CONSENT_NOTICE_VERSION: "notice-call",
  STORYTIME_CONSENT_TERMS_VERSION: "terms-call",
  STORYTIME_CONSENT_PRIVACY_VERSION: "privacy-call",
  STORYTIME_RECORDING_NOTICE_VERSION: "paired-recording-notice",
  CHAPTER_COMPOSITION_WORKER_SECRET: compositionSecret,
  CHAPTER_PURGE_WORKER_SECRET: purgeSecret,
  CHAPTER_TURN_WORKER_SECRET: turnSecret,
  FFMPEG_PATH: process.env.FFMPEG_PATH,
  FFPROBE_PATH: process.env.FFPROBE_PATH,
};

type ResolveArgs = { path: string; importer: string };
type Builder = {
  onResolve(
    options: { filter: RegExp },
    resolve: (args: ResolveArgs) => { path: string; namespace?: string } | undefined,
  ): void;
  onLoad(
    options: { filter: RegExp; namespace: string },
    load: (args: ResolveArgs) => { contents: string; resolveDir?: string },
  ): void;
};

export async function bundle(privateRoot: string, illustrationStoreId: string) {
  // Vitest already installs Vite and Vite installs esbuild. Resolve in dependency order so
  // a frozen pnpm install with isolated dependency links can run the browser fixture.
  const vitest = createRequire(localRequire.resolve("vitest/package.json"));
  const vite = createRequire(vitest.resolve("vite/package.json"));
  const { build } = vite("esbuild");
  const directory = await mkdtemp(join(tmpdir(), "storytime-paired-bundle-"));
  try {
    const browserFile = join(directory, "paired.js");
    const serverFile = join(directory, "paired.cjs");
    const actionsSource = await Promise.all(
      ["calls", "library"].map((area) =>
        readFile(join(web, "app/app", area, "actions.ts"), "utf8"),
      ),
    );
    const actionNames = Array.from(
      actionsSource.join("\n").matchAll(/^export async function (\w+)\(/gm),
      ([, name]) => name,
    );

    const builds = await Promise.allSettled([
      build({
        bundle: true,
        entryPoints: [join(__dirname, "browser.tsx")],
        outfile: browserFile,
        platform: "browser",
        loader: { ".svg": "dataurl" },
        jsx: "automatic",
        plugins: [
          {
            name: "paired-browser-boundaries",
            setup(builder: Builder) {
              builder.onResolve({ filter: /^\/storytime\/.*\.svg$/ }, ({ path }) => ({
                path: join(web, "public", path),
              }));
              builder.onResolve({ filter: /^\.{1,2}\/.*actions$/ }, (args) =>
                /[\\/]app[\\/]app[\\/]/.test(args.importer)
                  ? { path: "actions", namespace: "paired" }
                  : undefined,
              );
              builder.onResolve({ filter: /^\.\/livekit$/ }, () => ({
                path: join(__dirname, "media.ts"),
              }));
              builder.onResolve(
                {
                  filter:
                    /^(?:@clerk\/nextjs(?:\/errors)?|next\/(?:link|navigation)|\.\/safety-action)$/,
                },
                ({ path }) => ({
                  path,
                  namespace: "paired",
                }),
              );
              builder.onLoad({ filter: /.*/, namespace: "paired" }, ({ path }) => {
                const stubs: Record<string, string> = {
                  "@clerk/nextjs": `export const useAuth = () => ({
                  isLoaded: true, isSignedIn: true, sessionId: document.body.dataset.session
                });
                export const useClerk = () => ({ session: { id: document.body.dataset.session } });
                export const useReverification = (action) => action;`,
                  "@clerk/nextjs/errors":
                    "export const isReverificationCancelledError = () => false;",
                  "next/link": `import { createElement } from "react";
                  export default ({ prefetch, ...props }) => createElement("a", props);`,
                  "next/navigation": `export const usePathname = () => location.pathname;
                  export const useRouter = () => ({ push: (href) => location.assign(href) });`,
                  "./safety-action":
                    "export const requestWebChildSafetyStop = () => { throw Error('Unexpected safety stop'); };",
                  actions: actionNames
                    .map(
                      (name) => `export async function ${name}(...args) {
                  const response = await fetch("/fixture/action/${name}", {
                    method: "POST", body: JSON.stringify(args)
                  });
                  if (!response.ok) throw new Error("Synthetic action reply unavailable");
                  return response.json();
                }`,
                    )
                    .join("\n"),
                };
                return { contents: stubs[path], resolveDir: web };
              });
            },
          },
        ],
      }),
      build({
        bundle: true,
        entryPoints: [backendFile],
        outfile: serverFile,
        platform: "node",
        nodePaths: [join(web, "node_modules")],
        inject: [backendFile],
        define: {
          "Date.now": "fixedNow",
          "process.env": JSON.stringify({
            ...constants,
            STORYTIME_REPLAY_ROOT: privateRoot,
            STORYTIME_SYNTHETIC_LOCAL_ILLUSTRATION_STORE: illustrationStoreId,
          }),
        },
        plugins: [
          {
            name: "paired-node-boundaries",
            setup(builder: Builder) {
              builder.onResolve(
                {
                  filter:
                    /_generated\/(?:server|api)$|^@clerk\/nextjs\/server$|reverification\/issuer$/,
                },
                ({ path }) => ({
                  path,
                  namespace: "paired",
                }),
              );
              builder.onLoad({ filter: /.*/, namespace: "paired" }, ({ path }) => {
                if (path.endsWith("_generated/server")) {
                  return {
                    contents: `export {
                    actionGeneric as action, internalActionGeneric as internalAction,
                    queryGeneric as query, internalQueryGeneric as internalQuery,
                    mutationGeneric as mutation, internalMutationGeneric as internalMutation,
                    httpActionGeneric as httpAction
                  } from "convex/server";`,
                    resolveDir: root,
                  };
                }
                if (path.endsWith("_generated/api")) {
                  return {
                    contents: 'export { anyApi as api, anyApi as internal } from "convex/server";',
                    resolveDir: root,
                  };
                }
                if (path === "@clerk/nextjs/server") {
                  return {
                    contents: `export { auth, clerkClient, verifyToken } from ${JSON.stringify(backendFile)};
                  export const reverificationError = () => ({});`,
                    resolveDir: __dirname,
                  };
                }
                return {
                  contents: `export { checkWebActionFreshness, issueWebActionAuthorization } from ${JSON.stringify(backendFile)};`,
                  resolveDir: __dirname,
                };
              });
            },
          },
        ],
      }),
    ]);

    for (const result of builds) {
      if (result.status === "rejected") throw result.reason;
    }
    const [script, css] = await Promise.all([
      readFile(browserFile, "utf8"),
      readFile(join(directory, "paired.css"), "utf8"),
    ]);
    const backend: typeof Backend = localRequire(serverFile);
    return { script, css, backend };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
