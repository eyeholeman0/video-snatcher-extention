/**
 * Generates placeholder extension icons with ffmpeg.
 * Uses an explicit font file (Windows has no fontconfig for drawtext).
 * Run: npm run icons
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const outDir = join(root, "icons");
mkdirSync(outDir, { recursive: true });

const font = "C:/Windows/Fonts/arial.ttf";
const useText = existsSync(font);

for (const size of [16, 48, 128]) {
  const out = join(outDir, `icon-${size}.png`);
  const vf = useText
    ? `drawtext=fontfile='${font.replace(/:/g, "\\:")}':text='VS':fontcolor=white:fontsize=${Math.round(size * 0.5)}:x=(w-text_w)/2:y=(h-text_h)/2`
    : `drawbox=x=${Math.round(size * 0.2)}:y=${Math.round(size * 0.2)}:w=${Math.round(size * 0.6)}:h=${Math.round(size * 0.6)}:color=white@0.9:t=fill`;
  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-hide_banner",
      "-loglevel", "error",
      "-f", "lavfi",
      "-i", `color=c=0x2B6CB0:s=${size}x${size}`,
      "-vf", vf,
      "-frames:v", "1",
      out,
    ],
    { stdio: "pipe" },
  );
  console.log(`wrote ${out}`);
}
