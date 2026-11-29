import type { SVGProps } from "react";

export function T3Wordmark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      {...props}
      viewBox="48 84 416 368"
      fill="none"
      stroke="currentColor"
      strokeWidth={40}
      strokeLinecap="round"
      strokeLinejoin="round"
      xmlns="http://www.w3.org/2000/svg"
    >
      <path d="M148 116h216a68 68 0 0 1 68 68v128a68 68 0 0 1-68 68H216l-64 42v-42a68 68 0 0 1-68-68V184a68 68 0 0 1 64-68z" />
      <path d="M172 204l52 40-52 40" />
      <path d="M252 292c22 24 66 24 88 0" />
    </svg>
  );
}
