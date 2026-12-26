import { defineConfig } from "vitepress";
import { withMermaid } from "vitepress-plugin-mermaid";

// Served from https://dref360.github.io/bb-hypothesis/ by .github/workflows/docs.yml.
// DOCS_BASE overrides the path, e.g. for a custom domain ("/").
const base = process.env.DOCS_BASE ?? "/bb-hypothesis/";

export default withMermaid(
  defineConfig({
    title: "bb Hypothesis",
    description:
      "Turn pre-registered GitHub issues into agent-run ML experiments, with a locked success bar, protected evaluation, a GPU-hour budget, and a verdict on every issue.",
    base,
    cleanUrls: true,
    lastUpdated: true,
    vite: {
      // In dev, Vite serves mermaid unbundled and its CommonJS dependencies
      // (fastdom, dayjs, ...) fail to import. Pre-bundling them fixes the blank page.
      optimizeDeps: { include: ["mermaid"] },
    },
    head: [["link", { rel: "icon", type: "image/svg+xml", href: `${base}flask.svg` }]],
    themeConfig: {
      logo: "/flask.svg",
      nav: [
        { text: "Why", link: "/guide/why" },
        { text: "Get started", link: "/guide/getting-started" },
        { text: "Machines", link: "/guide/machines" },
        { text: "Reference", link: "/reference" },
      ],
      sidebar: [
        {
          text: "Introduction",
          items: [
            { text: "Why bb Hypothesis", link: "/guide/why" },
            { text: "How it works", link: "/guide/how-it-works" },
          ],
        },
        {
          text: "Guides",
          items: [
            { text: "Get started", link: "/guide/getting-started" },
            { text: "Write a hypothesis", link: "/guide/writing-hypotheses" },
            { text: "Sub-projects, commands and GPUs", link: "/guide/subprojects" },
            { text: "Add machines to the pool", link: "/guide/machines" },
            { text: "Several research projects", link: "/guide/projects" },
          ],
        },
        {
          text: "Reference",
          items: [{ text: "Commands, settings, RESEARCH.md", link: "/reference" }],
        },
      ],
      socialLinks: [{ icon: "github", link: "https://github.com/Dref360/bb-hypothesis" }],
      editLink: {
        pattern: "https://github.com/Dref360/bb-hypothesis/edit/main/docs/:path",
        text: "Edit this page on GitHub",
      },
      search: { provider: "local" },
      outline: [2, 3],
    },
  }),
);
