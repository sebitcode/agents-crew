---
name: simple-code
description: Write and review code that is As Simple As Possible, idiomatic and efficient. Use when writing, changing, refactoring or reviewing code, when choosing a design pattern or abstraction, when code looks over-engineered, or when something is slow. Guides for TypeScript, JavaScript, Python, Go, Rust, Java and C#.
---

# Simple code

Write the least code that fully solves the problem, in the way the language intends.

## Before you write

1. Detect the language, its version and the framework from the project files (for example `package.json`, `tsconfig.json`, `pyproject.toml`, `go.mod`, `Cargo.toml`, `pom.xml`, `build.gradle`, `*.csproj`, `global.json`).
2. Read only the matching guide:
   - TypeScript or JavaScript: [references/typescript.md](references/typescript.md)
   - Python: [references/python.md](references/python.md)
   - Go: [references/go.md](references/go.md)
   - Rust: [references/rust.md](references/rust.md)
   - Java: [references/java.md](references/java.md)
   - C#: [references/csharp.md](references/csharp.md)
3. Never suggest a feature newer than the version the project targets. Version unknown: use long established features, or ask.
4. No guide for the language: follow the repo and the official docs, and say that there is no guide.

When sources disagree, use this order:

1. Conventions of the repo.
2. Official language guide.
3. General advice, including this skill.

## Five questions, in order

Stop at the first answer that solves the task.

1. Is it needed? Code that is not written has no bugs.
2. Is it already in the repo? Search, then reuse or extend it.
3. Is it in the language, the standard library or an installed dependency?
4. Is a direct function enough?
5. Use a pattern only if it solves a problem that exists now **and** leaves the code simpler.

## Efficiency

Measure first. Without a number there is no problem to fix yet. An obvious waste, such as a query inside a loop, needs no benchmark.

Look for gains in this order:

1. Algorithm and data structure.
2. I/O and round trips: batch, cache, stream, run independent waits together.
3. Allocations and copies.
4. Micro-tuning, last.

Measure again after the change. Keep an optimisation only when the gain matters to the user and pays for the added complexity. Say what you measured.

## Excess to flag

- Interface or abstract class with one implementation and no test or boundary that needs it.
- Layer that only passes calls through.
- Config option that nobody changes.
- Abstraction, hook or parameter added just in case.
- Dependency that a few clear lines or the standard library can replace.
- Pattern whose name is the only thing it adds.

In a review, report each one as: location, what is excess, the simpler form. Do not report matters of taste as defects. Do not refactor code outside the task unless asked.

## Limits

Simple never means less safe. Do not cut:

- Validation of input at trust boundaries.
- Security checks.
- Error handling.
- Accessibility.
- Concurrency protection.
- Compatibility that users or callers depend on.
- Tests.

Shorter is not simpler if it is harder to read. Prefer the clear loop to the clever one-liner.

## Check the result

Writing code: run the linter and tests that the project already uses, and format only the files you may edit. Reviewing: use check-only commands that change no file. The guide lists the usual tools. Do not add a tool to the project unless asked.
