# Python

Version: read `requires-python` in `pyproject.toml`, `.python-version`, or the CI and container files. The lowest supported version sets the limit.

## Simple by default

- Module-level functions. A class only when state and behaviour belong together.
- Comprehensions for one clear transform; a loop when there are side effects or several conditions.
- `enumerate`, `zip`, `any`, `all`, `sum`, `sorted(key=...)` instead of manual indexes and flags.
- `with` for files, locks and connections.
- `pathlib.Path` for paths.
- f-strings.
- `is None` and `is not None`; `if items:` for an empty collection.
- `collections` (`Counter`, `defaultdict`, `deque`), `itertools`, `functools`.
- `zip(a, b, strict=True)` when lengths must match (3.10).

## Errors

- Catch specific exceptions, around the smallest block. No bare `except:`.
- Never swallow silently. `contextlib.suppress(FileNotFoundError)` states an intended ignore.
- Keep the cause: `raise ConfigError("...") from err`.
- `assert` is removed with `-O`. Do not use it to validate input.
- Exception groups and `except*` (3.11). `err.add_note(...)` adds context (3.11).

## Types and data

- Type hints follow the repo. They are not checked at run time.
- `list[int]`, `dict[str, int]` (3.9). `int | None` (3.10).
- `def first[T](items: list[T]) -> T` and `type Alias = ...` (3.12).
- `@dataclass` for data records; `frozen=True` for values, `slots=True` (3.10) to save memory.
- `Enum` for a fixed set; `StrEnum` (3.11).
- `typing.Protocol` for structural interfaces, only when more than one type is used.
- Never use a mutable default argument.

```python
def add_item(item: str, items: list[str] | None = None) -> list[str]:  # 3.10
    if items is None:
        items = []
    items.append(item)
    return items
```

## Concurrency

- Many I/O waits: `asyncio`, or `concurrent.futures.ThreadPoolExecutor` for blocking libraries.
- CPU-bound work: `ProcessPoolExecutor`. In the default build, the GIL stops threads from running Python code in parallel. The free-threaded build (supported from 3.14) can run without it; an incompatible C extension turns it back on.
- `asyncio.TaskGroup` (3.11) cancels the other tasks when one fails. `asyncio.timeout` (3.11).
- With `create_task`, keep a reference to the task.
- Never call blocking code in a coroutine; use `asyncio.to_thread` (3.9).
- Shared mutable state needs a lock, with or without the GIL.

## Efficiency traps

| Slow | Use |
|---|---|
| `x in some_list` repeated | `set` or `dict` |
| `list.pop(0)`, `insert(0, x)` | `collections.deque` |
| `s += part` in a loop | `"".join(parts)` |
| Building a list only to iterate once | Generator expression |
| Reading a whole large file | Iterate over the file object |
| One query or request per item | Batch; `itertools.batched` (3.12) |
| Pure function recomputed with same arguments | `functools.lru_cache`, or `functools.cache` (3.9) if keys are bounded |

## Typical excess

- Class with `__init__` and one method -> function.
- Getter and setter methods -> plain attribute; `@property` later if logic appears.
- Hand-written `__init__`, `__repr__`, `__eq__` -> `@dataclass`.
- Abstract base class with one subclass -> the concrete class.

```python
# Excess
class Greeter:
    def __init__(self, name: str) -> None:
        self.name = name

    def greet(self) -> str:
        return f"Hello, {self.name}"


# Simple
def greet(name: str) -> str:
    return f"Hello, {name}"
```

## Tooling

Style guide: PEP 8. There is no official formatter or linter. Use what the repo has.

- Format and lint: commonly Ruff or Black.
- Types: commonly mypy or Pyright.
- Tests: the repo's runner; `unittest` is built in, pytest is common.
- Profiler: `python -m cProfile`, `timeit` for small snippets, `tracemalloc` for memory.

## Sources

- https://docs.python.org/3/
- https://docs.python.org/3/library/asyncio.html
- https://docs.python.org/3/howto/free-threading-python.html
- https://peps.python.org/pep-0008/
- https://typing.python.org/
