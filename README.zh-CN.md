# dsh-pre-work

[English](./README.md)

**一句话：** 一个 DeepSeek Harness（DSH）插件——拦截每个用户回合的第一步，零成本放行追问，把模糊的“帮我做 X”请求在主 Agent 开工之前转化为**一轮可点击的澄清问题**或一份润色好的**目标 → 约束 → 完成标准**任务书；附带 `/pre-work-model` 把两个辅助子 Agent 路由到任意已授权模型。

---

## 它做什么

每个用户回合在主 Agent 开工前经过三道零成本或低成本的门：

1. **追问过滤（永远免费）。** 确认（“好的”）、纠错（“不对，改 X”）、参数补充（“另外…”）、继续指令原样放行。插件绝不回答任务、绝不发送消息、也绝不在澄清回答之后再次追问。
2. **快速通道（永远免费）。** 已经是结构化任务书的请求（目标 + 约束 + 完成标准齐备）原样放行。
3. **塑形通道（一次合并的子代理调用）。** 其余请求由辅助子代理判别（输出 `{isNewTask, isClear}`）：
   - **清晰** → *润色*子代理把请求改写为“目标 → 约束 → 完成标准”任务书（只改写、不回答；中文约 200–350 字，英文 300–450 字）。附件（图片/文件）原样保留。
   - **模糊** → *澄清*子代理经宿主提问面板提出 2–3 个带可点击选项的问题。每题末尾固定附带**“我不知道，你替我定”/"I don't know, you decide"** 选项。你的回答（或跳过）由*重写*子代理合并；仍未知的内容以 `[待补充: …]` / `[TBD: …]` 占位符原样保留。

## 失败策略（绝不静默降级）

若 `subagents` 服务、`spawn` 后端或某次辅助子代理运行失败，插件打出 `[dsh-pre-work]` 级 warning 并把原始请求原样放行——永远不会阻塞你的回合。

## 安装

**npm 源：**

```bash
npm install dsh-pre-work
```

**GitHub：**

```bash
npm install github:yujh129/dsh-pre-work
```

然后在 DSH profile 里启用插件（经插件管理器安装时，`cordis.patch.yml` 里的 bundle patch 会自动注册）。

## 默认行为

- **会话级优先**：用 `/pre-work-model` 做的会话级模型覆盖优先于全局默认；全局默认（插件自身设置）优先于继承。
- 辅助子代理**默认完全继承主 Agent 的 provider/model/effort**——零配置、零打扰。它们以全新子代理（`spawn` 后端）运行，不带父上下文。
- 处理模式为 `first-only`：每个用户回合只检查第一步。`every-message` 仅用于调试，不推荐。

## `/pre-work-model`

在会话中输入 `/pre-work-model` 打开路由面板：

- 面板头显示两个角色当前的路由（未设置时显示 `inherit main agent (current: provider/model)`；已存路由失效时显示 `inherit … — saved config unavailable: …`）。
- 每个角色列出**继承（默认）**加上本会话授权的模型（`subagent-model-selection.allowedModels`）与实时模型目录的交集——未授权或已失效的路由直接不出现。会话完全没有授权时，只提供继承与主 Agent 自己的路由。
- 模块 A 核心未激活时（例如缺 `subagents` 服务），面板仍会打开但显示 **“Pre-work 核心未激活 / Pre-work core is not active”**，不会报错。
- **应用到本会话（默认）** 或 **应用到所有会话**（写入全局默认）。想让两个角色用同一个模型？在两行里选同一个选项即可。
- 保存是原子的：持久化失败时什么都不改，面板如实报告。
- 已存路由事后失效（失去授权/被删除）时，插件打 warning、回退继承，面板也会说明。

同样的路由也可以在插件设置区全局编辑（两个角色的 provider/model/effort 字段）。effort 按模型真实的 effort 档位校验——不支持的值回退继承并给出 warning。

## 兼容性

针对 DSH `0.2.2-rc.5` 测试（`engines.dsh >= 0.2.2-rc.5`）。只使用公开宿主接缝：`agent/pre-step`、`subagents.startActivation`、`userQuestions.ask`、`commands.register`、`llm` 目录、`configEditor`。

## API 面

| 导出 | 用途 |
| --- | --- |
| `apply(ctx, config)` | 插件入口（注册 pre-step 监听、`/pre-work-model` 命令与 `preWorkModelConfig` 服务）。 |
| `Config` | Schemastery 模式：`mode`、`polish`、`clarify`。 |
| `ctx.preWorkModelConfig` | 服务（规范名；保留 `ctx.preWorkModel` 别名）：`getSession` / `setSession` / `clearSession` / `resolveRoute(agent, role)` / `describe`。UI 插件只负责写这个服务——核心在每次启动辅助子代理前读取，读不到就走继承。 |
| `looksLikeFollowUp(text)` / `looksStructured(text)` / `findSessionPolicy(session)` / `resolveConfiguredRoute(...)` | 导出的辅助函数（可单测的分类与授权逻辑）。 |

## 许可证

MIT — 见 [LICENSE](./LICENSE)。
