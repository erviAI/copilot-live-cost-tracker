/**
 * CSS for the token story section, injected once. Series colours follow the
 * VS Code theme through `--vscode-charts-*`, with the deck's colours as
 * fallbacks.
 */
const STORY_CSS = `
.story {
  --story-read: var(--vscode-charts-green, #3fb27f);
  --story-write: var(--vscode-charts-orange, #f0a03c);
  --story-unc: var(--vscode-charts-red, #e5534b);
  --story-out: var(--vscode-charts-blue, #6ea8fe);
  --story-cost: var(--vscode-charts-yellow, #d9a400);
  --story-plan: var(--vscode-charts-purple, #a371f7);
  --story-model: var(--vscode-terminal-ansiCyan, #2dd4bf);
  --story-compact: var(--vscode-foreground, #e6e8ee);
  --story-expired: var(--vscode-errorForeground, #ff6b6b);
  --story-sub: #f472b6;
  --story-muted: var(--vscode-descriptionForeground, #8b92a5);
  --story-grid: var(--vscode-charts-lines, rgba(127,127,127,.25));
  --story-panel: var(--vscode-editor-background, #161a24);
  --story-idle: color-mix(in srgb, var(--story-muted) 55%, transparent);
  font-size: 12.5px;
}
.story-chips { display: flex; flex-wrap: wrap; gap: 6px; margin: 4px 0 8px; }
.story-chip { border: 1px solid var(--card-border); border-radius: 6px; padding: 4px 10px; background: var(--story-panel); }
.story-chip b { display: block; font-size: 15px; font-weight: 600; }
.story-chip span { color: var(--story-muted); font-size: 10.5px; text-transform: uppercase; letter-spacing: .04em; }
.story-chip em { display: block; color: var(--story-muted); font-size: 10.5px; font-style: normal; }
.story-drivers { display: grid; grid-template-columns: repeat(auto-fit, minmax(340px, 1fr)); gap: 8px; margin: 10px 0; }
.story-driver { border: 1px solid var(--card-border); border-radius: 6px; padding: 6px 10px 7px; background: var(--story-panel); min-width: 0; }
.story-driver-head { display: flex; justify-content: space-between; gap: 8px; margin-bottom: 5px; color: var(--story-muted); font-size: 10.5px; text-transform: uppercase; letter-spacing: .04em; }
.story-driver-head b { color: var(--vscode-foreground); font-size: 12.5px; text-transform: none; letter-spacing: 0; }
.story-driver-foot { margin-top: 4px; color: var(--story-muted); font-size: 11.5px; }
.story-stack { display: flex; height: 8px; border-radius: 3px; overflow: hidden; background: var(--story-grid); }
.story-stack div { min-width: 2px; }
.story-stack-keys { display: flex; flex-wrap: wrap; gap: 2px 12px; margin: 5px 0 0; font-size: 11.5px; }
.story-stack-keys > span { cursor: default; white-space: nowrap; }
.story-d-write { background: var(--story-write); }
.story-d-read { background: var(--story-read); }
.story-d-out { background: var(--story-out); }
.story-d-unc { background: var(--story-unc); }
.story-d-comp { background: color-mix(in srgb, var(--story-compact) 60%, transparent); }
.story-d-sub { background: var(--story-sub); }
.story-d-outside { background: var(--story-cost); }
.story-d-expired { background: var(--story-expired); }
.story-d-plan { background: var(--story-plan); }
.story-d-other { background: var(--story-muted); }
.story-chip-cost b { color: var(--story-cost); }
.story-chip-bad b { color: var(--story-expired); }
.story-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 14px; margin: 0 0 6px; }
.story-zoom { display: inline-flex; align-items: center; gap: 4px; }
.story-zoom .story-btn { padding: 2px 9px; min-width: 28px; }
.story-zoom .story-muted { margin-left: 4px; font-size: 11.5px; }
.story-btn { background: var(--vscode-button-secondaryBackground, transparent); color: var(--vscode-button-secondaryForeground, inherit);
  border: 1px solid var(--card-border); border-radius: 4px; padding: 3px 10px; cursor: pointer; font: inherit; }
.story-btn:hover:not(:disabled) { background: var(--vscode-button-secondaryHoverBackground, rgba(127,127,127,.15)); }
.story-btn:disabled { opacity: .45; cursor: default; }
.story-btn:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px; }
.story-legend { display: flex; flex-wrap: wrap; gap: 4px 14px; color: var(--story-muted); margin: 4px 2px 6px; }
.story-key { display: inline-block; width: 11px; height: 11px; border-radius: 2px; margin-right: 5px; vertical-align: -1px; }
.story-key-line { height: 3px; vertical-align: 3px; }
.story-key-dash { height: 0; border-top: 2px dashed; vertical-align: 3px; background: none !important; }
.story-key-dot { border-radius: 50%; width: 8px; height: 8px; vertical-align: 0; }
.story-key-diamond { width: 8px; height: 8px; transform: rotate(45deg); vertical-align: 0; }
.story-key-plan { border: 1px solid var(--story-plan); }
.story-key.story-read { background: var(--story-read); }
.story-key.story-write { background: var(--story-write); }
.story-key.story-unc { background: var(--story-unc); }
.story-cost-bg { background: var(--story-cost); }
.story-planc-bg { background: var(--story-plan); }
.story-model-bg { background: var(--story-model); }
.story-compact-bg { background: var(--story-compact); }
.story-compact-border { border-color: var(--story-compact); }
.story-limit-border { border-color: var(--story-muted); }
.story-expired-bg { background: var(--story-expired); }
.story-outside-bg { background: var(--story-cost); }
.story-chart { border: 1px solid var(--card-border); border-radius: 6px; background: var(--story-panel); overflow: hidden; }
.story-svg { display: block; }
.story-scroll { overflow-x: auto; overflow-y: hidden; }
.story-scroll-inner { display: flex; width: max-content; }
.story-scroll-inner > svg { flex: none; display: block; }
.story-axis { position: sticky; z-index: 1; background: var(--story-panel); }
.story-axis-l { left: 0; box-shadow: 1px 0 0 var(--story-grid); }
.story-axis-r { right: 0; box-shadow: -1px 0 0 var(--story-grid); }
.story-caption { color: var(--story-muted); font-size: 11px; text-align: center; padding: 2px 8px 4px; }
.story-axis text { fill: var(--story-muted); font-size: 11px; font-family: var(--vscode-font-family); }
.story-axis .story-costc { fill: var(--story-cost); }
.story-axis .story-subc { fill: var(--story-sub); }
.story-axis .story-bad { fill: var(--story-expired); }
.story-svg text { fill: var(--story-muted); font-size: 11px; font-family: var(--vscode-font-family); }
.story-svg .story-fg { fill: var(--vscode-foreground); }
.story-svg .story-costc, .story-costc { fill: var(--story-cost); color: var(--story-cost); }
.story-svg .story-planc, .story-planc { fill: var(--story-plan); color: var(--story-plan); }
.story-svg .story-subc, .story-subc { fill: var(--story-sub); color: var(--story-sub); }
.story-svg .story-bad, .story-bad { fill: var(--story-expired); color: var(--story-expired); }
.story-svg .story-model { fill: var(--story-model); stroke: var(--story-model); }
.story-svg .story-compact { fill: var(--story-compact); stroke: var(--story-compact); }
.story-svg .story-out { fill: var(--story-out); stroke: var(--story-out); }
.story-svg tspan.story-planc { fill: var(--story-plan); }
.story-svg line.story-planc { stroke: var(--story-plan); }
.story-svg .story-bold { font-weight: 600; }
.story-svg .story-total { font-size: 13px; font-weight: 700; }
.story-svg .story-read { fill: var(--story-read); }
.story-svg .story-write { fill: var(--story-write); }
.story-svg .story-unc { fill: var(--story-unc); }
.story-svg .story-grid { stroke: var(--story-grid); }
.story-svg .story-plan-band { fill: color-mix(in srgb, var(--story-plan) 14%, transparent); }
.story-svg .story-parent-band { fill: color-mix(in srgb, var(--story-muted) 10%, transparent); }
.story-svg .story-parent-calls { opacity: .35; }
.story-svg .story-seg { fill: color-mix(in srgb, var(--story-muted) 22%, transparent); }
.story-svg .story-seg-plan { fill: color-mix(in srgb, var(--story-plan) 30%, transparent); }
.story-svg .story-seg-parent { opacity: .45; }
.story-svg .story-seg-sub { fill: color-mix(in srgb, var(--story-sub) 55%, transparent); }
.story-svg .story-seg-comp { fill: color-mix(in srgb, var(--story-compact) 30%, transparent); }
.story-svg .story-seg-outside { fill: color-mix(in srgb, var(--story-cost) 45%, transparent); }
.story-svg .story-tip-target { fill: transparent; cursor: default; }
.story-svg .story-expired-dot { fill: var(--story-expired); }
.story-svg .story-spawn { stroke: var(--story-panel); stroke-width: 1; }
.story-svg .story-spawn-count { font-size: 10px; font-weight: 600; }
.story-svg .story-limit { fill: none; stroke: var(--story-muted); stroke-width: 1.5; stroke-dasharray: 6 5; }
.story-svg .story-limit-label { fill: var(--story-muted); }
.story-svg .story-prompt { fill: var(--story-muted); }
.story-svg .story-prompt-plan { fill: var(--story-plan); }
.story-svg .story-prompt-steered { fill: none; stroke: var(--story-muted); stroke-width: 1; }
.story-svg .story-prompt-plan.story-prompt-steered { stroke: var(--story-plan); }
.story-svg .story-event { stroke-width: 2; opacity: .9; fill: none; }
.story-svg .story-event-auto { stroke-dasharray: 7 4; }
.story-svg .story-event-faint { stroke-width: 1; opacity: .45; }
.story-svg .story-event-failed { stroke-width: 1; stroke-dasharray: 2 4; opacity: .45; }
.story-svg .story-event-tick { stroke-width: 1; opacity: .5; }
.story-svg .story-event-label { font-size: 11.5px; font-weight: 600; }
.story-svg .story-cost-halo { fill: none; stroke: var(--story-panel); stroke-width: 5; opacity: .7; }
.story-svg .story-cost { fill: none; stroke: var(--story-cost); stroke-width: 2.5; }
.story-svg .story-cost-dot { fill: var(--story-cost); stroke: var(--story-panel); stroke-width: 1.5; }
.story-svg .story-outside { fill: var(--story-panel); stroke: var(--story-cost); stroke-width: 2; }
.story-svg .story-strip { fill: color-mix(in srgb, var(--story-muted) 7%, transparent); }
.story-svg .story-gap { fill: var(--story-idle); }
.story-svg .story-gap-expired { fill: var(--story-expired); }
.story-svg .story-ttl { fill: none; stroke: var(--story-expired); stroke-width: 1.5; stroke-dasharray: 4 3; }
.story-svg .story-run { opacity: .85; }
.story-svg .story-run-label { fill: #0f1117; font-size: 9.5px; font-weight: 600; pointer-events: none; }
.story-svg .story-hl { fill: var(--vscode-foreground, #fff); opacity: .08; pointer-events: none; }
.story-svg .story-hit { fill: transparent; }
.story-svg .story-hit.story-clickable { cursor: pointer; }
.story-subhead { margin: 12px 0 4px; font-weight: 600; color: var(--story-muted); }
.story-table { border-collapse: collapse; font-size: 12px; }
.story-table th, .story-table td { padding: 3px 10px 3px 0; text-align: right; border-bottom: 1px solid var(--card-border); white-space: nowrap; font-variant-numeric: tabular-nums; }
.story-table th { color: var(--story-muted); font-weight: 500; }
.story-table .story-l { text-align: left; }
.story-share { width: 140px; }
.story-share div { height: 9px; border-radius: 2px; opacity: .85; }
.story-facts { margin: 10px 0 0; padding-left: 18px; columns: 2 420px; column-gap: 32px; }
.story-facts li { margin: 0 0 6px; break-inside: avoid; line-height: 1.45; }
.story-num { font-variant-numeric: tabular-nums; }
.story-muted { color: var(--story-muted); }
.story-read-text { color: var(--story-read); }
.story-write-text { color: var(--story-write); }
.story-unc-text { color: var(--story-unc); }
.story-out-text { color: var(--story-out); }
.story-expired-text { color: var(--story-expired); }
.story-tip { position: fixed; pointer-events: none; z-index: 3000; display: none; min-width: 220px; max-width: 420px;
  background: var(--vscode-editorHoverWidget-background, #0b0d12); color: var(--vscode-editorHoverWidget-foreground, inherit);
  border: 1px solid var(--vscode-editorHoverWidget-border, #3a4152); border-radius: 6px; padding: 7px 9px; font-size: 12px; }
.story-tip table { border-collapse: collapse; margin-top: 5px; }
.story-tip td { padding: 1px 10px 1px 0; }
.story-tip td:last-child { text-align: right; }
.story-tip .story-costc { color: var(--story-cost); }
.story-tip-events { color: var(--story-cost); margin-top: 4px; }
.story-loading { color: var(--story-muted); padding: 6px 0; }
.session-prompt.story-flash > .session-prompt-head { outline: 1px solid var(--story-cost); outline-offset: 2px; border-radius: 3px; }
`;

/** Adds the section's stylesheet to the document once. */
export function ensureStoryStyles(): void {
  if (document.getElementById('story-styles')) return;
  const style = document.createElement('style');
  style.id = 'story-styles';
  style.textContent = STORY_CSS;
  document.head.appendChild(style);
}
