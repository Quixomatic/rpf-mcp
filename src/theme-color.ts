/**
 * The color code themes.ts uses (utilities:color from the host, with culori): the same generator and contrast
 * checks as Studio. Kept in its own module so a build without the host's source (rpforge's bundle, which must not
 * ship app code) can swap it for theme-color.stub.ts.
 */
// @ts-ignore: plain JS module from the host package (its culori resolves from packages/portal-host).
import * as color from '../../portal-host/src/runtime/color.js';

export const themeColor: any = color;
