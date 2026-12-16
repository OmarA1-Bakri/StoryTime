import { StyleSheet, View } from "react-native";
import Svg, { Circle, Defs, Ellipse, G, LinearGradient, Path, Rect, Stop } from "react-native-svg";
import type { ChapterTurnArt } from "../../lib/chapterTurns";

const colors = {
  garden: ["#242456", "#6358A0"],
  ocean: ["#253A75", "#388D9D"],
  stars: ["#171634", "#48458F"],
} as const;

export function ChapterTurnIllustration({ art }: { art: ChapterTurnArt }) {
  const [top, bottom] = colors[art];
  return (
    <View
      accessible={false}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={styles.frame}
    >
      <Svg width="100%" height="100%" viewBox="0 0 440 220" preserveAspectRatio="xMidYMid slice">
        <Defs>
          <LinearGradient id="sky" x1="0%" y1="0%" x2="0%" y2="100%">
            <Stop offset="0" stopColor={top} />
            <Stop offset="1" stopColor={bottom} />
          </LinearGradient>
        </Defs>
        <Rect width={440} height={220} fill="url(#sky)" />
        {art === "garden" ? <MoonGarden /> : null}
        {art === "ocean" ? <PaperBoat /> : null}
        {art === "stars" ? <RingedPlanet /> : null}
      </Svg>
    </View>
  );
}

function MoonGarden() {
  return (
    <G>
      <Circle cx={310} cy={61} r={46} fill="#FFE3A3" opacity={0.16} />
      <Circle cx={310} cy={61} r={34} fill="#FFE3A3" />
      <Circle cx={296} cy={51} r={8} fill="#F6C890" opacity={0.54} />
      <Circle cx={322} cy={70} r={6} fill="#F6C890" opacity={0.68} />
      <Path d="M0 151 Q97 73 194 140 T440 131 V220 H0Z" fill="#4E6586" />
      <Path d="M0 184 Q105 102 216 161 T440 156 V220 H0Z" fill="#416F76" />
      <Path d="M0 203 Q111 152 209 173 T440 181 V220 H0Z" fill="#244D59" />
      <Path
        d="M141 220 Q240 198 237 178 Q237 162 264 156 Q231 173 260 184 Q299 200 294 220Z"
        fill="#D8A388"
      />
      <Path
        d="M0 220 Q21 151 81 135 Q81 175 55 220 M440 220 Q411 131 369 135 Q374 171 402 220"
        fill="#203C54"
      />
      <G fill="#FFB2B7">
        <Circle cx={91} cy={175} r={5} />
        <Circle cx={113} cy={190} r={7} />
        <Circle cx={351} cy={176} r={7} />
        <Circle cx={372} cy={197} r={5} />
      </G>
      <G fill="#FFF4BD">
        <Circle cx={36} cy={42} r={2} />
        <Circle cx={90} cy={81} r={3} />
        <Circle cx={157} cy={32} r={2} />
        <Circle cx={199} cy={76} r={2} />
        <Circle cx={385} cy={41} r={2} />
        <Circle cx={133} cy={144} r={2} />
        <Circle cx={391} cy={151} r={3} />
      </G>
      <Path
        d="M180 97 V113 M172 105 H188 M334 150 V164 M327 157 H341"
        stroke="#FFF4BD"
        strokeWidth={2}
        strokeLinecap="round"
      />
    </G>
  );
}

function PaperBoat() {
  return (
    <G>
      <Circle cx={103} cy={63} r={40} fill="#FFC7AE" opacity={0.17} />
      <Circle cx={103} cy={63} r={28} fill="#FFC7AE" />
      <Path d="M0 113 Q73 88 153 112 T300 109 T440 105 V220 H0Z" fill="#4B99A5" />
      <Path d="M0 142 Q62 110 138 136 T289 133 T440 128 V220 H0Z" fill="#347989" />
      <Path d="M0 175 Q79 135 149 166 T297 161 T440 157 V220 H0Z" fill="#276276" />
      <Path d="M0 207 Q73 177 158 198 T317 193 T440 190 V220 H0Z" fill="#254F6E" />
      <Path d="M218 60 Q269 102 269 136 H218Z" fill="#FFF0CC" />
      <Path d="M212 82 Q182 104 175 136 H212Z" fill="#F6AAAF" />
      <Path d="M218 60 V153" stroke="#FFE2B4" strokeWidth={4} strokeLinecap="round" />
      <Path d="M157 146 H286 L264 171 H184Z" fill="#FFCA91" />
      <Path d="M184 171 L218 155 L264 171Z" fill="#E6938C" />
      <Path
        d="M29 155 Q54 146 81 151 M101 187 Q120 181 138 186 M160 177 Q220 184 285 175 M311 145 Q341 136 365 141 M347 196 Q381 186 416 190"
        fill="none"
        stroke="#8FD3CB"
        strokeWidth={3}
        strokeLinecap="round"
      />
      <Path
        d="M326 63 Q335 55 344 64 Q352 55 361 63 M376 84 Q383 78 389 84 Q396 78 403 84"
        fill="none"
        stroke="#E2F4DF"
        strokeWidth={2}
        strokeLinecap="round"
      />
    </G>
  );
}

function RingedPlanet() {
  return (
    <G>
      <Path d="M0 185 Q96 183 177 144 Q273 92 440 94 V220 H0Z" fill="#625B9E" opacity={0.32} />
      <Path d="M0 206 Q113 211 243 159 Q323 132 440 119 V220 H0Z" fill="#8273BF" opacity={0.32} />
      <G transform="translate(267 104) rotate(-22)">
        <Ellipse rx={105} ry={24} fill="none" stroke="#DDB6E9" strokeWidth={11} />
        <Circle r={58} fill="#F2AFBA" />
        <Path d="M-54 -20 Q0 -8 54 -21 L58 3 Q0 15 -58 1Z" fill="#FFCFBC" />
        <Path d="M-51 25 Q0 37 52 25 Q40 48 14 55 Q-31 66 -51 25Z" fill="#DA8DAB" />
        <Path
          d="M-105 0 Q-105 23 0 24 Q105 23 105 0"
          fill="none"
          stroke="#FFF3C6"
          strokeWidth={10}
        />
      </G>
      <Circle cx={87} cy={148} r={19} fill="#AFD7E7" />
      <Circle cx={80} cy={143} r={5} fill="#93B8DA" />
      <G fill="#FFF2C5">
        <Circle cx={45} cy={43} r={2} />
        <Circle cx={70} cy={93} r={3} />
        <Circle cx={158} cy={59} r={2} />
        <Circle cx={192} cy={25} r={2} />
        <Circle cx={337} cy={26} r={2} />
        <Circle cx={397} cy={109} r={3} />
        <Circle cx={326} cy={183} r={2} />
        <Circle cx={203} cy={186} r={2} />
        <Circle cx={36} cy={192} r={2} />
      </G>
      <Path
        d="M115 27 V47 M105 37 H125 M367 149 V169 M357 159 H377 M139 108 V120 M133 114 H145"
        stroke="#FFF2C5"
        strokeWidth={2}
        strokeLinecap="round"
      />
    </G>
  );
}

const styles = StyleSheet.create({
  frame: { aspectRatio: 2, width: "100%", borderRadius: 18, overflow: "hidden" },
});
