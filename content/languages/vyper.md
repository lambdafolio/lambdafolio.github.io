---
title: "Vyper"
name: "Vyper"
homepage: "https://vyperlang.org"
references:
  - url: "https://vyperlang.org/"
    title: "Vyper — vyperlang.org"
kind: "language"
execution:
  - "bytecode"
features:
  - "auditable"
  - "gas-efficient"
---
## Overview

Vyper is a language that executes as bytecode and is designed for auditable, gas-efficient code. It exists to keep source readable and runtime behavior checkable.

## Code

::code-group

```vyper [primitives]
LOCKED: constant(uint256) = 1
INACTIVE: constant(uint256) = 2

state: public(uint256)
value: public(uint256)
buyer: public(address)

@external
@view
def read_state() -> uint256:
    return self.state
```

```vyper [combinations]
@external
@payable
def purchase():
    assert msg.value == 2 * self.value
    assert self.state == LOCKED
    self.state = INACTIVE
    self.buyer = msg.sender
    self.value = msg.value
```

```vyper [abstractions]
@internal
def _mark_inactive():
    self.state = INACTIVE

@external
def cancel():
    assert msg.sender == self.buyer
    self._mark_inactive()
```

```vyper [idioms]
@external
def release():
    assert msg.sender == self.buyer
    assert self.state == LOCKED
    self.state = INACTIVE
```

::

::note
Across the slots, `@external`, `assert`, `self`, and `msg.value` keep entry points, checks, and state access visible at the call site.
::

## Distinctive traits

- `@external` marks callable entry points, so the exposed ABI is explicit and review starts from named functions.
- `assert` checks conditions at runtime, so a failing condition reverts instead of continuing into storage writes.
- `self` accesses persistent storage, so reads and writes to contract state are visible in the source.
- `msg.value` is checked directly in `purchase`, so the payable condition appears next to the state change it guards.

## Status

Maturity, implementations, standards and licence: not stated in the supplied facts. Home: vyperlang.org.

See [vyperlang.org](https://vyperlang.org/).
