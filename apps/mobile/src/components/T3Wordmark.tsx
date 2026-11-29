import type { ColorValue } from "react-native";
import Svg, { Path } from "react-native-svg";
import { withUniwind } from "uniwind";

const ThemedPath = withUniwind(Path);

export function T3Wordmark(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
}) {
  const aspectRatio = 416 / 368;
  return (
    <Svg
      accessibilityLabel="Hapi"
      height={props.height}
      width={props.height * aspectRatio}
      viewBox="48 84 416 368"
    >
      <ThemedPath
        d="M148 116h216a68 68 0 0 1 68 68v128a68 68 0 0 1-68 68H216l-64 42v-42a68 68 0 0 1-68-68V184a68 68 0 0 1 64-68z"
        color={props.color}
        colorClassName={props.colorClassName}
        fill="none"
        stroke="currentColor"
        strokeWidth={40}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <ThemedPath
        d="M172 204l52 40-52 40"
        color={props.color}
        colorClassName={props.colorClassName}
        fill="none"
        stroke="currentColor"
        strokeWidth={40}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <ThemedPath
        d="M252 292c22 24 66 24 88 0"
        color={props.color}
        colorClassName={props.colorClassName}
        fill="none"
        stroke="currentColor"
        strokeWidth={40}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </Svg>
  );
}
