# TypeScript and JavaScript

Version: read `typescript` in `package.json`, `target` and `lib` in `tsconfig.json`, and `engines` in `package.json` (or `.nvmrc`). Browser code is limited by the browsers the project supports.

## Simple by default

- `const` first, `let` when the value changes, no `var`.
- ES modules and named functions. A class only when state and behaviour belong together.
- `map`, `filter`, `some`, `find` for transforms; `for...of` when there are side effects or `await`.
- Destructuring, spread, template literals.
- `??` for defaults and `?.` for optional access (ES2020, TypeScript 3.7). `||` also replaces `0`, `''` and `false`.
- `===` and `!==`. `value == null` is the accepted short check for `null` or `undefined`, if the linter allows it.
- `structuredClone(value)` for deep copies (Node 17).
- `toSorted`, `toReversed`, `toSpliced` (ES2023, Node 20) instead of copy then mutate.
- `Object.groupBy` and `Map.groupBy` (ES2024, Node 21).

## Errors

- Throw `Error` objects, never strings.
- Add context and keep the cause: `new Error(message, { cause })` (ES2022, Node 16.9).
- A caught value is `unknown` under `strict` (TypeScript 4.4). Narrow with `instanceof` before use.
- Catch only where you can handle, add context or report. No empty `catch`.
- Every promise is awaited, returned or has a `catch`.
- Inside `try`, write `return await promise`, or the `catch` does not see the rejection.

## Types and data

- Enable `strict`. Do not weaken it to silence an error.
- Let inference work; annotate exported functions and public shapes.
- `unknown` instead of `any`. Validate external data at the boundary; types do not exist at run time.
- Discriminated unions instead of several optional fields and flags.
- `satisfies` checks a value and keeps its narrow type (TypeScript 4.9).
- Union of literals instead of `enum` for new code, unless the repo uses enums.
- `Map` and `Set` for keys that are added and removed, or are not strings.

```ts
type Result =
  | { ok: true; value: string }
  | { ok: false; error: Error };

function unwrap(result: Result): string {
  if (result.ok) return result.value;
  throw result.error;
}
```

## Concurrency

- Independent waits: `Promise.all`. Need every outcome: `Promise.allSettled`.
- `Promise.all` does not cancel the other operations when one fails. Give them a shared `AbortController` signal and call `abort()` in the `catch`.
- Timeouts: `AbortSignal.timeout(ms)` (Node 17.3).
- Unbounded `Promise.all` over a large list can exhaust sockets or memory. Limit it in batches.
- `await` between read and write of shared state allows races, even with one thread.
- CPU-heavy work blocks the event loop. Move it to a worker (`node:worker_threads`, Web Workers).

## Efficiency traps

| Slow | Use |
|---|---|
| `find` or `includes` inside a loop over large data | Build a `Map` or `Set` once |
| `await` in a loop for independent calls | `Promise.all` in batches |
| `{ ...acc, [k]: v }` inside `reduce` | Mutate one local object, or `Object.fromEntries` |
| `readFileSync` in a server request | `node:fs/promises` |
| Reading a huge file at once | Streams |

## Typical excess

- Class with only static methods -> module with functions.
- Getter and setter that only read and write -> plain property.
- Wrapper `new Promise` around a promise -> `async` function or the promise itself.
- Utility dependency for one function -> built-in (`structuredClone`, `Object.groupBy`, `Array.prototype.flat`).

```ts
const load = (id: string): Promise<string> => Promise.resolve(id);

// Excess
function getExcess(id: string): Promise<string> {
  return new Promise((resolve, reject) => {
    load(id).then(resolve).catch(reject);
  });
}

// Simple
function getSimple(id: string): Promise<string> {
  return load(id);
}
```

## Tooling

There is no official formatter or linter. Use what the repo has.

- Types: `tsc --noEmit`.
- Format and lint: commonly Prettier and ESLint with typescript-eslint, or Biome.
- Tests: the repo's runner; `node:test` is built in (stable in Node 20).
- Profiler: `node --cpu-prof`, `node --inspect` with browser DevTools.

## Sources

- https://www.typescriptlang.org/docs/handbook/
- https://www.typescriptlang.org/tsconfig/
- https://developer.mozilla.org/en-US/docs/Web/JavaScript
- https://tc39.es/ecma262/
- https://nodejs.org/api/
