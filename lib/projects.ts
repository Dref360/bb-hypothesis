// The research projects the plugin tracks. The `project` setting is the active
// one (the board shows it, the CLI defaults to it); `projects` lists every
// tracked project. All of them are auto-claimed and monitored.

/** Parse the `projects` setting: a JSON array of bb project ids. Returns an error message when invalid. */
export function parseProjectList(raw: string | undefined): string[] | string {
  const text = (raw ?? "").trim();
  if (text === "") return [];
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return 'Not JSON: use a list like ["proj_a", "proj_b"].';
  }
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    return 'Use a JSON list of project ids, like ["proj_a", "proj_b"].';
  }
  return unique(value.map((item) => item.trim()).filter((item) => item !== ""));
}

/** Every tracked project: the listed ones in order, plus the active one if it is missing. */
export function trackedProjects(active: string | undefined, listed: string[]): string[] {
  return unique([...listed, ...(active ? [active] : [])]);
}

/** Settings after switching the board to `projectId`: it becomes active and stays tracked. */
export function selectProject(active: string | undefined, listed: string[], projectId: string): { project: string; projects: string[] } {
  return { project: projectId, projects: trackedProjects(projectId, trackedProjects(active, listed)) };
}

/** Settings after no longer tracking `projectId`. Forgetting the active project activates the first one left. */
export function forgetProject(active: string | undefined, listed: string[], projectId: string): { project: string | null; projects: string[] } {
  const projects = trackedProjects(active, listed).filter((id) => id !== projectId);
  const project = active && active !== projectId ? active : (projects[0] ?? null);
  return { project, projects };
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}
