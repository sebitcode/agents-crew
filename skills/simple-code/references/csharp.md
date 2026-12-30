# C#

Version: read `TargetFramework` and `LangVersion` in the `.csproj` or `Directory.Build.props`, and `global.json`. The default language version follows the target framework (.NET 8: C# 12, .NET 9: C# 13, .NET 10: C# 14, .NET 11: C# 15).

## Simple by default

- `using` declarations (C# 8).
- `switch` expressions and property patterns (C# 8); `is not null` (C# 9).
- `record` for data with value equality (C# 9).
- File-scoped namespaces, `global using` (C# 10).
- `required` members, raw string literals (C# 11).
- Primary constructors, collection expressions `[1, 2]` (C# 12).
- `field` keyword in property accessors (C# 14).
- Auto-properties; LINQ for queries, a loop for side effects.

## Errors

- Throw specific exceptions. Catch what you can handle.
- Rethrow with `throw;`, not `throw ex;`, to keep the stack trace.
- Guard arguments: `ArgumentNullException.ThrowIfNull` (.NET 6), `ArgumentException.ThrowIfNullOrEmpty` (.NET 7).
- `TryParse` and `TryGetValue` for expected failures.
- Dispose what you own; `await using` for `IAsyncDisposable` (C# 8).

## Types and data

- Enable nullable reference types (C# 8). Fix warnings instead of hiding them with `!`. Still validate external input; the annotations are not enforced at run time.
- `record struct` (C# 10) or `readonly struct` for small values.
- Expose `IReadOnlyList<T>` or `IEnumerable<T>` when callers must not change the data.
- `decimal` for money. `DateTimeOffset` for points in time.

```csharp
static class Guard
{
    public static string Describe(int? count) => count switch // C# 9 patterns
    {
        null => "unknown",
        0 => "empty",
        > 0 and < 10 => "few",
        _ => "many",
    };
}
```

## Concurrency

- `async` all the way. No `.Result` or `.Wait()` on incomplete tasks.
- No `async void`, except event handlers.
- Accept and pass a `CancellationToken`.
- Independent waits: `Task.WhenAll`. Bounded parallel async work: `Parallel.ForEachAsync` (.NET 6).
- `lock` cannot contain `await`; use `SemaphoreSlim`. `System.Threading.Lock` (.NET 9, C# 13).
- `ConfigureAwait(false)` in general-purpose libraries.
- Await a `ValueTask` only once.

## Efficiency traps

| Slow | Use |
|---|---|
| `s += part` in a loop | `StringBuilder` or `string.Join` |
| `List.Contains` in a large loop | `HashSet<T>` or `Dictionary` |
| `Count() > 0` on a query | `Any()` |
| Enumerating an `IEnumerable` twice | `ToList()` once |
| `ContainsKey` then indexer | `TryGetValue` |
| `new HttpClient()` per request | A long-lived client with `PooledConnectionLifetime` set, or `IHttpClientFactory` |
| Filtering in memory after `ToList()` in EF Core | Filter in the query before `ToList()` |
| `Dictionary` built once, read many times | `FrozenDictionary` (.NET 8); costly to create |

## Typical excess

- Interface with one implementation and no test double -> the class.
- Repository over EF Core that only forwards calls -> use `DbContext`.
- Mediator or mapper library for a few direct calls -> call the method, map by hand.
- `async` method that only returns one other task -> may return the task; keep `async` inside `using` or `try`.

```csharp
class Totals
{
    // Excess
    public int SumExcess(List<int> values)
    {
        var sum = 0;
        for (var i = 0; i < values.Count; i++) sum += values[i];
        return sum;
    }

    // Simple (System.Linq; throws on overflow, the loop above wraps by default)
    public int Sum(List<int> values) => values.Sum();
}
```

## Tooling

- Format: `dotnet format` (.NET 6 SDK), with `.editorconfig`.
- Lint: built-in Roslyn analyzers.
- Tests: `dotnet test` with the repo's framework.
- Benchmarks: BenchmarkDotNet.
- Profiler: `dotnet-trace`, `dotnet-counters`, or the Visual Studio profiler.

## Sources

- https://learn.microsoft.com/dotnet/csharp/
- https://learn.microsoft.com/dotnet/csharp/language-reference/
- https://learn.microsoft.com/dotnet/fundamentals/code-analysis/overview
- https://learn.microsoft.com/dotnet/core/diagnostics/
- https://learn.microsoft.com/dotnet/standard/design-guidelines/
