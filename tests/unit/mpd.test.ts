/// <reference types="node" />
/**
 * Unit tests for the MPEG-DASH MPD parser in src/shared/mpd.ts (and the
 * XML-lite reader behind it). Runs natively on Node 26 via type stripping.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  expandSegments,
  parseMpd,
  type DashSegmentSource,
} from "../../src/shared/mpd.ts";

const BASE = "https://cdn.example.com/dash/manifest.mpd";

test("SegmentTemplate + $Number$ with attribute inheritance from AdaptationSet", () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT10S">
  <Period>
    <AdaptationSet mimeType="video/mp4" codecs="avc1.4d401f" width="1280" height="720" lang="en">
      <SegmentTemplate timescale="1" duration="2" startNumber="1"
                       media="video/$Number$.m4s" initialization="video/init.mp4"/>
      <Representation id="v0" bandwidth="2000000"/>
    </AdaptationSet>
  </Period>
</MPD>`;
  const mpd = parseMpd(xml, BASE);
  assert.equal(mpd.isLive, false);
  assert.equal(mpd.duration, 10);
  assert.equal(mpd.representations.length, 1);

  const rep = mpd.representations[0];
  assert.ok(rep);
  assert.equal(rep.id, "v0");
  assert.equal(rep.kind, "video");
  assert.equal(rep.mimeType, "video/mp4");
  assert.equal(rep.codecs, "avc1.4d401f");
  assert.equal(rep.width, 1280);
  assert.equal(rep.height, 720);
  assert.equal(rep.bandwidth, 2000000);
  assert.equal(rep.language, "en");

  assert.equal(rep.source.kind, "template");
  // Count math: duration 10s / segmentDuration 2s → 5 segments.
  const { init, segments } = expandSegments(rep.source, rep);
  assert.equal(segments.length, 5);
  assert.equal(segments[0]?.url, "https://cdn.example.com/dash/video/1.m4s");
  assert.equal(segments[4]?.url, "https://cdn.example.com/dash/video/5.m4s");
  assert.equal(init?.url, "https://cdn.example.com/dash/video/init.mp4");
});

test("SegmentTimeline: S r= repeats and implicit starts", () => {
  const xml = `<MPD mediaPresentationDuration="PT20S">
  <Period>
    <AdaptationSet mimeType="video/mp4">
      <SegmentTemplate timescale="1000" media="seg-$Time$.m4s" initialization="init.mp4" startNumber="5">
        <SegmentTimeline>
          <S t="0" d="2000" r="2"/>
          <S t="6000" d="3000"/>
        </SegmentTimeline>
      </SegmentTemplate>
      <Representation id="v" bandwidth="1000000"/>
    </AdaptationSet>
  </Period>
</MPD>`;
  const rep = parseMpd(xml, BASE).representations[0];
  assert.ok(rep);
  assert.equal(rep.source.kind, "template");
  const { segments } = expandSegments(rep.source, rep);
  // S r="2" = 3 segments at 0/2000/4000 (timescale units), then one at 6000.
  assert.equal(segments.length, 4);
  assert.equal(segments[0]?.url, "https://cdn.example.com/dash/seg-0.m4s");
  assert.equal(segments[1]?.url, "https://cdn.example.com/dash/seg-2000.m4s");
  assert.equal(segments[2]?.url, "https://cdn.example.com/dash/seg-4000.m4s");
  assert.equal(segments[3]?.url, "https://cdn.example.com/dash/seg-6000.m4s");
});

test("SegmentTimeline r=-1 resolves against next S@t and against period end", () => {
  const mk = (timeline: string, duration = "PT10S"): string => `<MPD mediaPresentationDuration="${duration}">
  <Period>
    <AdaptationSet mimeType="video/mp4">
      <SegmentTemplate timescale="1000" media="seg-$Time$.m4s">
        <SegmentTimeline>${timeline}</SegmentTimeline>
      </SegmentTemplate>
      <Representation id="v" bandwidth="1"/>
    </AdaptationSet>
  </Period>
</MPD>`;

  // r=-1 with a next S@t: first S repeats until t=6000 → 3 segments
  // (0, 2000, 4000); the second S adds its own at 6000 → 4 total.
  let rep = parseMpd(mk('<S t="0" d="2000" r="-1"/><S t="6000" d="2000"/>'), BASE)
    .representations[0];
  assert.ok(rep);
  assert.equal(expandSegments(rep.source, rep).segments.length, 4);

  // r=-1 without a next S: repeats until period end (10s * 1000 = 10000).
  rep = parseMpd(mk('<S t="0" d="2000" r="-1"/>'), BASE).representations[0];
  assert.ok(rep);
  assert.equal(expandSegments(rep.source, rep).segments.length, 5);
});

test("unbounded r=-1 without duration expands up to maxSegments", () => {
  const xml = `<MPD>
  <Period>
    <AdaptationSet mimeType="video/mp4">
      <SegmentTemplate timescale="1" media="seg-$Number$.m4s">
        <SegmentTimeline>
          <S t="0" d="2" r="-1"/>
        </SegmentTimeline>
      </SegmentTemplate>
      <Representation id="v" bandwidth="1"/>
    </AdaptationSet>
  </Period>
</MPD>`;
  const rep = parseMpd(xml, BASE).representations[0];
  assert.ok(rep);
  const { segments } = expandSegments(rep.source, rep, { maxSegments: 7 });
  assert.equal(segments.length, 7);
});

test("SegmentList with mediaRange and Initialization range", () => {
  const xml = `<MPD mediaPresentationDuration="PT4S">
  <Period>
    <AdaptationSet mimeType="video/mp4">
      <Representation id="v" bandwidth="1">
        <SegmentList timescale="1">
          <Initialization sourceURL="init.mp4" range="0-999"/>
          <SegmentURL media="s1.m4s" mediaRange="0-1023"/>
          <SegmentURL media="s2.m4s" mediaRange="1024-2047"/>
        </SegmentList>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;
  const rep = parseMpd(xml, BASE).representations[0];
  assert.ok(rep);
  assert.equal(rep.source.kind, "list");
  const { init, segments } = expandSegments(rep.source, rep);
  assert.equal(init?.url, "https://cdn.example.com/dash/init.mp4");
  // mediaRange is inclusive: 0-999 → length 1000.
  assert.deepEqual(init?.byteRange, { length: 1000, offset: 0 });
  assert.equal(segments.length, 2);
  assert.equal(segments[0]?.url, "https://cdn.example.com/dash/s1.m4s");
  assert.deepEqual(segments[0]?.byteRange, { length: 1024, offset: 0 });
  assert.deepEqual(segments[1]?.byteRange, { length: 1024, offset: 1024 });
});

test("single-file BaseURL: per-level BaseURL chain concatenation", () => {
  const xml = `<MPD>
  <BaseURL>content/</BaseURL>
  <Period>
    <BaseURL>season1/</BaseURL>
    <AdaptationSet mimeType="video/mp4">
      <Representation id="v" bandwidth="1">
        <BaseURL>video.mp4</BaseURL>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;
  const rep = parseMpd(xml, BASE).representations[0];
  assert.ok(rep);
  assert.ok(rep.source.kind === "single");
  assert.equal(rep.source.url, "https://cdn.example.com/dash/content/season1/video.mp4");

  // Absolute BaseURL text wins over the relative chain.
  const abs = parseMpd(
    `<MPD><Period><AdaptationSet mimeType="audio/mp4">
       <Representation id="a" bandwidth="1"><BaseURL>https://other.example.com/x/a.mp4</BaseURL></Representation>
     </AdaptationSet></Period></MPD>`,
    BASE,
  ).representations[0];
  assert.ok(abs);
  assert.ok(abs.source.kind === "single");
  assert.equal(abs.source.url, "https://other.example.com/x/a.mp4");
});

test("$RepresentationID$ / $Bandwidth$ substitution and $$ escaping", () => {
  const xml = `<MPD mediaPresentationDuration="PT3S">
  <Period>
    <AdaptationSet mimeType="video/mp4">
      <SegmentTemplate timescale="1" duration="1"
                       media="video/$RepresentationID$_$Bandwidth$_$Number$.m4s"/>
      <Representation id="v7" bandwidth="800000"/>
    </AdaptationSet>
  </Period>
</MPD>`;
  let rep = parseMpd(xml, BASE).representations[0];
  assert.ok(rep);
  assert.equal(
    expandSegments(rep.source, rep).segments[0]?.url,
    "https://cdn.example.com/dash/video/v7_800000_1.m4s",
  );

  const escaped = parseMpd(
    `<MPD mediaPresentationDuration="PT1S">
  <Period>
    <AdaptationSet mimeType="video/mp4">
      <SegmentTemplate timescale="1" duration="1" media="a$$b-$Number$.m4s"/>
      <Representation id="v" bandwidth="1"/>
    </AdaptationSet>
  </Period>
</MPD>`,
    BASE,
  ).representations[0];
  assert.ok(escaped);
  assert.equal(
    expandSegments(escaped.source, escaped).segments[0]?.url,
    "https://cdn.example.com/dash/a$b-1.m4s",
  );
});

test("ISO 8601 duration parsing", () => {
  const mk = (d: string): string => `<MPD mediaPresentationDuration="${d}"><Period/></MPD>`;
  assert.equal(parseMpd(mk("PT1H2M3.5S"), BASE).duration, 3723.5);
  assert.equal(parseMpd(mk("PT10S"), BASE).duration, 10);
  assert.equal(parseMpd(mk("P0Y0M0DT0H3M0.00S"), BASE).duration, 180);
  assert.equal(parseMpd(mk("P1DT2H"), BASE).duration, 86400 + 7200);
  // Period@duration takes precedence over mediaPresentationDuration.
  const mpd = parseMpd(
    `<MPD mediaPresentationDuration="PT99S"><Period duration="PT4S"/></MPD>`,
    BASE,
  );
  assert.equal(mpd.duration, 4);
});

test("type=dynamic sets isLive", () => {
  const mpd = parseMpd(`<MPD type="dynamic" minimumUpdateDuration="PT2S"><Period/></MPD>`, BASE);
  assert.equal(mpd.isLive, true);
});

test("ContentProtection sets hasDrm (and clear schemes do not)", () => {
  const drmXml = `<MPD mediaPresentationDuration="PT2S"><Period>
  <AdaptationSet mimeType="video/mp4">
    <ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"/>
    <SegmentTemplate timescale="1" duration="1" media="s-$Number$.m4s"/>
    <Representation id="v" bandwidth="1"/>
  </AdaptationSet>
</Period></MPD>`;
  const drm = parseMpd(drmXml, BASE);
  assert.equal(drm.hasDrm, true);
  assert.equal(drm.representations[0]?.hasDrm, true);

  const clearXml = `<MPD><Period>
  <AdaptationSet mimeType="video/mp4">
    <ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="clear"/>
    <Representation id="v" bandwidth="1"><BaseURL>v.mp4</BaseURL></Representation>
  </AdaptationSet>
</Period></MPD>`;
  const clear = parseMpd(clearXml, BASE);
  assert.notEqual(clear.hasDrm, true);
  assert.notEqual(clear.representations[0]?.hasDrm, true);
});

test("quoted attributes with spaces and commas survive the XML reader", () => {
  const xml = `<MPD mediaPresentationDuration="PT2S">
  <Period>
    <AdaptationSet mimeType="video/mp4" codecs="avc1.4d401f, mp4a.40.2" label="Main (1080p, EN)">
      <SegmentTemplate timescale="1" duration="1" media="s-$Number$.m4s"/>
      <Representation id="v" bandwidth="1"/>
    </AdaptationSet>
  </Period>
</MPD>`;
  const rep = parseMpd(xml, BASE).representations[0];
  assert.ok(rep);
  // Comma+space inside the quoted codecs value must not truncate it.
  assert.equal(rep.codecs, "avc1.4d401f, mp4a.40.2");
  // Muxed heuristic sees both audio and video codecs.
  assert.equal(rep.kind, "muxed");
});

test("SegmentTemplate attribute merge: Representation wins over AdaptationSet", () => {
  const xml = `<MPD mediaPresentationDuration="PT4S">
  <Period>
    <AdaptationSet mimeType="video/mp4">
      <SegmentTemplate timescale="2" duration="2" media="as-$Number$.m4s" initialization="as-init.mp4"/>
      <Representation id="r1" bandwidth="1">
        <SegmentTemplate media="rep-$Number$.m4s"/>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;
  const rep = parseMpd(xml, BASE).representations[0];
  assert.ok(rep);
  assert.equal(rep.source.kind, "template");
  const { init, segments } = expandSegments(rep.source, rep);
  // media overridden at Representation level; timescale/duration inherited.
  assert.equal(segments.length, 4); // 4s period / (2/2 = 1s per segment)
  assert.equal(segments[0]?.url, "https://cdn.example.com/dash/rep-1.m4s");
  assert.equal(init?.url, "https://cdn.example.com/dash/as-init.mp4");
});

test("subtitle AdaptationSets become DashSubtitleTrack (BaseURL-backed only)", () => {
  const xml = `<MPD mediaPresentationDuration="PT2S">
  <Period>
    <AdaptationSet mimeType="text/vtt" lang="en">
      <Role schemeIdUri="urn:scte:dash:role:2014" value="subtitle"/>
      <Representation id="sub-en" bandwidth="1000">
        <BaseURL>subs/en.vtt</BaseURL>
      </Representation>
    </AdaptationSet>
    <AdaptationSet mimeType="application/ttml+xml" lang="fr" label="French (US)">
      <Representation id="sub-fr" bandwidth="1000">
        <BaseURL>subs/fr.ttml</BaseURL>
      </Representation>
      <Representation id="sub-fr-seg" bandwidth="1000">
        <SegmentTemplate timescale="1" duration="1" media="subs/fr/$Number$.ttml"/>
      </Representation>
    </AdaptationSet>
    <AdaptationSet mimeType="video/mp4">
      <SegmentTemplate timescale="1" duration="1" media="s-$Number$.m4s"/>
      <Representation id="v" bandwidth="1"/>
    </AdaptationSet>
  </Period>
</MPD>`;
  const mpd = parseMpd(xml, BASE);
  assert.equal(mpd.representations.length, 1);
  assert.equal(mpd.subtitles.length, 2);

  const [en, fr] = mpd.subtitles;
  assert.ok(en && fr);
  assert.equal(en.id, "sub-en");
  assert.equal(en.language, "en");
  assert.equal(en.url, "https://cdn.example.com/dash/subs/en.vtt");
  assert.equal(en.format, "vtt");
  assert.equal(fr.language, "fr");
  assert.equal(fr.label, "French (US)");
  assert.equal(fr.url, "https://cdn.example.com/dash/subs/fr.ttml");
  assert.equal(fr.format, "ttml");
});

test("only the first Period is parsed", () => {
  const xml = `<MPD mediaPresentationDuration="PT10S">
  <Period id="p1">
    <AdaptationSet mimeType="video/mp4">
      <SegmentTemplate timescale="1" duration="1" media="p1-$Number$.m4s"/>
      <Representation id="first" bandwidth="1"/>
    </AdaptationSet>
  </Period>
  <Period id="p2">
    <AdaptationSet mimeType="video/mp4">
      <SegmentTemplate timescale="1" duration="1" media="p2-$Number$.m4s"/>
      <Representation id="second" bandwidth="1"/>
    </AdaptationSet>
  </Period>
</MPD>`;
  const mpd = parseMpd(xml, BASE);
  assert.equal(mpd.representations.length, 1);
  assert.equal(mpd.representations[0]?.id, "first");
});

test("namespace-prefixed elements parse like bare ones", () => {
  const xml = `<mpd:MPD xmlns:mpd="urn:mpeg:dash:schema:mpd:2011" mediaPresentationDuration="PT1S">
  <mpd:Period>
    <mpd:AdaptationSet mimeType="video/mp4">
      <mpd:SegmentTemplate timescale="1" duration="1" media="s-$Number$.m4s"/>
      <mpd:Representation id="v" bandwidth="1"/>
    </mpd:AdaptationSet>
  </mpd:Period>
</mpd:MPD>`;
  const rep = parseMpd(xml, BASE).representations[0];
  assert.ok(rep);
  assert.equal(rep.id, "v");
  assert.equal(rep.source.kind, "template");
});

test("expandSegments: single and list sources, and template throw", () => {
  const single: DashSegmentSource = {
    kind: "single",
    url: "https://cdn.example.com/dash/v.mp4",
    byteRange: { length: 100, offset: 0 },
  };
  const out = expandSegments(single, { id: "v", bandwidth: 1 });
  assert.equal(out.init, undefined);
  assert.deepEqual(out.segments, [
    { url: "https://cdn.example.com/dash/v.mp4", byteRange: { length: 100, offset: 0 } },
  ]);

  const list: DashSegmentSource = {
    kind: "list",
    init: { url: "https://cdn.example.com/dash/i.mp4" },
    segments: [{ url: "https://cdn.example.com/dash/1.m4s" }],
  };
  const listed = expandSegments(list, { id: "v" });
  assert.equal(listed.segments.length, 1);
  assert.equal(listed.init?.url, "https://cdn.example.com/dash/i.mp4");

  // No timeline and no duration info: refuse to guess.
  const bare: DashSegmentSource = {
    kind: "template",
    mediaTemplate: "https://cdn.example.com/dash/s-$Number$.m4s",
    timescale: 1,
    startNumber: 1,
  };
  assert.throws(
    () => expandSegments(bare, { id: "v" }),
    /cannot expand live\/undefined DASH segments/,
  );
});

test("non-MPD input throws 'not an MPD document'", () => {
  assert.throws(() => parseMpd("<html><body/></html>", BASE), /not an MPD document/);
  assert.throws(() => parseMpd("", BASE), /not an XML document/);
  assert.throws(() => parseMpd("total garbage", BASE), /not an XML document/);
});
