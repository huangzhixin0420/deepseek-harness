---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-12-subagent-tool-filter-include-own

English | [中文](2026-12-12-subagent-tool-filter-include-own.zh.md)

## Summary

Adds the optional `includeOwn` boolean to the `toolFilter` object persisted in the `subagent/descriptor` Session event. The flag records that a continuable child's tool restriction also applies to the tools the child scope registers itself, instead of only to the tools it inherits.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-12-subagent-tool-filter-include-own
baseline: false
changes:
  - root: "event:subagent/descriptor"
    previous: "2026-09-11-initial"
    after: "4e0a4d434b7b9623312e634c4f5099627cbb1f2657cd532a31290d2e50e50181"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

The new property is optional and the event's version discriminator is unchanged, so a reader written before this change keeps parsing the payload: it ignores the unknown `includeOwn` property and restores the same inherited-only restriction it restored before. A reader that understands the flag restores the child's own-inclusive restriction when the property is `true` and the inherited-only restriction when the property is absent or `false`. A descriptor written by this version is therefore read by both old and new readers, and a descriptor written by an old version is read unchanged by this one.

<a id="verification"></a>
## Verification

pnpm exec vitest run packages/subagent/subagent/tests/service.spec.ts packages/core/tools: all tests passed, including a descriptor round trip that preserves `includeOwn` through persistence, a rejection of a non-boolean `includeOwn`, and the scoped registry tests that cover own-inclusive allow and deny masks, an own registration hidden behind an allow-list, ancestor filters that never mask a descendant's own registrations, and sibling isolation.

<a id="dev-note"></a>
## Dev Note

None.
