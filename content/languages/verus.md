---
title: "Verus"
name: "Verus"
homepage: "https://github.com/verus-lang/verus"
references:
  - url: "https://github.com/verus-lang/verus"
    title: "Verus — official site"
status: "active"
paradigms:
  - "specification"
  - "logic"
  - "imperative"
  - "functional"
features:
  - "static-verification"
  - "smt-solver"
  - "rust-subset"
---
## Overview

Verus is a tool for statically verifying that Rust code satisfies user-written specifications for all possible executions, using SMT solvers instead of run-time checks. It exists to verify full functional correctness of low-level systems code while building on Rust's syntax, type system, and borrowing.

## Code

::code-group

```rust [primitives]
verus! {
spec fn larger(a: int, b: int) -> int {
    if a >= b { a } else { b }
}
fn larger_u32(a: u32, b: u32) -> (r: u32)
    ensures r as int == larger(a as int, b as int),
{
    if a >= b { a } else { b }
}
}
```

```rust [combinations]
use vstd::prelude::*;
proof fn zero_witness(s: Seq<int>)
    requires
        s.len() > 0,
        forall|i: int| 0 <= i && i < s.len() ==> s[i] == 0,
    ensures
        exists|i: int| 0 <= i && i < s.len() && s[i] == 0,
{
    assert(s[0] == 0);
}
```

```rust [abstractions]
spec fn triangular(n: nat) -> nat
    decreases n
{
    if n == 0 { 0 } else { n + triangular((n - 1) as nat) }
}

proof fn lemma_triangular(n: nat)
    ensures triangular(n) as int == n as int * (n as int + 1) / 2,
    decreases n
{
    if n > 0 {
        lemma_triangular((n - 1) as nat);
    }
}
```

```rust [idioms]
verus! {
fn inc(x: u32) -> (y: u32)
    requires x < 100,
    ensures y == x + 1,
{
    let y = x + 1;
    assert(y > x);
    y
}
}
```

::

::note
Across the slots, `verus!` hosts Rust-syntax specifications, `spec fn` defines pure terms, `requires`/`ensures` contract executable code, `forall`/`exists` quantify properties, and recursive `proof fn` with `decreases` carries induction.
::

## Distinctive traits

- `spec fn` writes pure mathematical specifications in Rust syntax, so specifications and proofs type-check with Rust's checker.
- `requires` and `ensures` state pre- and postconditions; Verus checks calls and returns statically for all executions.
- `forall` and `exists` express quantified properties; the SMT solver discharges many goals, leaving induction and complex proofs to `proof fn` code.
- `decreases` supports termination and inductive proofs; a recursive `proof fn` mirrors an induction hypothesis for the SMT solver.
- `verus!` macro introduces specification and proof syntax while executable bodies remain a subset of Rust; unsupported Rust features are out of scope.
- `verusfmt` formats Verus code automatically, keeping specifications and proofs consistently laid out across a codebase.

## Status

Active development; features may be broken or missing, documentation incomplete. Supports a Rust subset, uses SMT solving, and ships `verusfmt`; source home is GitHub.

See [the repository](https://github.com/verus-lang/verus), [the tutorial and reference](https://verus-lang.github.io/verus/guide/).
