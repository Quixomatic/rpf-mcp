/**
 * Theme helpers for Forge (.plans/studio-themes.md §10): create_theme's `from` (a brand color or pasted CSS)
 * is turned into tokens here, locally, with the same color code Studio uses (utilities:color, culori), so
 * the instance only ever receives finished tokens. Forge stays removable: Forge imports the app's code,
 * never the other way round.
 */
import { themeColor } from './theme-color.ts';

const NO_COLOR =
    'Generating theme tokens from a brand color or CSS is not available in this build yet: pass full tokens (light and dark), or use the Forge MCP from the React Portal repo';

function color(): any {
    if (!themeColor) throw new Error(NO_COLOR);
    return themeColor;
}

export type ThemeTokens = { light: Record<string, string>; dark: Record<string, string> };

export interface ColorFrom {
    color: string;
    tint?: 'neutral' | 'tinted';
    contrast?: 'AA' | 'AAA';
    radius?: string;
    sans?: string;
    serif?: string;
    mono?: string;
}

/** Tokens from a brand color (contrast-safe, light + dark). */
export function tokensFromColor(from: ColorFrom): ThemeTokens {
    return color().themeFromColor(from.color, from);
}

/** Tokens from pasted shadcn theme CSS or JSON (colors become OKLCH). */
export function tokensFromCss(css: string): ThemeTokens & { custom: string[] } {
    const parsed = color().parseThemeCss(css);
    if (!parsed.count) throw new Error('No theme variables found in `css`');
    return { light: parsed.light, dark: parsed.dark, custom: parsed.custom };
}

/** Lay `over` (flat = light, or { light, dark }) on top of `base`. */
export function layTokens(base: ThemeTokens, over: unknown): ThemeTokens {
    const o: any = over && typeof over === 'object' ? over : {};
    const modes = o.light || o.dark ? o : { light: o };
    return { light: { ...base.light, ...(modes.light || {}) }, dark: { ...base.dark, ...(modes.dark || {}) } };
}

/** Contrast summary of a token set (both modes): failing pairs, for the tool result. */
export function contrastSummary(t: ThemeTokens): string[] {
    if (!themeColor) return ['contrast not checked (no color code in this build)'];
    const out: string[] = [];
    (['light', 'dark'] as const).forEach((mode) => {
        const set = mode === 'light' ? t.light : { ...t.light, ...t.dark };
        color()
            .checkContrast(set)
            .filter((r: any) => !r.pass)
            .forEach((r: any) => out.push(`${mode}: ${r.fg} on ${r.bg} ${r.ratio.toFixed(2)}:1 (needs ${r.target})`));
    });
    return out;
}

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
