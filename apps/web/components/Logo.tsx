/**
 * The Gustwork logo (docs/design/brand/brand.html). Outlined paths only: the wordmark is never
 * retyped in a font. Colours default to the --logo-* tokens: the Signal mark, and the wordmark
 * in Ink on light and white on dark (the reverse lockup).
 */

/** "Return": two gust lines, the top one turning back on itself; every end cut at 45°. 64 × 64 grid. */
export const MARK_PATH = "M8 36 L16 28 H40 A4.5 4.5 0 0 0 40 19 H24 L32 11 H40 A12.5 12.5 0 0 1 40 36 Z M8 53 L16 45 H56 L48 53 Z";

/** Lowercase "gustwork" in Inter Tight Bold, outlined, in the mark's coordinates (from gustwork-wordmark.svg). */
const WORDMARK_PATH =
  "M81.85 58.39Q76.12 58.39 72.86 56.12Q69.61 53.85 68.91 50.49L76.17 49.51Q76.49 50.38 77.21 51.11Q77.92 51.85 79.12 52.3Q80.31 52.74 82.03 52.74Q84.59 52.74 86.27 51.5Q87.94 50.27 87.94 47.35V42.17H87.59Q87.09 43.32 86.05 44.39Q85.01 45.45 83.39 46.12Q81.78 46.79 79.51 46.79Q76.33 46.79 73.72 45.29Q71.11 43.8 69.55 40.73Q68 37.67 68 32.96Q68 28.13 69.58 24.91Q71.16 21.69 73.78 20.08Q76.4 18.46 79.52 18.46Q81.89 18.46 83.5 19.26Q85.11 20.06 86.13 21.25Q87.14 22.45 87.67 23.61H87.97V18.82H95.69V47.48Q95.69 51.08 93.92 53.52Q92.15 55.95 89.03 57.17Q85.91 58.39 81.85 58.39ZM82 40.87Q84.84 40.87 86.4 38.76Q87.96 36.65 87.96 32.92Q87.96 30.43 87.27 28.59Q86.57 26.75 85.25 25.73Q83.92 24.71 82 24.71Q80.06 24.71 78.73 25.76Q77.4 26.81 76.72 28.66Q76.05 30.51 76.05 32.92Q76.05 35.35 76.73 37.14Q77.41 38.93 78.75 39.9Q80.08 40.87 82 40.87ZM116.92 35.13V18.82H124.76V47.18H117.22V42.03H116.92Q115.96 44.5 113.75 46.03Q111.53 47.56 108.34 47.54Q105.49 47.54 103.33 46.26Q101.17 44.98 99.96 42.59Q98.75 40.2 98.75 36.89V18.82H106.59V35.51Q106.59 37.99 107.94 39.45Q109.28 40.91 111.53 40.89Q112.94 40.89 114.16 40.24Q115.38 39.59 116.15 38.3Q116.92 37.02 116.92 35.13ZM151.35 26.92 144.19 27.34Q143.91 25.99 142.69 25.02Q141.47 24.04 139.42 24.04Q137.59 24.04 136.36 24.81Q135.12 25.57 135.12 26.82Q135.12 27.85 135.92 28.58Q136.72 29.3 138.68 29.71L143.84 30.72Q147.95 31.54 149.98 33.43Q152.01 35.32 152.01 38.38Q152.01 41.18 150.39 43.29Q148.77 45.39 145.92 46.56Q143.08 47.73 139.4 47.73Q133.77 47.73 130.44 45.38Q127.11 43.03 126.54 38.98L134.25 38.58Q134.62 40.3 135.97 41.19Q137.32 42.08 139.41 42.08Q141.47 42.08 142.74 41.27Q144.02 40.45 144.02 39.22Q144.02 37.12 140.39 36.36L135.48 35.37Q131.33 34.52 129.31 32.49Q127.29 30.47 127.29 27.29Q127.29 24.55 128.78 22.57Q130.27 20.6 132.98 19.53Q135.68 18.46 139.3 18.46Q144.68 18.46 147.76 20.74Q150.84 23.01 151.35 26.92ZM168.78 18.82V24.74H151.71V18.82ZM155.58 12.07H163.42V38.45Q163.42 39.87 164.06 40.55Q164.7 41.22 166.1 41.22Q166.54 41.22 167.11 41.14Q167.67 41.06 168.06 40.96L169.31 46.85Q168.01 47.23 166.81 47.4Q165.61 47.58 164.43 47.58Q160.2 47.58 157.89 45.46Q155.58 43.34 155.58 39.5ZM176.21 47.18 168.5 18.82H176.44L180.85 37.89H181.09L185.7 18.82H193.47L198.13 37.77H198.37L202.68 18.82H210.63L202.92 47.18H194.61L189.74 29.34H189.39L184.52 47.18ZM224.32 47.73Q220.02 47.73 216.89 45.89Q213.76 44.06 212.08 40.77Q210.39 37.48 210.39 33.12Q210.39 28.72 212.08 25.43Q213.76 22.13 216.89 20.3Q220.02 18.46 224.32 18.46Q228.64 18.46 231.76 20.3Q234.89 22.13 236.58 25.43Q238.28 28.72 238.28 33.12Q238.28 37.48 236.58 40.77Q234.89 44.06 231.76 45.89Q228.64 47.73 224.32 47.73ZM224.35 41.6Q226.32 41.6 227.64 40.5Q228.95 39.4 229.62 37.47Q230.29 35.54 230.29 33.09Q230.29 30.6 229.62 28.69Q228.95 26.77 227.64 25.68Q226.32 24.59 224.35 24.59Q222.39 24.59 221.05 25.68Q219.72 26.77 219.05 28.69Q218.38 30.6 218.38 33.09Q218.38 35.54 219.05 37.47Q219.72 39.4 221.05 40.5Q222.39 41.6 224.35 41.6ZM240.18 47.18V18.82H247.78V23.8H248.08Q248.85 21.15 250.68 19.8Q252.51 18.44 254.88 18.44Q255.47 18.44 256.15 18.51Q256.83 18.57 257.35 18.71V25.68Q256.8 25.49 255.82 25.38Q254.85 25.27 254.02 25.27Q252.3 25.27 250.93 26.02Q249.57 26.77 248.8 28.09Q248.02 29.41 248.02 31.16V47.18ZM265.26 39.02 265.28 29.6H266.43L275.5 18.82H284.53L272.34 33.1H270.44ZM258.15 47.18V9.38H266V47.18ZM275.84 47.18 267.52 34.85 272.75 29.28 285.04 47.18Z";

/** Without `title` the logo is decorative (aria-hidden); with it, an image with that name. */
const a11y = (title?: string) => (title ? { role: "img", "aria-label": title } : { "aria-hidden": true as const });

/** The mark alone: below 100px of width, and inside app icons. At least 16px. */
export function LogoMark({ size = 20, color = "var(--logo-mark)", title }: { size?: number; color?: string; title?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" focusable="false" {...a11y(title)}>
      <path style={{ fill: color }} d={MARK_PATH} />
    </svg>
  );
}

/** The wordmark alone, for tight horizontal spaces. */
export function Wordmark({ height = 16, color = "var(--logo-type)", title }: { height?: number; color?: string; title?: string }) {
  return (
    <svg height={height} width={Math.round(((height * 217.05) / 49.01) * 10) / 10} viewBox="68 9.38 217.05 49.01" focusable="false" {...a11y(title)}>
      <path style={{ fill: color }} d={WORDMARK_PATH} />
    </svg>
  );
}

/** Mark and wordmark. At least 100px wide (height 18 or more); below that, use the mark alone. */
export function Lockup({ height = 18, markColor = "var(--logo-mark)", typeColor = "var(--logo-type)", title }: { height?: number; markColor?: string; typeColor?: string; title?: string }) {
  return (
    <svg height={height} width={Math.round(((height * 277.05) / 49.01) * 10) / 10} viewBox="8 9.38 277.05 49.01" focusable="false" {...a11y(title)}>
      <path style={{ fill: markColor }} d={MARK_PATH} />
      <path style={{ fill: typeColor }} d={WORDMARK_PATH} />
    </svg>
  );
}
