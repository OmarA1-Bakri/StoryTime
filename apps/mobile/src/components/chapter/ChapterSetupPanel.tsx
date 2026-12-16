import { useContext, type ContextType } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import Svg, { Circle, Ellipse, G, Path, Rect } from "react-native-svg";
import {
  chapterSetupCanChoose,
  chapterSetupCanLock,
  chapterSetupCategoryLabels,
  chapterSetupCategoryOrder,
  chapterSetupCategoryPrompts,
  chapterSetupChoice,
  type ChapterSetupCategory,
  type ChapterSetupChoice,
  type ChapterSetupCoordinator,
  type ChapterSetupRole,
  type ChapterSetupState,
  type ChapterSetupView,
} from "../../lib/chapterSetup";
import type { CallId } from "../../lib/foregroundCalls";
import { Button } from "../ui/Button";
import { Text } from "../ui/Text";
import { PaletteContext } from "../ui/theme";
import { ChapterTurnsPanel } from "./ChapterTurnsPanel";
import { useChapterSetup } from "./useChapterSetup";

type Palette = ContextType<typeof PaletteContext>;

/**
 * The two grown-ups choose five approved story ingredients after all four chapter streams are
 * confirmed. The child chooses first, the roles alternate, and the remote adult locks the story.
 * Every option, turn and recorded choice comes from the server projection; this screen has no free
 * text field and never captures or sends a setup turn to an AI. The active chapter keeps its
 * recording status and stop/help controls below this panel.
 */
export function ChapterSetupPanel({
  account,
  callId,
  participantSid,
  role,
  expectedAuthorityRevision,
  enabled,
  foreground,
}: {
  account: string | null;
  callId: CallId;
  participantSid: string;
  role: ChapterSetupRole;
  expectedAuthorityRevision: number;
  /** True only for the current connection with four provider-confirmed streams. */
  enabled: boolean;
  foreground: boolean;
}) {
  const palette = useContext(PaletteContext);
  const { coordinator, state } = useChapterSetup({
    account,
    callId,
    participantSid,
    role,
    expectedAuthorityRevision,
    enabled,
    foreground,
  });
  const view =
    state.access.kind === "available" &&
    state.access.view.callId === callId &&
    state.access.view.role === role &&
    state.access.view.authorityRevision === expectedAuthorityRevision &&
    state.participantSid === participantSid
      ? state.access.view
      : null;

  if (enabled && foreground && account !== null && state.fresh && view?.phase === "locked") {
    return (
      <View style={styles.locked}>
        <ChapterTurnsPanel
          key={JSON.stringify([account, callId, participantSid, role, expectedAuthorityRevision])}
          callId={callId}
          participantSid={participantSid}
          role={role}
          authorityRevision={expectedAuthorityRevision}
          lockedChapterVersion={view.chapterVersion}
        />
        <View
          style={[styles.panel, { backgroundColor: palette.surface, borderColor: palette.border }]}
        >
          <Text variant="label" accessibilityRole="header">
            Story locked
          </Text>
          <StorySoFar view={view} />
        </View>
      </View>
    );
  }

  return (
    <View
      style={[styles.panel, { backgroundColor: palette.surface, borderColor: palette.border }]}
      accessibilityLabel="Story choices for this chapter"
    >
      <StorySky />
      <Text variant="label" accessibilityRole="header">
        Story choices
      </Text>
      {!enabled || !foreground || account === null ? (
        <GateCopy enabled={enabled} foreground={foreground} account={account} />
      ) : (
        <SetupBody
          coordinator={coordinator}
          state={state}
          view={view}
          role={role}
          palette={palette}
        />
      )}
    </View>
  );
}

function GateCopy({
  enabled,
  foreground,
  account,
}: {
  enabled: boolean;
  foreground: boolean;
  account: string | null;
}) {
  if (!foreground) {
    return (
      <Text accessibilityLiveRegion="polite">
        Story choices are paused while StoryTime is in the background. Camera and microphone stay
        off until this phone returns.
      </Text>
    );
  }
  if (account === null) {
    return <Text accessibilityLiveRegion="polite">Sign in again to see this chapter's story.</Text>;
  }
  if (!enabled) {
    return (
      <Text accessibilityLiveRegion="polite">
        Story choices unlock when this phone is in the chapter and all four audio and video streams
        are confirmed.
      </Text>
    );
  }
  return null;
}

function SetupBody({
  coordinator,
  state,
  view,
  role,
  palette,
}: {
  coordinator: ChapterSetupCoordinator;
  state: ChapterSetupState;
  view: ChapterSetupView | null;
  role: ChapterSetupRole;
  palette: Palette;
}) {
  const retry = (
    <Button tone="secondary" onPress={() => void coordinator.refresh()}>
      Check story choices again
    </Button>
  );
  const notice = state.notice !== null && !(view !== null && !state.fresh) ? state.notice : null;
  const fresh = state.fresh && view !== null;
  const continuation =
    fresh && state.failure === null && state.expiresAt !== null && Date.now() < state.expiresAt
      ? view.continuation
      : undefined;

  return (
    <>
      {state.access.kind === "idle" || state.access.kind === "loading" ? (
        <Text accessibilityLiveRegion="polite">Checking story choices…</Text>
      ) : null}

      {state.access.kind === "unavailable" ? (
        <>
          <Text accessibilityLiveRegion="polite">
            There are no story choices available for this connection. Rejoin the chapter and check
            again.
          </Text>
          {retry}
        </>
      ) : null}

      {state.access.kind === "denied" ? (
        <>
          <Text accessibilityLiveRegion="assertive">{state.access.message}</Text>
          {retry}
        </>
      ) : null}

      {state.access.kind === "error" ? (
        <>
          <Text accessibilityLiveRegion="assertive">{state.access.message}</Text>
          {retry}
        </>
      ) : null}

      {view?.phase === "locked" && !fresh ? (
        <>
          <Text accessibilityLiveRegion="polite">Checking the locked story again…</Text>
          {retry}
        </>
      ) : view ? (
        <>
          {!fresh ? (
            <>
              <Text accessibilityLiveRegion="polite">
                The latest choices need a fresh check before anyone can choose.
              </Text>
              {retry}
            </>
          ) : null}

          {state.pending === "choose" ? (
            <Text accessibilityLiveRegion="polite">Saving your choice…</Text>
          ) : null}

          {notice ? (
            <Text
              accessibilityLiveRegion={notice.kind === "error" ? "assertive" : "polite"}
              style={{ color: notice.kind === "error" ? palette.danger : palette.textMuted }}
            >
              {notice.message}
            </Text>
          ) : null}

          {view.phase === "confirming" ? (
            <ConfirmStory coordinator={coordinator} state={state} role={role} />
          ) : null}

          {view.phase === "choosing" ? (
            <ChoosingStory
              coordinator={coordinator}
              state={state}
              view={view}
              role={role}
              palette={palette}
            />
          ) : null}

          {continuation ? (
            <View
              style={[
                styles.recap,
                { backgroundColor: palette.background, borderColor: palette.border },
              ]}
            >
              <Text variant="label" accessibilityRole="header">
                {`Chapter ${continuation.chapterNumber}`}
              </Text>
              <Text variant="label">{`Previously in ${continuation.title}`}</Text>
              <Text>{continuation.summary}</Text>
            </View>
          ) : null}

          <StorySoFar view={view} />
        </>
      ) : null}

      <Text style={{ color: palette.textMuted }}>
        Five approved choices. No free text, no chat, and no AI is used in this step.
      </Text>
    </>
  );
}

function ChoosingStory({
  coordinator,
  state,
  view,
  role,
  palette,
}: {
  coordinator: ChapterSetupCoordinator;
  state: ChapterSetupState;
  view: ChapterSetupView;
  role: ChapterSetupRole;
  palette: Palette;
}) {
  const category = view.category;
  const mine = view.actor === role;
  const turn = mine
    ? "Your turn"
    : view.actor === "child"
      ? "The child is choosing now"
      : "The other grown-up is choosing now";
  const canChoose = chapterSetupCanChoose(state);
  return (
    <>
      <View style={styles.progressRow}>
        <Text
          variant="label"
          accessibilityLiveRegion="polite"
        >{`Choice ${view.choices.length + 1} of 5`}</Text>
        <View
          style={styles.dots}
          accessible={false}
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
        >
          {chapterSetupCategoryOrder.map((item, index) => (
            <View
              key={item}
              style={[
                styles.dot,
                {
                  backgroundColor:
                    index < view.choices.length
                      ? palette.accent
                      : index === view.choices.length
                        ? palette.focus
                        : palette.disabledSurface,
                  borderColor: palette.border,
                },
              ]}
            />
          ))}
        </View>
      </View>

      {category ? (
        <>
          <View style={styles.promptRow}>
            <CategoryArt category={category} />
            <View style={styles.promptCopy}>
              <Text variant="label" style={{ color: palette.textMuted }}>
                {chapterSetupCategoryLabels[category]}
              </Text>
              <Text
                variant="title"
                style={[styles.prompt, { color: palette.text }]}
                accessibilityLiveRegion="polite"
              >
                {chapterSetupCategoryPrompts[category]}
              </Text>
            </View>
          </View>
          <Text accessibilityLiveRegion="polite" style={{ color: palette.text }}>
            {`${turn}. The child chooses first, then you take turns.`}
          </Text>

          {view.options.length === 0 ? (
            <Text accessibilityLiveRegion="polite">
              Waiting for StoryTime to add the approved choices for this step.
            </Text>
          ) : (
            <View
              style={styles.options}
              accessibilityRole="radiogroup"
              accessibilityLabel={chapterSetupCategoryPrompts[category]}
            >
              {view.options.map((option) => (
                <Pressable
                  key={option.id}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: false, disabled: !canChoose }}
                  accessibilityLabel={option.label}
                  accessibilityHint={
                    canChoose
                      ? "Saves this choice for the story."
                      : mine
                        ? "This choice is not available right now."
                        : "Waiting for the other person to choose."
                  }
                  disabled={!canChoose}
                  onPress={() => void coordinator.choose(option.id)}
                  style={({ pressed }) => [
                    styles.option,
                    {
                      backgroundColor: palette.background,
                      borderColor: pressed && canChoose ? palette.accent : palette.border,
                    },
                    !canChoose && styles.optionDisabled,
                  ]}
                >
                  <CategoryArt category={category} size={44} />
                  <View style={styles.optionCopy}>
                    <Text variant="label" style={{ color: palette.text }}>
                      {option.label}
                    </Text>
                    <Text style={{ color: palette.textMuted }}>
                      {canChoose ? "Choose this" : mine ? "Not available yet" : "Waiting"}
                    </Text>
                  </View>
                  <Text
                    style={[styles.optionMark, { color: palette.accent }]}
                    accessibilityElementsHidden
                    importantForAccessibility="no-hide-descendants"
                  >
                    {mine ? "›" : "·"}
                  </Text>
                </Pressable>
              ))}
            </View>
          )}
        </>
      ) : null}
    </>
  );
}

function ConfirmStory({
  coordinator,
  state,
  role,
}: {
  coordinator: ChapterSetupCoordinator;
  state: ChapterSetupState;
  role: ChapterSetupRole;
}) {
  const canLock = chapterSetupCanLock(state);
  return (
    <>
      <Text variant="title" style={styles.phaseTitle} accessibilityLiveRegion="polite">
        All five choices are in
      </Text>
      {role === "remote" ? (
        <>
          <Text>
            Read the story so far together. Lock it in when you are both ready. You will hold the
            first storytelling turn.
          </Text>
          <Button
            loading={state.pending === "lock"}
            loadingLabel="Locking in the story…"
            disabled={!canLock && state.pending !== "lock"}
            onPress={() => void coordinator.lock()}
          >
            Lock in this story
          </Button>
          {!canLock && state.pending !== "lock" ? (
            <Text accessibilityLiveRegion="polite">
              The lock needs a fresh check. Check the story choices again.
            </Text>
          ) : null}
        </>
      ) : (
        <Text accessibilityLiveRegion="polite">
          The other grown-up can lock in the story when you are both ready. The first storytelling
          turn goes to the other grown-up.
        </Text>
      )}
      <Text style={styles.muted}>
        The grown-up on the other side locks the story. The child's choices are kept exactly as
        chosen.
      </Text>
    </>
  );
}

function StorySoFar({ view }: { view: ChapterSetupView }) {
  return (
    <View style={styles.summary} accessibilityLabel="Story choices so far">
      <Text variant="label" accessibilityRole="header">
        Your story so far
      </Text>
      {chapterSetupCategoryOrder.map((category) => {
        const choice = chapterSetupChoice(view, category);
        return (
          <View key={category} style={styles.summaryRow}>
            <Text variant="label" style={styles.summaryCategory}>
              {chapterSetupCategoryLabels[category]}
            </Text>
            <View style={styles.summaryValue}>
              <Text
                accessibilityLiveRegion={choice ? "polite" : undefined}
                style={choice ? undefined : styles.muted}
              >
                {choice ? choice.label : "Waiting for this choice"}
              </Text>
              {choice ? <Text style={styles.muted}>{attribution(choice, view.role)}</Text> : null}
            </View>
          </View>
        );
      })}
    </View>
  );
}

function attribution(choice: ChapterSetupChoice, role: ChapterSetupRole): string {
  if (choice.role === role) return "Your choice";
  return choice.role === "child" ? "Chosen by the child" : "Chosen by the other grown-up";
}

/* -------------------------------------------------------------------------------------------------
 * Decorative art. The illustrations are hidden from assistive technology; every meaning is already
 * in text above. No external images, URIs or network requests are used.
 * ---------------------------------------------------------------------------------------------- */

const art = {
  night: "#2A2755",
  deep: "#191833",
  hill: "#3E3A78",
  hillFront: "#5745D7",
  moon: "#FFCF41",
  star: "#FFF2B2",
  peach: "#FFB59E",
  mint: "#8FE3C0",
  sky: "#7ED0F5",
  lavender: "#B8ADFF",
  rose: "#FF8FA3",
  paper: "#FFF8E8",
  ink: "#222459",
} as const;

function StorySky() {
  return (
    <View
      accessible={false}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={styles.sky}
    >
      <Svg width="100%" height={126} viewBox="0 0 360 126" preserveAspectRatio="xMidYMid slice">
        <Rect width={360} height={126} fill={art.night} />
        <Circle cx={298} cy={30} r={18} fill={art.moon} />
        <Circle cx={306} cy={24} r={16} fill={art.night} />
        <Circle cx={28} cy={22} r={2.2} fill={art.star} />
        <Circle cx={70} cy={44} r={1.7} fill={art.star} />
        <Circle cx={140} cy={18} r={2.4} fill={art.star} />
        <Circle cx={212} cy={38} r={1.8} fill={art.star} />
        <Circle cx={332} cy={62} r={2.2} fill={art.star} />
        <Path d="M0 92 Q54 58 112 88 T232 84 T360 94 L360 126 L0 126Z" fill={art.hill} />
        <Path d="M0 108 Q64 82 132 104 T268 100 T360 110 L360 126 L0 126Z" fill={art.hillFront} />
        <G transform="translate(52 38) rotate(16)">
          <Path d="M0 26 C0 8 12 0 26 0 C40 0 52 8 52 26 L44 40 L8 40Z" fill={art.paper} />
          <Path d="M8 40 L44 40 L38 52 L14 52Z" fill={art.peach} />
          <Circle cx={26} cy={22} r={8} fill={art.sky} />
          <Circle cx={26} cy={22} r={4} fill={art.night} />
          <Path d="M8 46 L2 62 L16 54Z" fill={art.moon} />
          <Path d="M44 46 L50 62 L36 54Z" fill={art.moon} />
        </G>
        <G transform="translate(236 76)">
          <Ellipse cx={20} cy={26} rx={22} ry={10} fill={art.deep} opacity={0.35} />
          <Path d="M2 20 C2 8 12 2 22 2 C34 2 42 10 42 20 L42 24 L2 24Z" fill={art.lavender} />
          <Path d="M2 18 L-4 8 L8 12Z" fill={art.lavender} />
          <Path d="M42 18 L48 8 L36 12Z" fill={art.lavender} />
          <Circle cx={14} cy={16} r={2} fill={art.ink} />
          <Circle cx={30} cy={16} r={2} fill={art.ink} />
          <Path d="M20 20 Q22 22 24 20" stroke={art.ink} strokeWidth={1.4} fill="none" />
        </G>
      </Svg>
    </View>
  );
}

function CategoryArt({ category, size = 58 }: { category: ChapterSetupCategory; size?: number }) {
  return (
    <View
      accessible={false}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[styles.artBadge, { width: size, height: size }]}
    >
      <Svg width={size} height={size} viewBox="0 0 64 64">
        <Rect width={64} height={64} rx={18} fill={art.night} />
        {category === "character" ? <CharacterArt /> : null}
        {category === "setting" ? <SettingArt /> : null}
        {category === "problem" ? <ProblemArt /> : null}
        {category === "tone" ? <ToneArt /> : null}
        {category === "visualFormat" ? <FormatArt /> : null}
      </Svg>
    </View>
  );
}

function CharacterArt() {
  return (
    <G>
      <Circle cx={32} cy={36} r={17} fill={art.peach} />
      <Path d="M19 24 L16 10 L29 19Z" fill={art.peach} />
      <Path d="M45 24 L48 10 L35 19Z" fill={art.peach} />
      <Circle cx={26} cy={34} r={2.4} fill={art.ink} />
      <Circle cx={38} cy={34} r={2.4} fill={art.ink} />
      <Path d="M27 42 Q32 46 37 42" stroke={art.ink} strokeWidth={2} fill="none" />
      <Circle cx={32} cy={13} r={3.2} fill={art.moon} />
      <Circle cx={52} cy={24} r={1.7} fill={art.star} />
    </G>
  );
}

function SettingArt() {
  return (
    <G>
      <Circle cx={45} cy={20} r={10} fill={art.moon} />
      <Circle cx={49} cy={17} r={9} fill={art.night} />
      <Path d="M0 44 Q16 28 32 42 T64 40 L64 64 L0 64Z" fill={art.hill} />
      <Path d="M0 52 Q20 40 38 52 T64 50 L64 64 L0 64Z" fill={art.mint} />
      <Circle cx={17} cy={44} r={2.4} fill={art.rose} />
      <Path d="M17 46 L17 54" stroke={art.mint} strokeWidth={2} />
      <Circle cx={9} cy={16} r={1.6} fill={art.star} />
    </G>
  );
}

function ProblemArt() {
  return (
    <G>
      <Path
        d="M16 38 C8 38 6 29 13 26 C13 16 26 12 32 20 C40 12 53 18 51 28 C58 31 56 40 48 40Z"
        fill={art.lavender}
      />
      <Path d="M31 40 L24 52 L32 50 L28 62 L42 46 L34 47Z" fill={art.moon} />
      <Circle cx={16} cy={20} r={1.5} fill={art.star} />
      <Circle cx={51} cy={16} r={1.8} fill={art.star} />
    </G>
  );
}

function ToneArt() {
  return (
    <G>
      <Path
        d="M32 52 C18 42 10 34 10 25 C10 16 18 12 25 14 C29 15 31 18 32 21 C33 18 35 15 39 14 C46 12 54 16 54 25 C54 34 46 42 32 52Z"
        fill={art.rose}
      />
      <Circle cx={22} cy={27} r={2} fill={art.paper} />
      <Circle cx={42} cy={27} r={2} fill={art.paper} />
      <Path d="M25 33 Q32 40 39 33" stroke={art.paper} strokeWidth={2.4} fill="none" />
      <Circle cx={12} cy={14} r={1.8} fill={art.star} />
      <Circle cx={53} cy={14} r={2.2} fill={art.moon} />
    </G>
  );
}

function FormatArt() {
  return (
    <G>
      <Rect x={8} y={11} width={48} height={40} rx={6} fill={art.paper} />
      <Rect x={13} y={16} width={38} height={30} rx={3} fill={art.sky} />
      <Circle cx={43} cy={24} r={5} fill={art.moon} />
      <Path d="M13 40 L25 27 L34 36 L41 30 L51 40 L51 46 L13 46Z" fill={art.mint} />
      <Path d="M8 11 L18 3 L18 11Z" fill={art.peach} />
      <Circle cx={55} cy={54} r={2} fill={art.lavender} />
    </G>
  );
}

const styles = StyleSheet.create({
  locked: { gap: 12 },
  panel: { borderWidth: 1, borderRadius: 24, padding: 14, gap: 12, overflow: "hidden" },
  sky: { borderRadius: 18, overflow: "hidden", marginHorizontal: -14, marginTop: -14 },
  progressRow: { gap: 8 },
  dots: { flexDirection: "row", gap: 6 },
  dot: { height: 8, flex: 1, borderRadius: 4, borderWidth: 1 },
  promptRow: { flexDirection: "row", gap: 12, alignItems: "center" },
  promptCopy: { flex: 1, gap: 2 },
  prompt: { fontSize: 25, lineHeight: 30 },
  artBadge: { borderRadius: 18, overflow: "hidden" },
  options: { gap: 10 },
  option: {
    minHeight: 68,
    borderWidth: 2,
    borderRadius: 20,
    padding: 10,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  optionDisabled: { opacity: 0.58 },
  optionCopy: { flex: 1, gap: 2 },
  optionMark: { fontSize: 26, fontWeight: "800", paddingHorizontal: 4 },
  phaseTitle: { fontSize: 26, lineHeight: 31 },
  muted: { fontSize: 15, lineHeight: 21 },
  recap: { borderWidth: 1, borderRadius: 16, padding: 12, gap: 4 },
  summary: { paddingTop: 4, gap: 8 },
  summaryRow: { flexDirection: "row", alignItems: "flex-start", gap: 10 },
  summaryCategory: { width: 84 },
  summaryValue: { flex: 1, gap: 1 },
});
