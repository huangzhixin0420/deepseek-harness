# Agent Note: 子代理页头的实际模型标签

Status: implemented

[English](2026-12-05-subagent-header-model.md) | 中文

## 问题

进入子代理会话的用户能看到消息、工具与耗时，却看不到这个子会话实际使用的模型。此前唯一的模型显示是 composer 的模型位，而已寻址 subagent 会话有意不公开该位置和 `/model`，因为它们的 Agent 绑定 RPC 会在直接父级继续执行的路径之外激活持久历史。模型位自身的状态也回答不了这个问题：`ModelDirectoryState.current` 取持久 `next` 选择或 Host 目录默认值，因此尚未发出第一条请求的子会话会显示 Host 默认模型——这是一条伪造的路径。子会话声明的 `agentProvider`/`agentModel` 保存在其持久的 `subagent/descriptor` 事件里，而客户端可见的身份投影有意省略它们；并且声明路径不等于运行时切换后实际使用的路径。

## 决策

`ui-model-selection` 在同一个会话级 `ModelDirectory` 上再挂一个只读位：`conversation.session.header.actions` 中的紧凑标签（`id: subagent-model`，order -5，位于预设标签旁）。它仅在会话快照报告 subagent 地址时渲染，父会话页头保持不变。

标签读取目录快照新增的 `used` 字段。`used` 即持久 `modelSelection` 投影的 `lastUsed`，也就是会话最近一次记录的 `request/header` 所携带的路径——Agent 循环在经过准备阶段、适配器默认值和任何前置 `agent.model.select()` 之后实际派发的那一条。它绝不回退到 Host 默认模型，因此没有已记录请求的子会话什么都不渲染；已记录但尚未被请求使用的选择也不会被命名，直到该请求把它记录下来。因此切换会在对应请求头落盘后更新标签。

目录显示名称从目录最近一次成功加载的提供方分组解析；未知的提供方或模型 ID 原样显示，只有提供方而没有模型时仅显示提供方，未知路径不会被改名。标签是被动的：既不调用 `load` 也不调用 `select`，因此查看 subagent 不会激活或写入它；它只读取自身会话的常驻目录。

## 测试

`packages/client/ui-model-selection/tests/subagent-model-label.client.spec.tsx` 覆盖目录名称、账号提供方本地化、提供方／模型离开目录后的原始 ID 回退、已知提供方下的未知模型、仅有提供方、无已记录请求与空提供方的隐藏、父会话页头不变，每个会话目录隔离且切换实时更新。

`packages/client/ui-model-selection/tests/subagent-model-label-styles.client.spec.ts` 固定窄屏样式合约：模型名始终可见，仅被动的图标、提供方与分隔符退让。

`packages/client/ui-model-selection/tests/browser-plugin.client.spec.ts` 覆盖注册（组件、id、order、locale）、在 `current` 仍为 Host 默认值时由 `lastUsed` 派生 `used`、不发生目录或选择 RPC，以及每个子会话各有一份目录。

## 备选方案

**直接读取现有的 `current` 选择。** 否决：它会回退到 Host 目录默认值，为尚未运行的 subagent 伪造路径——正是“没有真实数据”的情形。

**公开子会话声明的 `agentProvider`/`agentModel`。** 否决：客户端可见的 subagent 身份投影有意省略这两项，且声明路径不随运行时切换变化；要展示它需要新的客户端可见投影或第二份持久副本。

**新增一个专门的页头模型投影。** 否决：`modelSelection` 已经持有持久请求路径，第二份投影会重复真源并与之漂移。

**在 `ui-subagent` 中渲染此标签。** 否决：该包负责子会话导航，不负责模型数据；目录与会话级模型目录属于 `ui-model-selection`，跨包取用会泄露目录内部细节。

**渲染“未知模型”占位而不隐藏。** 否决：紧凑的只读页头在没有可显示内容时安静隐藏更合适，且“无真实数据”的要求允许隐藏。

## 后果

进入子代理会话即可看到它实际运行的模型，切换会在下一条请求记录后反映到标签上。父会话页头不变，也没有新增模型控件，已寻址子会话保持只读。

代价体现在空态与过渡态：子会话在第一条请求前不显示标签；标签命名的是最近一次请求的路径而非待生效的选择；共享目录快照新增了一个派生字段，其“实际路径”语义与 `current` 的“意图选择”语义不同，后续使用方不得混用。
