import { afterAll, expect, test } from "bun:test";
import { $ } from "bun";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { matchesPathPattern, stripFrontmatter } from "../lint.ts";

const work = mkdtempSync(join(tmpdir(), "folder2website-lint-"));
const generator = join(import.meta.dir, "..", "index.ts");
const run = (...args: string[]) => $`${process.execPath} run ${generator} ${args}`.nothrow().quiet();
afterAll(() => rmSync(work, { recursive: true, force: true }));

test("planted defect: forbidden term reports exact file:line:col (skipping front matter) and exits 1", async () => {
  const docs = join(work, "planted");
  await Bun.write(join(docs, "manifest.json"), JSON.stringify({
    name: "Widget Docs",
    readme_site: {
      lint: {
        forbidden: [
          {
            id: "no-codename",
            pattern: "\\bProject\\s+Zephyr\\b",
            message: "Use the public product name instead of Project Zephyr.",
          },
          {
            pattern: "\\bTODO\\b",
            flags: "",
            message: "Remove leftover TODO markers.",
          },
        ],
      },
    },
  }));
  await Bun.write(join(docs, "README.md"), `# Widget Docs

Welcome to the guide.

- [Overview](overview.md)
`);
  // Front matter mentions "Project Zephyr" on line 2 and "TODO" on line 3;
  // both must be skipped while preserving 1-based line numbers from the top of the file.
  await Bun.write(join(docs, "overview.md"), `---
title: Project Zephyr Overview
description: TODO remove later
---
# Overview

This page mentions project zephyr once, and Project Zephyr twice.
Also a TODO marker and a lowercase todo word.
`);

  const r = await run(docs, "--check", "--json");
  expect(r.exitCode).toBe(1);
  const out = JSON.parse(r.stdout.toString());
  expect(out.summary).toEqual({ errors: 3, warnings: 0, total: 3, files: 1 });
  expect(out.diagnostics).toEqual([
    {
      code: "f2w/lint/no-codename",
      severity: "error",
      file: "overview.md",
      line: 7,
      column: 20,
      message: "Use the public product name instead of Project Zephyr.",
    },
    {
      code: "f2w/lint/no-codename",
      severity: "error",
      file: "overview.md",
      line: 7,
      column: 45,
      message: "Use the public product name instead of Project Zephyr.",
    },
    {
      code: "f2w/lint/forbidden",
      severity: "error",
      file: "overview.md",
      line: 8,
      column: 8,
      message: "Remove leftover TODO markers.",
    },
  ]);

  const pretty = await run(docs, "--check");
  expect(pretty.exitCode).toBe(1);
  expect(pretty.stdout.toString()).toContain("overview.md:7:20  error  f2w/lint/no-codename");
  expect(pretty.stdout.toString()).toContain("overview.md:8:8  error  f2w/lint/forbidden");
  expect(pretty.stdout.toString()).toContain("check: 3 error(s), 0 warning(s) in 1 file(s)");
});

test("allow paths and globs exempt matching files from forbidden rules", async () => {
  const docs = join(work, "allow");
  await Bun.write(join(docs, "manifest.json"), JSON.stringify({
    name: "Allow Test",
    lint: {
      forbidden: [
        {
          id: "no-secret-token",
          pattern: "X-INTERNAL-KEY",
          message: "Do not expose internal header names in public docs.",
          allow: ["docs/security.md", "developers/*"],
        },
      ],
    },
  }));
  await Bun.write(join(docs, "README.md"), `# Home

- [Security](docs/security.md)
- [API](developers/api.md)
- [Guide](guides/start.md)
`);
  await Bun.write(join(docs, "docs", "security.md"), "# Security\n\nRotate X-INTERNAL-KEY quarterly.\n");
  await Bun.write(join(docs, "developers", "api.md"), "# API\n\nSend X-INTERNAL-KEY in local tests.\n");
  await Bun.write(join(docs, "guides", "start.md"), "# Start\n\nNever paste X-INTERNAL-KEY here.\n");

  const r = await run(docs, "--check", "--json");
  expect(r.exitCode).toBe(1);
  const out = JSON.parse(r.stdout.toString());
  expect(out.diagnostics).toEqual([
    {
      code: "f2w/lint/no-secret-token",
      severity: "error",
      file: "guides/start.md",
      line: 3,
      column: 13,
      message: "Do not expose internal header names in public docs.",
    },
  ]);
  expect(out.summary).toEqual({ errors: 1, warnings: 0, total: 1, files: 1 });
});

test("required rules report at line 1 col 1 when missing and pass when present", async () => {
  const docs = join(work, "required");
  await Bun.write(join(docs, "manifest.json"), JSON.stringify({
    name: "Required Test",
    readme_site: {
      lint: {
        required: [
          {
            id: "has-summary",
            pattern: "^## Summary\\b",
            flags: "m",
            message: "Guides should include a Summary section.",
            files: ["guides/*"],
          },
          {
            pattern: "WidgetCorp",
            message: "Mention WidgetCorp on every page.",
          },
        ],
      },
    },
  }));
  await Bun.write(join(docs, "README.md"), `# Home

WidgetCorp documentation.

- [Good Guide](guides/good.md)
- [Incomplete Guide](guides/incomplete.md)
`);
  await Bun.write(join(docs, "guides", "good.md"), `# Good Guide

## Summary

WidgetCorp quickstart.
`);
  await Bun.write(join(docs, "guides", "incomplete.md"), `# Incomplete Guide

Just some notes without the required heading or brand.
`);

  const r = await run(docs, "--check", "--json");
  // Default severity for required rules is "warn", so --check exits 0.
  expect(r.exitCode).toBe(0);
  const out = JSON.parse(r.stdout.toString());
  expect(out.summary).toEqual({ errors: 0, warnings: 2, total: 2, files: 1 });
  expect(out.diagnostics).toEqual([
    {
      code: "f2w/lint/has-summary",
      severity: "warn",
      file: "guides/incomplete.md",
      line: 1,
      column: 1,
      message: "Guides should include a Summary section.",
    },
    {
      code: "f2w/lint/required",
      severity: "warn",
      file: "guides/incomplete.md",
      line: 1,
      column: 1,
      message: "Mention WidgetCorp on every page.",
    },
  ]);
});

test("--lint-config loads repeatable external JSON files outside the repo and merges with manifest rules", async () => {
  const docs = join(work, "external-repo");
  const externalDir = mkdtempSync(join(tmpdir(), "folder2website-ext-lint-"));
  try {
    const extConfigA = join(externalDir, "private-accounts.json");
    const extConfigB = join(externalDir, "wrapped-rules.json");

    await Bun.write(join(docs, "manifest.json"), JSON.stringify({
      name: "Merged Lint",
      readme_site: {
        lint: {
          forbidden: [
            {
              id: "from-manifest",
              pattern: "\\bLegacyTool\\b",
              message: "Replace LegacyTool with NewTool.",
            },
          ],
        },
      },
    }));
    await Bun.write(extConfigA, JSON.stringify({
      forbidden: [
        {
          id: "private-client",
          pattern: "\\bCobalt\\s+Industries\\b",
          message: "Do not name private client accounts in public docs.",
          severity: "error",
        },
      ],
    }));
    await Bun.write(extConfigB, JSON.stringify({
      lint: {
        required: [
          {
            id: "license-notice",
            pattern: "MIT License",
            message: "README must mention MIT License.",
            severity: "warn",
            files: ["README.md"],
          },
        ],
      },
    }));

    await Bun.write(join(docs, "README.md"), `# Public Docs

Migrating from LegacyTool for Cobalt Industries.
`);

    const r = await run(docs, "--check", "--json", "--lint-config", extConfigA, "--lint-config", extConfigB);
    expect(r.exitCode).toBe(1);
    const out = JSON.parse(r.stdout.toString());
    expect(out.summary).toEqual({ errors: 2, warnings: 1, total: 3, files: 1 });
    expect(out.diagnostics).toEqual([
      {
        code: "f2w/lint/license-notice",
        severity: "warn",
        file: "README.md",
        line: 1,
        column: 1,
        message: "README must mention MIT License.",
      },
      {
        code: "f2w/lint/from-manifest",
        severity: "error",
        file: "README.md",
        line: 3,
        column: 16,
        message: "Replace LegacyTool with NewTool.",
      },
      {
        code: "f2w/lint/private-client",
        severity: "error",
        file: "README.md",
        line: 3,
        column: 31,
        message: "Do not name private client accounts in public docs.",
      },
    ]);
  } finally {
    rmSync(externalDir, { recursive: true, force: true });
  }
});

test("helpers: stripFrontmatter and matchesPathPattern handle edge cases", () => {
  expect(stripFrontmatter("# Plain\nBody")).toEqual({ body: "# Plain\nBody", lineOffset: 0 });
  expect(stripFrontmatter("---\r\ntitle: Hi\r\n---\r\n# Heading")).toEqual({ body: "# Heading", lineOffset: 3 });
  expect(stripFrontmatter("---\n---\n# Empty FM")).toEqual({ body: "# Empty FM", lineOffset: 2 });

  expect(matchesPathPattern("docs/security.md", "docs/security.md")).toBe(true);
  expect(matchesPathPattern("docs/security.md", "docs/other.md")).toBe(false);
  expect(matchesPathPattern("developers/api.md", "developers/*")).toBe(true);
  expect(matchesPathPattern("developers/v2/api.md", "developers/*")).toBe(false);
  expect(matchesPathPattern("developers/v2/api.md", "developers/**")).toBe(true);
  expect(matchesPathPattern("developers/v2/api.md", "developers/")).toBe(true);
  expect(matchesPathPattern("developers/v2/api.md", "developers")).toBe(true);
  expect(matchesPathPattern("developers-guide.md", "developers")).toBe(false);
});
