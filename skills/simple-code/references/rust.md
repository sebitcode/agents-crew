# Rust

Version: read `edition` and `rust-version` in `Cargo.toml`, and `rust-toolchain.toml` if present.

## Simple by default

- Functions, structs and enums. A trait when there are several implementations or a real boundary.
- Borrow in parameters (`&str`, `&[T]`), own in struct fields.
- Iterator adapters for a clear transform; `for` for side effects or complex control flow.
- `?` to pass errors up. `let ... else` for early exit (1.65). `if let` chains (1.88, edition 2024).
- `derive` for `Debug`, `Clone`, `PartialEq`, `Default`.
- `std::sync::LazyLock` for lazy statics (1.80), `OnceLock` (1.70).

## Errors

- `Result` for failures the caller can handle; `panic!` for broken invariants.
- No `unwrap` on input or I/O. `expect` states why the value must exist.
- Libraries: a concrete error enum that implements `std::error::Error`. Applications: one error type with context. Use `thiserror` or `anyhow` only if the project has them or the user agrees.

```rust
use std::num::ParseIntError;

pub fn parse_port(text: Option<&str>) -> Result<u16, ParseIntError> {
    let Some(text) = text else {
        return Ok(8080); // let-else, 1.65
    };
    text.trim().parse()
}
```

## Types and data

- Enums for states that exclude each other, instead of flags and `Option` fields.
- A newtype when two values of the same type must not be mixed.
- `Option` instead of sentinel values.
- Exhaustive `match`; avoid `_` on your own enums so new variants are reported.
- Keep `unsafe` out unless it is required; write a `// SAFETY:` comment for each block.

## Concurrency

- `std::thread::scope` to borrow from the stack in threads (1.63).
- `std::sync::mpsc` to pass data; `Arc<Mutex<T>>` to share it; atomics for counters.
- Async needs a runtime (usually Tokio). Use it for many I/O waits, not for CPU work.
- Do not hold a `std` mutex guard across `.await`.
- Do not block in async code; use the runtime's blocking pool (`spawn_blocking`).
- `async fn` in traits (1.75), but not for `dyn` traits.
- Dropping a future cancels it at an `.await` point. Check that partial work stays consistent.

## Efficiency traps

| Slow | Use |
|---|---|
| `clone` only to satisfy the borrow checker on a hot path | Borrow, move, or `std::mem::take` |
| `collect` only to iterate again | Keep the iterator chain |
| `push` in a loop with known size | `Vec::with_capacity` |
| `contains_key` then `insert` | `entry` API |
| Unbuffered reads or writes | `BufReader`, `BufWriter`, and `flush` |
| `format!` then `push_str` in a loop | `write!` into the `String` |
| `Vec::contains` in a large loop | `HashSet` or `BTreeSet` |
| Measuring a debug build | `cargo build --release` |

## Typical excess

- Trait with one implementation -> inherent methods.
- `Box<dyn Trait>` with one type -> the concrete type.
- Generic parameter used with one type -> the concrete type.
- `Arc<Mutex<T>>` in single-threaded code -> plain ownership or `&mut`.
- Builder for a few required fields -> struct literal or `new`; `..Default::default()` for options.

```rust
// Excess: manual index and accumulator
pub fn total_excess(prices: &Vec<u64>) -> u64 {
    let mut sum = 0;
    for i in 0..prices.len() {
        sum += prices[i];
    }
    sum
}

// Simple
pub fn total(prices: &[u64]) -> u64 {
    prices.iter().sum()
}
```

## Tooling

- Format: `cargo fmt`.
- Lint: `cargo clippy --all-targets`.
- Tests: `cargo test` (unit, integration and doc tests).
- Benchmarks: `cargo bench`; the built-in harness is nightly only, Criterion works on stable.
- Profiler: none is official. Use a system profiler (`perf`, Instruments, Windows Performance Analyzer) on a release build with debug symbols.

## Sources

- https://doc.rust-lang.org/book/
- https://doc.rust-lang.org/std/
- https://doc.rust-lang.org/reference/
- https://doc.rust-lang.org/edition-guide/
- https://rust-lang.github.io/api-guidelines/
- https://doc.rust-lang.org/clippy/
- https://doc.rust-lang.org/cargo/
