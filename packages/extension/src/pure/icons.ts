// Small stroke icons (#156) as inline SVG strings: 16px grid, currentColor, decorative (aria-hidden).
// TabAgent's own; no icon font or remote asset (MV3 CSP).

const PATHS = {
  terminal: '<path d="M3 4.5 6.5 8 3 11.5M8.5 12H13"/>',
  file: '<path d="M9 2H4.5A1.5 1.5 0 0 0 3 3.5v9A1.5 1.5 0 0 0 4.5 14h7a1.5 1.5 0 0 0 1.5-1.5V6z"/><path d="M9 2v4h4"/>',
  pencil: '<path d="m10.5 3 2.5 2.5L6 12.5 3 13l.5-3z"/>',
  search: '<circle cx="7" cy="7" r="4.5"/><path d="m10.5 10.5 3 3"/>',
  globe: '<circle cx="8" cy="8" r="5.5"/><path d="M2.5 8h11M8 2.5c1.6 1.7 2.4 3.5 2.4 5.5S9.6 11.8 8 13.5C6.4 11.8 5.6 10 5.6 8S6.4 4.2 8 2.5z"/>',
  spark: '<path d="M8 2.5 9.3 6.7 13.5 8l-4.2 1.3L8 13.5 6.7 9.3 2.5 8l4.2-1.3z"/>',
  list: '<path d="M6.5 4.5H13M6.5 8H13M6.5 11.5H13M3.5 4.5h0M3.5 8h0M3.5 11.5h0"/>',
  stop: '<rect x="4" y="4" width="8" height="8" rx="1.5"/>',
  wrench: '<path d="M10 2.8a3 3 0 0 0-3.4 3.9L2.8 10.5l2.7 2.7 3.8-3.8A3 3 0 0 0 13.2 6l-1.8 1.8-2-.6-.6-2z"/>',
  reply: '<path d="M3.5 3v4.5A2.5 2.5 0 0 0 6 10h7M10 7l3 3-3 3"/>',
  chevron: '<path d="m6 4 4 4-4 4"/>',
  chevronDown: '<path d="m4 6 4 4 4-4"/>',
  // #172 Replay page
  cursor: '<path d="m3.5 2.5 9 4-4 1.5-1.5 4z"/><path d="m9 9 3.5 3.5"/>',
  camera: '<path d="M2.5 5.5A1 1 0 0 1 3.5 4.5h1.8l1-1.5h3.4l1 1.5h1.8a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1z"/><circle cx="8" cy="8.5" r="2.2"/>',
  key: '<circle cx="5.5" cy="10.5" r="2.5"/><path d="m7.3 8.7 5.2-5.2M10.5 5.5l1.5 1.5"/>',
  play: '<path d="M5 3.5v9l7-4.5z"/>',
  pause: '<path d="M5.5 3.5v9M10.5 3.5v9"/>',
  prev: '<path d="M4 3.5v9M12 3.5 6.5 8l5.5 4.5z"/>',
  next: '<path d="M12 3.5v9M4 3.5 9.5 8 4 12.5z"/>',
  trash: '<path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.5 8.5h6l.5-8.5"/>',
  upload: '<path d="M8 10.5V3M5 6l3-3 3 3M3 10.5v2h10v-2"/>',
  film: '<rect x="2.5" y="3.5" width="11" height="9" rx="1.5"/><path d="M5.5 3.5v9M10.5 3.5v9M2.5 8h3M10.5 8h3"/>',
} as const;

export type IconName = keyof typeof PATHS;

export function icon(name: IconName): string {
  return `<svg class="icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${PATHS[name]}</svg>`;
}

/** The icon for an agent tool call, by the tool's name (Claude Code and Codex names). */
export function toolIcon(name: string): IconName {
  const n = name.toLowerCase();
  if (n === "interrupted") return "stop";
  if (n === "result") return "reply";
  if (/bash|shell|exec|command|terminal/.test(n)) return "terminal";
  if (/edit|write|patch|notebook/.test(n)) return "pencil";
  if (/grep|glob|search|find|^ls$/.test(n)) return "search";
  if (/web|fetch|url|browser|tabagent/.test(n)) return "globe";
  if (/read|view|^cat$/.test(n)) return "file";
  if (/todo|plan/.test(n)) return "list";
  if (/task|agent/.test(n)) return "spark";
  return "wrench";
}
