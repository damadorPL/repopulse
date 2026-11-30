import { describe, expect, it } from "vitest";

import { isTrackMode, trackingSummary, tracksSomething } from "./track-modes";

describe(isTrackMode, () => {
  it("recognizes valid TrackMode values and rejects others", () => {
    expect(isTrackMode("RELEASES")).toBeTruthy();
    expect(isTrackMode("TAGS_AND_COMMITS")).toBeTruthy();
    expect(isTrackMode("NONE")).toBeTruthy();
    expect(isTrackMode("COMMITS_ONLY")).toBeFalsy();
    expect(isTrackMode("")).toBeFalsy();
  });
});

describe(tracksSomething, () => {
  it("requires either a release mode other than NONE or trackPaths=true", () => {
    expect(tracksSomething("RELEASES", false)).toBeTruthy();
    expect(tracksSomething("TAGS_AND_COMMITS", false)).toBeTruthy();
    expect(tracksSomething("NONE", true)).toBeTruthy();
    expect(tracksSomething("NONE", false)).toBeFalsy();
  });
});

describe(trackingSummary, () => {
  it("formats human-readable summaries of tracked sources and pre-releases", () => {
    expect(trackingSummary("RELEASES", false, false)).toBe("Releases only");
    expect(trackingSummary("TAGS_AND_COMMITS", true, true)).toBe(
      "Releases + tags · Files / folders · Includes pre-releases",
    );
    expect(trackingSummary("NONE", true, true)).toBe("Files / folders");
  });
});
