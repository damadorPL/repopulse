import { describe, expect, it } from "vitest";

import { mapGitHubProfileToUser } from "./github-profile";

describe(mapGitHubProfileToUser, () => {
  it("coerces numeric GitHub profile IDs to strings", () => {
    expect(
      mapGitHubProfileToUser({
        id: 16_166_558,
        login: "damadorPL",
        name: "Krzysztof Radzikowski",
        email: "krzysztof@example.com",
        avatar_url: "https://avatars.githubusercontent.com/u/16166558?v=4",
      }),
    ).toStrictEqual({
      githubId: "16166558",
      githubLogin: "damadorPL",
      name: "Krzysztof Radzikowski",
      email: "krzysztof@example.com",
      image: "https://avatars.githubusercontent.com/u/16166558?v=4",
    });
  });

  it("handles string profile IDs and missing optional fields", () => {
    expect(
      mapGitHubProfileToUser({
        id: "42",
        login: "",
        name: null,
        email: null,
        avatar_url: "",
      }),
    ).toStrictEqual({
      githubId: "42",
      githubLogin: null,
      name: "",
      email: "42+user@users.noreply.github.com",
      image: undefined,
    });
  });

  it("uses numeric ID and login for fallback noreply email when email is missing", () => {
    expect(
      mapGitHubProfileToUser({
        id: 12_345,
        login: "octocat",
        name: null,
        email: undefined,
        avatar_url: null,
      }),
    ).toStrictEqual({
      githubId: "12345",
      githubLogin: "octocat",
      name: "octocat",
      email: "12345+octocat@users.noreply.github.com",
      image: undefined,
    });
  });
});
