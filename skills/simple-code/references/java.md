# Java

Version: read the release setting in `pom.xml` (`maven.compiler.release`) or the Gradle toolchain. Preview features need `--enable-preview`; do not use them unless the project already does.

## Simple by default

- `record` for immutable data (16).
- `var` when the type is clear from the right side (10).
- `switch` expressions (14), text blocks (15).
- Pattern matching: `instanceof` (16), `switch` and record patterns (21).
- `List.of`, `Set.of`, `Map.of` for unmodifiable collections (9); they reject `null`.
- Streams for a clear transform; a loop for side effects or checked exceptions. `toList()` (16) returns an unmodifiable list.
- `java.time` for dates, `java.nio.file` for files.

## Errors

- `try`-with-resources for everything that is `AutoCloseable`.
- Catch specific types. No empty `catch`. Keep the cause when you wrap.
- Do not catch `Error` or `Throwable` in normal code.
- On `InterruptedException`, pass it up, or restore the flag with `Thread.currentThread().interrupt()`.
- Exceptions are not normal control flow.

## Types and data

- `Optional` as a return type for "may be absent", not as a field or parameter.
- `sealed` interfaces (17) with records and an exhaustive `switch` (21) instead of type codes.
- Depend on `List`, `Map`, `Set` in signatures, not on the implementation.
- `equals` and `hashCode` change together; records provide both.
- `BigDecimal` for money, created from a `String`.

```java
public class Shapes {
    sealed interface Shape permits Circle, Square {}
    record Circle(double radius) implements Shape {}
    record Square(double side) implements Shape {}

    static double area(Shape shape) { // Java 21
        return switch (shape) {
            case Circle(double r) -> Math.PI * r * r;
            case Square(double s) -> s * s;
        };
    }
}
```

## Concurrency

- Prefer immutable data and `java.util.concurrent` to hand-written locking.
- Virtual threads (21) for many blocking I/O tasks: `Executors.newVirtualThreadPerTaskExecutor()`. Do not pool them; limit a scarce resource with a `Semaphore`. They do not speed up CPU work.
- Before 24, blocking inside `synchronized` pins a virtual thread to its carrier.
- `ConcurrentHashMap.computeIfAbsent` or `merge` instead of check then put.
- Structured concurrency (`StructuredTaskScope`) is still a preview API in JDK 27, and its API has changed between releases.

## Efficiency traps

| Slow | Use |
|---|---|
| `s += part` in a loop | `StringBuilder` |
| `list.contains` in a large loop | `HashSet` |
| `LinkedList` | `ArrayList`, or `ArrayDeque` for queues |
| Boxed `Integer` or `Long` in hot loops | Primitives, `IntStream` |
| Unbuffered I/O | Buffered readers and writers |
| `Pattern.compile` on each call (also `String.matches`) | `static final Pattern` |
| One query per item (N+1) | Join or batch |
| `parallel()` by habit | Sequential, unless a benchmark shows a gain |

## Typical excess

- `IFoo` plus `FooImpl` with one implementation -> class `Foo`.
- Factory that only calls a constructor -> the constructor.
- Builder for a few fields -> record or constructor.
- Class with fields, getters, `equals`, `hashCode`, `toString` -> record (accessors are `name()`, so check frameworks and callers).

```java
public class Points {
    // Excess
    static final class PointClass {
        private final int x;
        PointClass(int x) { this.x = x; }
        int getX() { return x; }
    }

    // Simple (Java 16)
    record Point(int x) {}
}
```

## Tooling

There is no official formatter. Use what the repo has.

- Format: commonly google-java-format or Spotless.
- Lint: `javac -Xlint:all`; Error Prone or SpotBugs if present.
- Tests: the repo's framework, commonly JUnit.
- Benchmarks: JMH (OpenJDK).
- Profiler: JDK Flight Recorder (`jcmd <pid> JFR.start`) with JDK Mission Control.

## Sources

- https://docs.oracle.com/en/java/javase/
- https://docs.oracle.com/en/java/javase/21/docs/api/
- https://dev.java/learn/
- https://openjdk.org/jeps/0
- https://openjdk.org/projects/code-tools/jmh/
