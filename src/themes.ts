/**
 * Theme helpers for Forge: create_theme's `from` (a brand color or pasted CSS) is turned into tokens locally by
 * forge-core's color code (the same generator and contrast checks as Studio), so the instance only ever receives
 * finished tokens. Plus the design_theme prompt.
 */
export {
    tokensFromColor,
    tokensFromCss,
    layTokens,
    contrastSummary,
    type ThemeTokens,
    type ColorFrom,
} from '@quixomatic/forge-core/color/theme.ts';

/** The design_theme prompt: how Claude should design a theme and create it with Forge. */
export function designThemePrompt(brief: string, base?: string): string {
    return [
        `Design a React Portal theme: ${brief || '(ask the user what the portal is for and the look they want)'}`,
        '',
        'How themes work here:',
        '- A theme is shadcn CSS variables stored as { light, dark }. Shared tokens (font-sans, font-serif, font-mono, radius, letter-spacing, spacing) go in light only.',
        '- Colors: write OKLCH, e.g. "oklch(0.55 0.2 260)". Every foreground must reach 4.5:1 on its background (AA); input / ring / chart colors 3:1 on their surface.',
        '- Color tokens: background, foreground, card(-foreground), popover(-foreground), primary(-foreground), secondary(-foreground), muted(-foreground), accent(-foreground), destructive(-foreground), border, input, ring, chart-1..5, sidebar, sidebar-foreground, sidebar-primary(-foreground), sidebar-accent(-foreground), sidebar-border, sidebar-ring, success/warning/info(-foreground).',
        '- Fonts: only the self-hosted list (Inter, Geist, Plus Jakarta Sans, DM Sans, Outfit, Manrope, Figtree, Public Sans, Source Sans 3, IBM Plex Sans, Open Sans, Roboto, Poppins, Montserrat, Nunito, Work Sans, Space Grotesk, Lexend, Oxanium; Source Serif 4, Lora, Merriweather, Playfair Display, Libre Baskerville, EB Garamond, Fraunces; JetBrains Mono, Geist Mono, Fira Code, IBM Plex Mono, Source Code Pro, Roboto Mono, Space Mono). Write a stack: "Inter, ui-sans-serif, system-ui, sans-serif".',
        "- Extra CSS variables for the portal's own widgets are fine (any name).",
        '',
        'Steps:',
        '1. list_themes to see existing themes and presets (source "preset").',
        base
            ? `2. Start from "${base}": create_theme with from: "${base}" and only the tokens you change.`
            : '2. Pick a start: from: { color: "<brand color>", tint: "neutral" | "tinted" } builds a full contrast-safe palette from one color; from: "<preset key>" copies a preset; or pass full tokens.',
        '3. Call create_theme with dryRun: true first. Read the contrast notes in the result and fix any failing pair.',
        '4. Create it for real, then show the user how to see it: Studio → Themes (/x/312987/portal/studio/params/view/themes/id/<key>).',
        '5. Only apply it to a portal (update_portal theme) when the user asks: that changes the live portal.',
    ].join('\n');
}
