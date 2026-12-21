[English](../../README.md) | **中文**

<p align="center">
  <img src="../../public/logo.png" width="100" height="100" style="border-radius: 20%;" alt="AgentSCAD Logo" />
</p>

<h1 align="center">AgentSCAD</h1>

<p align="center">
  <strong>开源 CAD 智能体，从自然语言设计到几何验证与迭代。</strong>
</p>

<p align="center">
  <a href="https://agentscad.vercel.app"><img src="https://img.shields.io/badge/Live_Demo-open-orange" alt="Live Demo" /></a>
  <img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" />
  <img src="https://img.shields.io/badge/OpenSCAD-Native_%7C_WASM-blue" alt="OpenSCAD" />
  <img src="https://img.shields.io/badge/Benchmark-13_families-2ea44f" alt="Benchmark" />
</p>

用文字描述零件，或在本地导入带尺寸的工程图，生成可编辑的 OpenSCAD 源码、STL 网格和 PNG 预览。已有 STEP 实体也可以直接在本地修改。每次改动后都能查看新几何的测量结果和已执行的检查。

[在线体验](https://agentscad.vercel.app) · [快速开始](#快速开始) · [工程图与 STEP](#导入工程图或编辑-step) · [编码智能体](#在编码智能体中调用-agentscad) · [评测](#几何验证与评测) · [文档](../README.md)

**CADGenBench 外部评测：** [官方总分 0.4313](https://huggingface.co/datasets/HuggingAI4Engineering/cadgenbench-submissions/resolve/main/reports/agentscad_agentscad-ee43140-astra-assisted_20261216-173217.html)，49 道工程图题交付 **48 份结构有效的 STEP**。[评测方法和局限](#cadgenbench)。

![浅色英文工作台，中央为滑块曲柄，右侧为尺寸和检查面板，底部为 Composer](../images/agentscad-workspace-light-en.png)

## 快速开始

安装 [Bun](https://bun.sh) 和 [OpenSCAD](https://openscad.org/downloads.html)。克隆仓库后，按需选择工作台或命令行，两者可以独立使用。

```bash
git clone https://github.com/Kevoyuan/AgentSCAD.git
cd AgentSCAD
```

### 浏览器工作台

确保终端能运行 `openscad`，或在启动服务前将可执行文件路径写入 `.env` 的 `OPENSCAD_BIN`。

```bash
bun install --frozen-lockfile
cp .env.example .env
mkdir -p db && touch db/dev.db
bun run db:generate
bun run db:push
bun run dev
```

1. 打开 [localhost:3000](http://localhost:3000)，进入 **设置 → 提供方**。选择[服务商](../../src/lib/provider-catalog.ts)，按需填写密钥，测试连接并保存。
2. 在输入框中选择模型，试试下面的[安装板示例](#在工作台里完成一次迭代)。展开输入框上方的执行轨迹，可查看工具调用和错误。

本地工作台使用 SQLite，提供方设置保存在 `.agentscad/providers.json`。在需求中写明 `不联网` 可跳过网页检索，模型请求仍会发往所选服务商。各平台配置见[开发说明](../DEVELOPMENT.md)。

也可在仓库根目录准备好 `.env` 后运行 `docker compose up --build` 启动 Docker 工作台。

### CLI

在 macOS 或 Linux 上，先确保终端能找到 Python 3、[uv](https://docs.astral.sh/uv/)、Bun 和 `openscad`。从仓库根目录安装 CLI，再用自带的铰链销试跑，无需模型密钥。

```bash
python3 scripts/package/install-cli.py
export PATH="$HOME/.local/bin:$PATH"
agentscad doctor
agentscad inspect examples/verify/two-part-hinge/pin.stl --json
agentscad rebuild examples/verify/two-part-hinge/pin.scad --set length_mm=16 --out pin-build
agentscad inspect pin-build/pin.stl --json
```

对比两次 JSON 输出中的 `result.bounds.size`，包围盒尺寸应从 `[8, 8, 12]` 变为 `[8, 8, 16]` mm。新源码、网格和预览在 `pin-build/`。重复运行时请换一个新目录。

[安装器](../integrations/CLI.md#running-it)会创建一份独立副本，使用单独的数据库和提供方设置。更新仓库后，重新运行安装器即可升级。将 `~/.local/bin` 加入 shell 启动配置，后续终端也能直接使用 `agentscad`。

## 在工作台里完成一次迭代

| 操作 | 在底部 Composer 中尝试 |
| --- | --- |
| 创建 | 输入「设计一块长 80 mm、宽 40 mm、厚 5 mm 的安装板，带两个直径 4 mm 的通孔」。遇到歧义时先确认设计意图。 |
| 修改 | 选中带可编辑厚度参数的零件，输入 `厚度改为 6 mm`。匹配到参数后直接重建，无需再调用模型。 |
| 提问 | 输入 `/ask 这个零件的孔距由哪个参数控制？`。问答保留当前几何。 |
| 检查与修复 | 输入 `检查` 重新检查，或用 `查看检查结果` 打开已有结果。需要修改时输入 `修复`。 |
| 复用 | 打开 **Cases**，使用案例或保存为可调参数的 Skill。相似设计会提示本机保存的参考，点击附加后才会随新任务发送。 |

### 示例 · 六件式滑块曲柄

![六件式滑块曲柄，橙色连杆连接滑块与曲柄](../images/agentscad-slider-crank-detail.png)

*上图为案例效果图。工作台按分离的网格区域辅助分色，颜色不代表零件身份或验证结果。*

截图使用[基准参考源码](../../bench/slider/submissions/slider-crank-guided-8-28/reference.scad)渲染，曲柄半径 8 mm，连杆长 28 mm。可以试着输入 `rod_length = 30`，观察重建后的变化。修改后的版本需要重新验证。

[原始任务](../../bench/slider/tasks/slider-crank-guided-8-28.json)要求先拆前导轨再取偏心键，并检查顺序颠倒时导轨是否挡住键。截图仅展示几何，装拆结论以对应版本的测量报告为准。

<details>
<summary>查看基准任务的英文原文</summary>

> Build a single-cylinder slider-crank with an 8 mm crank and a 28 mm rod, plus an eccentric retaining key and a front guide. A correct removal takes the guide before the key; the wrong order must be blocked by the guide. All six parts must export separately.

</details>

## 导入工程图或编辑 STEP

请在 [localhost:3000](http://localhost:3000) 的本地工作台操作。在线演示不提供这项导入功能。已安装 CLI 的用户可直接复用它的 Python 环境。

<details>
<summary>只用工作台？展开查看如何用 uv 安装 Python 依赖</summary>

```bash
cad_env="$HOME/.local/share/agentscad/.agentscad/python"
test -x "$cad_env/bin/python" || uv venv --python 3.12 "$cad_env"
uv pip install --python "$cad_env/bin/python" 'build123d==0.10.0' 'cadquery-ocp<8' trimesh manifold3d scipy opencv-python-headless pyyaml
```

如需使用其他 Python 环境，请在启动工作台前将 `AGENTSCAD_CAD_PYTHON` 设为解释器的绝对路径。

</details>

点击输入框旁的**回形针**，选择或拖入最大 32 MB 的文件。每次成功导入都会新建任务。

- **PNG、JPEG、WebP 图纸**。选择视觉模型，按需补充单位或视图说明，点击「从图纸建模」。图像会发送给模型。AgentSCAD 在本地执行生成的 OpenSCAD，测量网格并对照投影。检查失败时默认尝试修复一次。在「测量结果」中复核不确定的尺寸。
- **STEP、STP 实体**。用英文输入 `Shrink the diameter of the largest bore by 5mm.`，将最大孔的直径缩小 5 mm。当前支持单实体的部分孔径和孔距调整、移除孔和端面延伸。**离线编辑前请关闭视觉匹配**，否则匹配不明确时可能向模型发送投影视图和尺寸。

![工作台中的 STEP 编辑结果，回读孔径为 7 mm](../images/agentscad-step-import.png)

「STEP」和「导入报告」下载的是导入时的快照。工作台会回读实体并检查有效性。请只使用可信文件，妥善保管 `.agentscad/import-cache` 中的模型响应。

## 在编码智能体中调用 AgentSCAD

| 目标 | 接入方式 |
|---|---|
| 让编码智能体按工作流调用 CAD 工具 | 在项目内运行 `agentscad skills install codex`；Claude Code 将末尾的 `codex` 换为 `claude`。[技能安装与可选 MCP 配置](../integrations/AGENT_SKILL.md#install)。 |
| 在终端或脚本中自动化建模 | [安装 CLI](#cli)，用 `--help` 查看示例，用 `--json` 获取结构化结果。 |
| 让 MCP 客户端直接调用工具 | 配置本地 [stdio 服务](../integrations/MCP.md)，按下方说明选择工具集。 |
| 在 TypeScript 应用中集成引擎 | 从 `src/sdk/index.ts` 导入 `createAgentSCAD`，参考 [SDK 示例](../integrations/SDK.md)。 |

### 图纸与 STEP 命令

**编码智能体已读图时，不用再配模型密钥。** 让智能体将源码保存为 `plate.scad`，再由 AgentSCAD 在本地渲染、测量和回读 STEP。可用 [`--constraints`](../integrations/CLI.md#host-supplied-inputs) 提交图纸中的尺寸要求。省略 `--source` 时，AgentSCAD 会使用单独配置的视觉模型生成源码。

```bash
agentscad drawing build plate.png --source plate.scad --out plate-build --json
```

STEP 编辑默认离线。以下示例需要一个孔径大于 2 mm 的单实体零件。

```bash
agentscad step inspect part.step --json
agentscad step edit part.step "Shrink the diameter of the largest bore by 2mm." --no-vision --out modified
agentscad step inspect modified/model.step --json
```

请使用新输出目录。使用导出的实体前，先核对 `summary.json` 中的 `reviewRequired` 和测量结果。

### 按任务选择命令

<!-- task-guide -->
| 任务 | 查看示例和用法 |
|---|---|
| 检查运行环境 | `agentscad doctor --help` |
| 离线识别图纸格式 | `agentscad drawing inspect --help` |
| 校验或生成读图结果 | `agentscad drawing interpret --help` |
| 用图纸和可选源码建模 | `agentscad drawing build --help` |
| 拉伸 DXF 或 SVG 轮廓 | `agentscad drawing extrude --help` |
| 离线测量 STEP 实体 | `agentscad step inspect --help` |
| 用英文指令编辑 STEP 实体 | `agentscad step edit --help` |
| 修改 OpenSCAD 参数 | `agentscad edit --help` |
| 从 OpenSCAD 生成 STL 和 PNG | `agentscad render --help` |
| 核对 STL 尺寸 | `agentscad validate --help` |
| 检查已有装配网格 | `agentscad verify --help` |
| 从文字请求创建任务 | `agentscad create --help` |
<!-- /task-guide -->

### MCP 工具集

默认的 `modeling` 用于 OpenSCAD 建模，`verification` 用于装配检查，`agent` 用于任务和知识库，`core` 用于查询可用能力。`full` 包含共享工具。读图、图纸建模、STEP 检查和编辑需单独选择[本地 `cad-import` 配置](../integrations/MCP.md#local-drawing-and-step-tools)。

在仓库根目录启动服务。如设计文件位于其他目录，请把 `"$PWD"` 换成该目录的绝对路径。

```bash
bun src/mcp/server.ts --profile cad-import --workspace "$PWD"
```

调用 `cad_drawing_build` 时传入 `source` 或 `sourcePath` 即可离线建模。STEP 编辑仅在显式传入 `vision: true` 时启用视觉匹配。远程 MCP 默认关闭，不提供上述四个本地导入工具。

[示例](../integrations/EXAMPLES.md) · [远程 MCP](../integrations/REMOTE_MCP.md) · [打包](../integrations/PACKAGING.md) · [安全边界](../integrations/SECURITY.md) · [集成验证记录](../AGENT_INTEGRATION.md)

## 智能体如何工作

```mermaid
flowchart TD
  A[Composer] --> L[导入图纸或 STEP 实体]
  L --> M[视觉建模或实体编辑]
  M --> N[回读 STEP 并保存导入快照]
  A --> B[意图路由]
  B --> C[问答或查看结果]
  B --> D[参数重建]
  B --> E[创建或修复]
  E --> F[运行时与工具注册表]
  F --> G[按需澄清、规划与生成]
  G --> H[OpenSCAD 渲染]
  D --> H
  H --> I[几何检查]
  I -->|失败且有剩余次数| J[调整修复策略]
  J --> F
  I -->|通过或需复核| K[产物与检查记录]
```

简单几何可以在本地直接生成。尺寸明确时，智能体可以一次完成需求理解和建模。遇到复杂请求时，会先分析需求，必要时请你澄清。自动修复默认尝试一次。详见[架构](../ARCHITECTURE.md)、[技能](../SKILLS.md)和[设计记忆](../MEMORY.md)。

## 几何验证与评测

安装 Bun 依赖后，在仓库根目录用自带的双件铰链示例验证已有 STL，无需模型密钥。

```bash
bun run verify --spec examples/verify/two-part-hinge/verify.json --out report.json
```

[验证器](../VERIFY_CLI.md)按规格检查网格，结果分为 `PASS`、`FAIL`、`SKIP`、`ERROR`、`NOT_RUN`。仅提供 STL 时，源码运动检查为 `NOT_RUN`。采样姿态通过不能证明连续运动无碰撞，也不能证明实物可制造。

**AgentSCAD 功能装配基准（2026-12-05）** 覆盖 13 个家族、126 个案例。27 个研究者编写的参考提交全部通过，93 个对抗提交中 82 个被拒绝、11 个明确不支持，另有 6 个回放未计分。此次运行未调用模型，L3–L5 自主生成基线仍为 `NOT_RUN`。

[完整评测报告](../BENCHMARK_REPORT.md) · [复现命令](../../bench/README.md) · [证据范围](../EVIDENCE_MODEL.md) · [失败案例](../FAILURE_ATLAS.md)

### 新增 STEP 编辑盲测

使用五个新的普通安装件编辑任务和一个歧义任务，相同的 GPT-6.2 Astra Ultra 模型在有无 AgentSCAD 的两组对照中均达到 **5/5 几何精确、1/1 正确澄清**。AgentSCAD 组全部五项通过原生 MCP 执行，与独立参考件的双向体积差为零。该测试证明可复用的受验证执行路径，不代表高于裸模型的正确率或速度。[结果与局限](../evaluations/step-holdout-20261219.md)。

### CADGenBench

[官方逐题报告](https://huggingface.co/datasets/HuggingAI4Engineering/cadgenbench-submissions/resolve/main/reports/agentscad_agentscad-ee43140-astra-assisted_20261216-173217.html) · [参评提交](https://github.com/Kevoyuan/AgentSCAD/commit/ee4314044fb76c001a0bb75878be2fb8a1d9957e) · [运行与验形说明](../../bench/cadgenbench/README.md)

**官方 CAD Score：0.4313。** 2026-12-16 提交，评测版本 v0.1.0，数据版本 `f76f96558581`。榜单已自动出分，评测方法尚未经过人工核验。

| 任务 | 全题 CAD Score | 有效 STEP | 有效产物平均分 |
| --- | ---: | ---: | ---: |
| 工程图 → STEP | 0.5472 | 48 / 49 | 0.5586 |
| 自然语言编辑 STEP | 0.2538 | 10 / 32 | 0.8122 |
| 总体 | **0.4313** | **58 / 81（71.6%）** | — |

![CADGenBench 分数对照：总分接近，AgentSCAD 的图纸生成更高，Mecado 的 STEP 编辑更高。](../images/cadgenbench-score-profile.svg)

**结果说明了什么。** 图纸重建在 49 道题中交付了 48 份结构有效的 STEP；10 份有效编辑结果的平均分为 **0.8122**，只代表这 10 道，不代表整个编辑赛道。对于受支持的编辑，AgentSCAD 从源件几何定位特征，执行后重新读取 STEP 并检查需要保留的部分。本次投稿未纳入无法可靠定位或验证的编辑。结构有效不等于尺寸与细节完全正确。

**如何评测。** GPT-6.3 Astra（Ultra）辅助解读了 19 道原始图纸，也参与了部分未解决 STEP 编辑题的方案分析。另外 29 道图纸题沿用已有建模方案。48 份图纸 STEP 均由 AgentSCAD 重新导出，没有复用旧 STEP。提交的 10 份 STEP 编辑结果使用原始指令和源件，均由 AgentSCAD 原生 CLI 生成，没有调用模型。待复核草稿未纳入提交。候选先通过独立结构检查，再由 CADGenBench 统一计分。这是混合工作流，不是全量从零自主生成或单一模型的成绩。

**为什么 23 道没有交件。** 22 道编辑题中，11 道被默认流程判为需澄清（试验规划器进一步处理时，5 道没有给出可靠方案，6 道在读取几何时超时）；另有 6 道缺少可执行的编辑方法、4 道源件存在几何问题、1 道导出的 STEP 因网格非流形未通过独立检查。图纸 #109 不在本次执行范围，未运行。按[官方评分规则](https://github.com/huggingface/cadgenbench/blob/main/docs/benchmark/submission.md)，所有未交件题目计为 0 分。

**同一基准下的对照。** [公开结果](https://huggingface.co/datasets/HuggingAI4Engineering/cadgenbench-submissions)中，已人工核验的 Mecado · Claude Opus 5 Max + Build123d 基线总分 **0.4323**，与这次接近。AgentSCAD 图纸生成更高（**0.5472** 对 **0.3614**），STEP 编辑更低（**0.2538** 对 **0.5407**）。这是两套参评系统在同一基准上的对照，不是底层模型能力的比较。

## 开发与贡献

基于 Next.js、React、TypeScript 和 Three.js，使用原生 OpenSCAD 或 WASM 渲染。托管部署使用 PostgreSQL 和 Vercel Blob。

[贡献指南](../../.github/CONTRIBUTING.md) · [常见问题](../TROUBLESHOOTING.md) · [更新日志](../CHANGELOG.md) · [MIT 许可证](../../LICENSE)

修改 `src/cli/guide.ts` 中的任务说明后，运行 `bun scripts/sync-cli-guide.ts`，同步更新中英文 README、CLI 文档和 Agent Skill。
