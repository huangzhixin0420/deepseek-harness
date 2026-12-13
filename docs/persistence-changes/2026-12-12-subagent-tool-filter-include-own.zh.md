---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-12-subagent-tool-filter-include-own

[English](2026-12-12-subagent-tool-filter-include-own.md) | 中文

## 概述

为持久化在 `subagent/descriptor` Session 事件中的 `toolFilter` 对象新增可选布尔字段 `includeOwn`。该标志记录：可继续子 agent 的工具限制同样作用于该子作用域自身注册的工具，而不只作用于它继承的工具。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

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
## 兼容性

新属性是可选的，事件的版本判别符保持不变，因此此前版本的读取方仍能解析该载荷：它忽略未知的 `includeOwn` 属性，恢复与此前相同的「仅继承」限制。理解该标志的读取方在属性为 `true` 时恢复「包含自身」的限制，在属性缺失或为 `false` 时恢复「仅继承」的限制。因此本版本写出的描述符可被新旧读取方读取，旧版本写出的描述符在本版本下读取结果不变。

<a id="verification"></a>
## 验证

pnpm exec vitest run packages/subagent/subagent/tests/service.spec.ts packages/core/tools：所有测试通过，包括持久化往返后仍保留 `includeOwn` 的描述符测试、对非布尔 `includeOwn` 的拒绝，以及覆盖「包含自身」的允许／拒绝掩码、被 allow 列表遮蔽的自身注册、绝不遮蔽后代自身注册的祖先过滤器，以及兄弟作用域隔离的作用域注册表测试。

<a id="dev-note"></a>
## 开发备注

无。
