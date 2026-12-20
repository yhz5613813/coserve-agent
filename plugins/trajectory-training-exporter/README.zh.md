# @local/trajectory-training-exporter (轨迹训练数据导出器)

[English](README.md) | 中文

把已保存的会话轨迹（CoServe-Agent / DeepSeek Harness）直接导出为可训练的智能体数据集（JSONL）。

## 功能

- **对话视图标签页（`conversation.view`）**：在**「对话」（`Chat`）**与**「轨迹」（`Trajectory`）**标签页旁新增内联的**「导出训练数据」（`Training export`）**标签页。
- **会话头部与上下文菜单**：在 `conversation.session.header.utilities`、会话头部 `...` 菜单和侧边栏会话行菜单中提供快速导出按钮。
- **斜杠命令**：`/train-export [openai_chat|sharegpt|agent_steps|raw_trajectory] [output.jsonl]`
- **智能体工具**：`export_training_trajectory`（`action: "list" | "preview" | "export"`）
- **支持的训练格式**：
  1. `openai_chat`：标准 `messages` + `tools` + `reasoning_content` / `<think>` SFT 格式（兼容 TRL、verl、Axolotl、Slime、Miles、vLLM）。
  2. `sharegpt`：多轮 `conversations`（`human` / `function_call` / `observation` / `gpt`）+ `system` + `tools`（兼容 LLaMA-Factory）。
  3. `agent_steps`：逐步展开的决策记录（`prompt_messages`、`tools`、`action`、`observations`、`usage`、`reward`、`done`），用于 RL / GRPO 与过程奖励建模（PRM）。
  4. `raw_trajectory`：完整的结构化轮次/步骤轨迹，附 token 与错误统计。
