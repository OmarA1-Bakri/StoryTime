import type { useAuth } from "@clerk/expo";
import { useLayoutEffect, useState, type ReactNode } from "react";
import { AppState, Image, Platform, StyleSheet, View } from "react-native";
import type { ChapterTurnView } from "../../lib/chapterTurns";
import { Text } from "../ui/Text";
import { ChapterTurnIllustration } from "./ChapterTurnIllustration";

type IllustrationBridge = {
  fetchIllustration(
    id: string,
    url: string,
    authorization: string,
    callId: string,
    participantSid: string,
    sceneVersion: string,
  ): Promise<string | null>;
  cancel(id: string): void;
};
type AdultAuth = Pick<ReturnType<typeof useAuth>, "sessionId" | "userId" | "getToken">;
type Scene = NonNullable<ChapterTurnView["scene"]>;
const maxImageBytes = 4 * 1024 * 1024;
let requestSequence = 0;

export function PrivateChapterIllustration({
  view,
  participantSid,
  auth,
  children,
}: {
  view: ChapterTurnView;
  participantSid: string;
  auth: AdultAuth;
  children: ReactNode;
}) {
  const scene = view.scene;
  const url = illustrationEndpoint(process.env.EXPO_PUBLIC_STORYTIME_API_URL);
  if (
    !url ||
    !auth.sessionId ||
    !auth.userId ||
    !scene ||
    scene.fallback ||
    view.phase === "locked"
  ) {
    return (
      <>
        <ChapterTurnIllustration art={scene?.art ?? "garden"} />
        {children}
        <SampleLabel fallback={scene?.fallback} />
      </>
    );
  }

  // A scope change removes the old image in the same render, before the next request starts.
  return (
    <CurrentIllustration
      key={JSON.stringify([
        url,
        auth.userId,
        auth.sessionId,
        view.callId,
        participantSid,
        view.role,
        view.authorityRevision,
        scene.version,
      ])}
      url={url}
      getToken={auth.getToken}
      callId={view.callId}
      participantSid={participantSid}
      scene={scene}
    >
      {children}
    </CurrentIllustration>
  );
}

function CurrentIllustration({
  url,
  getToken,
  callId,
  participantSid,
  scene: { art, version: sceneVersion },
  children,
}: {
  url: string;
  getToken: AdultAuth["getToken"];
  callId: string;
  participantSid: string;
  scene: Scene;
  children: ReactNode;
}) {
  const [image, setImage] = useState<{ id: string; uri: string; decoded: boolean } | null>(null);

  useLayoutEffect(() => {
    let active: { id: string; bridge?: IllustrationBridge } | null = null;
    let foreground = false;

    function stop() {
      const request = active;
      active = null;
      request?.bridge?.cancel(request.id);
    }

    function deactivate() {
      foreground = false;
      stop();
      setImage(null);
    }

    function activate() {
      if (foreground || AppState.currentState !== "active") return;
      foreground = true;
      setImage(null);
      const request: NonNullable<typeof active> = { id: `illustration_${++requestSequence}` };
      active = request;

      async function load() {
        const { requireOptionalNativeModule } = await import("expo");
        if (active !== request) return;
        const bridge = requireOptionalNativeModule<IllustrationBridge>("StoryTimeThumbnail");
        if (
          typeof bridge?.fetchIllustration !== "function" ||
          typeof bridge.cancel !== "function"
        ) {
          return;
        }
        const token = await getToken({ skipCache: true });
        if (active !== request || !token || !/^[A-Za-z0-9_.-]{1,8192}$/.test(token)) return;
        request.bridge = bridge;
        const raw = await bridge.fetchIllustration(
          request.id,
          url,
          `Bearer ${token}`,
          callId,
          participantSid,
          String(sceneVersion),
        );
        request.bridge = undefined;
        if (active !== request || AppState.currentState !== "active") return;
        const uri = webpDataUri(raw);
        if (uri) setImage({ id: request.id, uri, decoded: false });
      }

      void load().catch(() => {
        // The catalogue remains visible through token, transport and decoding failures.
      });
    }

    const appState = AppState.addEventListener("change", (next) => {
      if (next === "active") activate();
      else deactivate();
    });
    const blur = Platform.OS === "android" ? AppState.addEventListener("blur", deactivate) : null;
    const focus = Platform.OS === "android" ? AppState.addEventListener("focus", activate) : null;
    activate();

    return () => {
      stop();
      appState.remove();
      blur?.remove();
      focus?.remove();
    };
  }, [callId, getToken, participantSid, sceneVersion, url]);

  return (
    <>
      <View style={styles.frame}>
        {image?.decoded ? null : <ChapterTurnIllustration art={art} />}
        {image ? (
          <Image
            key={image.id}
            accessible={false}
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            source={{ uri: image.uri, cache: "reload" }}
            resizeMode="cover"
            fadeDuration={0}
            style={[StyleSheet.absoluteFill, !image.decoded && styles.hidden]}
            onLoad={() =>
              setImage((current) =>
                current?.id === image.id ? { ...current, decoded: true } : current,
              )
            }
            onError={() => setImage((current) => (current?.id === image.id ? null : current))}
          />
        ) : null}
      </View>
      {children}
      {image?.decoded ? null : <SampleLabel />}
    </>
  );
}

function SampleLabel({ fallback }: { fallback?: boolean }) {
  return (
    <Text variant="label">
      {fallback ? "Fallback sample illustration" : "Sample illustrations for this test chapter"}
    </Text>
  );
}

function illustrationEndpoint(config: string | undefined) {
  if (!config || !/^https:\/\/[^/?#\\\s]+\/?$/.test(config)) return null;
  try {
    const url = new URL(config);
    return url.username || url.password ? null : `${url.origin}/api/chapter-illustration`;
  } catch {
    return null;
  }
}

function webpDataUri(raw: unknown) {
  if (
    typeof raw !== "string" ||
    raw.length > Math.ceil(maxImageBytes / 3) * 4 ||
    raw.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(raw)
  ) {
    return null;
  }
  const padding = raw.endsWith("==") ? 2 : raw.endsWith("=") ? 1 : 0;
  return (raw.length / 4) * 3 - padding <= maxImageBytes ? `data:image/webp;base64,${raw}` : null;
}

const styles = StyleSheet.create({
  frame: { aspectRatio: 2, width: "100%", borderRadius: 18, overflow: "hidden" },
  hidden: { opacity: 0 },
});
