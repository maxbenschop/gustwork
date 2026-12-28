import { ImageResponse } from "next/og";
import { MARK_PATH } from "@/components/Logo";

/**
 * The home-screen icon: the Signal mark on an ink tile (docs/design/brand/gustwork-app-icon.svg),
 * full bleed because iOS rounds the corners itself. The mark fills 62% of the tile, as in the source.
 */
export const size = { width: 180, height: 180 };
export const contentType = "image/png";

const MARK = Math.round(size.width * 0.62);

export default function AppleIcon() {
  return new ImageResponse(
    (
      <div style={{ width: "100%", height: "100%", display: "flex", alignItems: "center", justifyContent: "center", background: "#111318" /* design-allow: rendered to PNG, no CSS variables; Ink */ }}>
        <svg width={MARK} height={MARK} viewBox="0 0 64 64">
          {/* design-allow: rendered to PNG, no CSS variables; Signal */}
          <path fill="#E2470F" d={MARK_PATH} />
        </svg>
      </div>
    ),
    size,
  );
}
