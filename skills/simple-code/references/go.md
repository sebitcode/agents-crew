# Go

Version: read the `go` line in `go.mod`.

## Simple by default

- Plain functions and structs. Make the zero value useful.
- Early return; keep the success path at the left margin.
- Accept interfaces, return concrete types. Define an interface where it is used, not where it is implemented.
- Short names in short scopes; no stutter (`user.New`, not `user.NewUser`).
- `defer` for cleanup, right after the resource is acquired.
- `min`, `max`, `clear`, and the `slices` and `maps` packages (1.21).
- `for i := range n` (1.22).
- `slices.Sorted(maps.Keys(m))` for sorted keys (1.23).
- `log/slog` for structured logs (1.21).

## Errors

- Return `error` as the last value and check it at once.
- Add context with `fmt.Errorf("read config: %w", err)`. `%w` exposes the wrapped error as part of your API; use `%v` to hide it.
- Compare with `errors.Is`; extract a type with `errors.AsType` (1.26) or `errors.As`, not `==` or type assertions.
- `errors.Join` for several errors (1.20).
- Handle an error once: log it or return it, not both.
- `panic` only for programmer errors.

```go
func Load(path string) ([]byte, error) {
	data, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil // the file is optional
	}
	if err != nil {
		return nil, fmt.Errorf("load config: %w", err)
	}
	return data, nil
}
```

## Types and data

- Slices share their backing array. Copy (`slices.Clone`, 1.21) before you keep or change a slice you do not own.
- A `nil` map can be read, not written.
- Pointer receivers when the method mutates, the struct is large or it holds a lock. Keep receivers of one type consistent.
- Never copy a value that holds a `sync.Mutex`.
- Generics (1.18) when the same code is needed for several types. One type: write it for that type.

## Concurrency

- Start synchronous. Add goroutines when there is a real wait or real parallel work.
- Every goroutine needs a known way to end.
- `context.Context` is the first parameter; do not store it in a struct.
- `sync.Mutex` for shared state, channels to hand over data or signal.
- `sync.WaitGroup.Go` (1.25). For errors and a limit, `golang.org/x/sync/errgroup`.
- Loop variables are new in each iteration (1.22). Before that, copy them for closures.
- Run `go test -race`.

## Efficiency traps

| Slow | Use |
|---|---|
| `s += part` in a loop | `strings.Builder` |
| `append` in a loop with known size | `make([]T, 0, n)` |
| `slices.Contains` inside a large loop | `map[T]struct{}` |
| Unbuffered file or network writes | `bufio.Writer`, and check `Flush` |
| `io.ReadAll` on large input | Stream with `io.Copy` or a decoder |
| Response body left open or unread | Close it. Before Go 1.27, also read it to EOF to reuse an HTTP/1 connection; 1.27+ drains on close, up to a limit |
| `regexp.MustCompile` inside a function on a hot path | Package-level variable |

## Typical excess

- Interface with one implementation, next to it -> use the struct.
- Getters and setters on plain data -> exported fields.
- Channel and goroutine for a sequential step -> function call.
- `util` package -> put the function where it is used.

```go
// Excess
type Calculator interface{ Total(prices []int) int }

type calculator struct{}

func New() Calculator                     { return calculator{} }
func (calculator) Total(prices []int) int { return Total(prices) }

// Simple
func Total(prices []int) int {
	sum := 0
	for _, p := range prices {
		sum += p
	}
	return sum
}
```

## Tooling

- Format: `gofmt` (or `go fmt ./...`).
- Lint: `go vet ./...`; Staticcheck if the repo uses it.
- Tests: `go test ./...`, table tests when cases share logic.
- Benchmarks: `go test -bench . -benchmem`; `b.Loop` (1.24).
- Profiler: `-cpuprofile`, `-memprofile`, `go tool pprof`.
- Vulnerabilities: `govulncheck`.

## Sources

- https://go.dev/doc/effective_go
- https://go.dev/wiki/CodeReviewComments
- https://go.dev/ref/spec
- https://pkg.go.dev/std
- https://go.dev/doc/diagnostics
