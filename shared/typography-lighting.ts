/** Directional relief is painted by CSS from the first frame. Keeping native
 * glyphs out of SVG filter surfaces avoids WebKit's low-resolution raster and
 * offset artifacts. Only the fiber strength needs an optical-size measurement.
 */
export function typographyGrainScale(fontSize: number): number {
  return Number.isFinite(fontSize)
    ? Math.min(1, Math.max(0.1, (fontSize - 10) / 40))
    : 0.2;
}
