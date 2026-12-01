import { test } from "node:test";
import { parsePlayerResponse } from "../../src/shared/youtube.ts";

test("probe", async () => {
  const res = await fetch("https://www.youtube.com/youtubei/v1/player?prettyPrint=false", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ context: { client: { clientName: "ANDROID", clientVersion: "20.10.38", androidSdkVersion: 30 } }, videoId: "dQw4w9WgXcQ", contentCheckOk: true, racyCheckOk: true }),
  });
  const raw = await res.json();
  try {
    const ex = parsePlayerResponse(raw, "dQw4w9WgXcQ");
    console.log("TITLE", ex.title, "DUR", ex.duration);
    console.log("VARIANTS", ex.variants.length);
    for (const v of ex.variants) console.log(v.kind, v.label, v.container, v.height, v.bandwidth);
    console.log("SUBS", ex.subtitles.length, ex.subtitles.map((s) => s.label + " " + s.language));
  } catch (e) {
    console.log("PARSE ERROR", (e as Error).message);
  }
});
