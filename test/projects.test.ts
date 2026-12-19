import { describe, expect, it } from "vitest";
import { forgetProject, parseProjectList, selectProject, trackedProjects } from "../lib/projects.ts";

describe("research project list", () => {
  it("parses a JSON list of ids, dropping blanks and duplicates", () => {
    expect(parseProjectList("")).toEqual([]);
    expect(parseProjectList(undefined)).toEqual([]);
    expect(parseProjectList('["a", " b ", "", "a"]')).toEqual(["a", "b"]);
    expect(parseProjectList("a,b")).toMatch(/Not JSON/);
    expect(parseProjectList('{"a": 1}')).toMatch(/JSON list/);
  });

  it("always tracks the active project", () => {
    expect(trackedProjects("a", [])).toEqual(["a"]);
    expect(trackedProjects("a", ["b", "a"])).toEqual(["b", "a"]);
    expect(trackedProjects(undefined, ["b"])).toEqual(["b"]);
  });

  it("selecting a project makes it active and keeps the previous one tracked", () => {
    // Upgrading from a single `project` setting: the old project stays live.
    expect(selectProject("a", [], "b")).toEqual({ project: "b", projects: ["a", "b"] });
    expect(selectProject("b", ["a", "b"], "a")).toEqual({ project: "a", projects: ["a", "b"] });
    expect(selectProject(undefined, [], "a")).toEqual({ project: "a", projects: ["a"] });
  });

  it("forgetting the active project activates the first one left", () => {
    expect(forgetProject("a", ["a", "b"], "b")).toEqual({ project: "a", projects: ["a"] });
    expect(forgetProject("a", ["a", "b"], "a")).toEqual({ project: "b", projects: ["b"] });
    expect(forgetProject("a", ["a"], "a")).toEqual({ project: null, projects: [] });
  });
});
