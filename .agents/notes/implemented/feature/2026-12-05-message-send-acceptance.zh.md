# Agent Note: 消息发送的即时提交回显与显式预热

Status: implemented

[English](2026-12-05-message-send-acceptance.md) | 中文

## 问题

默认发送在 Host 受理 prompt 之前一直停在发送中：草稿、附件和撤销历史都留在输入框，提交回显不出现，空白到活跃的显示切换也要等受理。同一次等待还覆盖了 prompt 往返，本机 Web 客户端实测 RPC 51.6 ms、回显 43.9 ms、草稿清除 51.7 ms——它们是同一个受理窗口的三个视角，不是三项独立成本。

冷会话还多付一份成本。带激活的 `session/activate` 会重读 Follow 打开时已经读过的 observation，随后首条 prompt 又解析或恢复一次 Agent；在隔离的大历史会话上，冷恢复实测 275.9 ms。若受理晚于 Host 实际持有消息，失败的 receipt 也会被当成发送失败，重试可能重复一条 Host 已持有的消息；受理前刷新则会丢掉已提交的草稿。

## 决策

### 在发送手势处发布回显

`session.beginSubmission` 在 `SessionSnapshot.pendingSubmissions` 中发布回显，并同步把 Session 从空白切到活跃，这一切发生在 `prompt` 被调用或 RPC 开始之前。受理不再是回显可见的前提，只负责让活跃状态永久化。prompt receipt、携带 request id 的 `inbox` 行、以及持久化的 `user/message` 入档都是受理证明，谁先到就由谁生效。

在受理前被拒绝、抛错或放弃的 prompt 会立刻退掉尚未受理的回显，并恢复最早未受理注册之前的显示。首条 prompt 的空白位随之恢复，因此从未到达 Host 的空 Session 仍可被工作区复用。仍有待受理或已受理的兄弟提交会保持活跃；已经观察到 `running` 也不会回退为空白。

### 把持久入档当作最强的受理证明

`Session` 最多记住 64 个近期已证明由 Host 持有的 prompt 身份（`HOST_HELD_MEMORY`）。在 prompt 调用开始前、或回显退场之后观察到的入档或 Inbox 行会记录该身份；此后同一身份的失败 receipt 按成功处理并保留回显，因为 Host 已经持有消息，撤回会在重试时造成重复。prompt 调用结算后该身份被遗忘。`ConversationController` 对抛错的 prompt 采用同一规则：一旦受理回调触发，抛错就不算发送失败，回显也不被放弃。

### 已提交草稿保留到受理

输入框在发送手势处提交：编辑器、occurrence 表、撤销历史和附件栏立即清空。发送状态的终点是回显接管草稿，而不是 Host 受理：`SessionInputShell` 只在 Session 发布持有该草稿的提交回显之前保持编辑器只读、Send 显示进度，回显一发布就立刻回到普通态，因此受理仍在飞时就可以开始写下一条消息。持久草稿仍跟随该消息保留到受理，所以在 Host 响应前刷新会恢复其文字、引用 chip 和引用块。浏览器附件不跨刷新：blob 预览和草稿本地 id 只存在于当前页面，未受理的刷新会恢复草稿但不恢复这些图片或文件。受理会随可见编辑器一起清除持久副本。拒绝或失败则把该次提交的原文、chip、引用和附件 id 按序恢复到输入框与附件栏，然后清空历史，使恢复内容成为基线而非撤销步骤；若失败到达时输入框已经写了新内容，恢复内容放在最前面，两者都保留。

### 每个冷会话共享一次 Agent 准备

带激活的 Follow 打开会在交付快照前把它刚读到的 cut 交给后台 promotion，因此准备阶段不再重读，稍后到达的 prompt 会加入这次准备，而不是发起一次冷恢复。`session/activate` 仍是未 Follow 的调用方的显式入口：普通 Session 若已活跃或已在准备，直接返回 `{ accepted: true }` 而不读第二份 cut；直接子代理永不被激活。该 receipt 之前会先检查调用方取消。

只读 Follow 打开不启动 Agent。激活失败会被包含并释放：错误被上报，Session 不再计入准备中，下一条 prompt 重试。拆除会等待在飞的准备。

## 测试

`packages/api/session-controller/tests/session-pending-submissions.client.spec.ts` 固定了注册即发布、受理前失败恢复空白、持久入档早于失败 receipt（拒绝与抛错两种）、prompt 调用开始前回显已退场、多个待受理回显中单个失败、以及受理证明早于失败 receipt 时保留回显。

`packages/api/session-controller/tests/session-warm-selection.host.spec.ts` 固定了只读打开不启动 Agent、带激活打开复用自身 cut；显式 receipt 不产生第二次读取；后续 prompt 加入在飞准备；并发冷 prompt 只恢复一次；已活跃 Session 不恢复；receipt 前检查取消；失败被包含且下一条 prompt 重试；拆除等待准备结束。

`packages/client/ui-conversation/tests/` 固定了发送时提交、回显发布即移交输入框（发送按钮在 prompt 被调用之前、更在受理之前就退出进度态）、Host 扣住回执时连续发送可以重叠、晚到失败后恢复草稿、引用 chip 与图片栏、以及拒绝后保留而受理后清除的持久草稿。

客户端发送路径采样：prompt RPC 51.6 ms、回显可见 43.9 ms、草稿清除 51.7 ms。隔离的大历史冷恢复 275.9 ms，该次准备完成后 prompt 的 resolveAgent 耗时 0.02 ms。这些是不同口径——一次 RPC 往返、一个客户端可见帧、一条隔离的 Host 路径——不可直接相减。

## 备选方案

**继续让回显和草稿等 Host 受理。** 拒绝：实测约 50 ms 的受理窗口正是可感知的卡顿，而且每次默认发送都会重现。

**整个受理期间都让输入框只读、Send 转圈。** 拒绝：这会把输入框与会话里已经显示的内容拆开。回显一旦持有草稿，消息就已经不在输入框手里；若 Host 扣住回执（连接停滞、受理缓慢），已发送的消息旁边会留下一个停不下来的转圈按钮，除了 timeout 没有任何依据能让它停。因此发送态在移交处结束，受理与失败回滚独立留在后台。

**所有 Follow 打开都启动激活。** 拒绝：只读浏览会恢复一个它从未请求的 Agent。激活保持显式（`activate: true` 或 `session/activate`），需要时打开仍可交出自身 cut。

**每次显式激活都重读 observation。** 拒绝：这重复打开时的读取，并重新引入冷恢复竞争。已活跃或在准备的 Session 直接返回 receipt。

**允许失败 receipt 撤回 Host 已入档的回显。** 拒绝：Host 已持有消息，撤回会在重试时造成重复。

**刷新后恢复浏览器附件。** 判定不可行而拒绝：blob URL 与草稿本地上传 id 只在页面内，不属于持久草稿。持久文字、引用和引用块会恢复，附件栏不会。

## 后果

发送手势会立即画出消息并清空输入框，首条发送不再为显式激活已经启动的冷 Agent 恢复付费。晚到失败跟随 Host 实际持有的状态，而不是撤回已入档的发送；受理前刷新保留已写文字与引用。

代价集中在失败路径：回显可能在 Host 响应前出现，因此每次受理前失败都要精确恢复草稿与附件——由于回显一接管草稿输入框就恢复可写，恢复内容要放在此后输入的前面；Host 持有身份上限为 64；持久草稿跟随最老一条未结算消息而非编辑器，直到其受理；浏览器附件仍是刷新边界。只读打开仍不启动 Agent，因此 UI 从不请求激活的冷会话，其恢复成本落在首条 prompt 上。
