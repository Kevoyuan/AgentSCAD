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
  <a href="#cadgenbench-与基准评测"><img src="https://img.shields.io/badge/CADGenBench-0.7914_(81%2F81_valid)-2ea44f" alt="CADGenBench 0.7914" /></a>
  <img src="https://img.shields.io/badge/Assembly_Benchmark-13_families-2ea44f" alt="Assembly Benchmark" />
  <img src="https://img.shields.io/badge/OpenSCAD-Native_%7C_WASM-blue" alt="OpenSCAD" />
  <img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" />
</p>

用文字描述零件，或在本地导入带尺寸的工程图，生成可编辑的 OpenSCAD 源码、STL/STEP 实体和 PNG 预览；也可以用自然语言离线编辑已有 STEP 实体。每次改动后，都能查看独立的几何证据——HLR 工程图投影对比、3D 剖视对比、双向布尔体积证明与装配检查——再决定是否采用。

[在线体验](https://agentscad.vercel.app) · [CADGenBench](#cadgenbench-与基准评测) · [快速开始](#快速开始) · [部署](#部署) · [工程图与 STEP](#导入工程图或编辑-step) · [编码智能体](#在编码智能体中调用-agentscad) · [文档](../README.md)

![浅色英文工作台，中央为滑块曲柄，右侧为尺寸和检查面板，底部为 Composer](../images/agentscad-workspace-light-en.png)

### 核心能力

- **自然语言 / 工程图 → 参数化 CAD**：从文字描述或带尺寸的 PNG/JPEG/WebP 工程图生成可编辑 OpenSCAD、STL 网格与 STEP 实体。
- **离线 STEP 自然语言编辑**：在本地直接修改已有 STEP 实体的孔径、孔距、删孔与端面延伸，并输出双向布尔体积证明。
- **独立几何验证**：通过正交与 3D 剖视 HLR 消隐投影对比（`drawing.diff`）、壁厚/网格检查与多零件装配检查验证几何正确性。
- **人机双入口**：同时提供浏览器工作台、CLI、MCP 服务（`modeling`、`verification`、`cad-import`）与 TypeScript SDK。

## CADGenBench 与基准评测

### CADGenBench — 综合 0.7914 · 81 / 81 STEP 全部有效（100%）

[CADGenBench](https://huggingface.co/spaces/HuggingAI4Engineering/CADGenBench) 在两条赛道上评估 CAD 系统：**工程图 → STEP 重建**（49 张带尺寸工程图）与 **自然语言 STEP 编辑**（32 个实体编辑任务）。

2026 年 12 月 23 日，AgentSCAD 0.6.2.0 CLI（[提交 `5453cc8`](https://github.com/Kevoyuan/AgentSCAD/commit/5453cc8)）在 CADGenBench v0.1.0（数据版本 `f76f96558581`）上取得综合 **0.7914**（较 12 月 22 日 **+45.1%**，较 12 月 16 日 **+83.5%**），**81/81（100.0%）输出 STEP 全部通过结构有效性检查**。

| 赛道 | 基线 (12/16) | 离线 CLI (12/22) | Waves 1–3 + HLR (12/23) | ROI + 唯一语义匹配 (12/23) | 有效 STEP |
| --- | ---: | ---: | ---: | ---: | ---: |
| 工程图 → STEP | 0.5472 | 0.7077 | 0.8206 | **0.8333** | **49 / 49 (100.0%)** |
| 自然语言 STEP 编辑 | 0.2538 | 0.2975 | 0.6970 | **0.7274** | **32 / 32 (100.0%)** |
| **综合总分** | **0.4313** | **0.5456** | **0.7717** | **0.7914** | **81 / 81 (100.0%)** |

![AgentSCAD 五次 CADGenBench 提交的分数演进图：从 0.4313（58/81 有效）提升至 0.7914（81/81 有效），附 WebMesh v4.3 已核验参考线 0.8756](../images/cadgenbench-progression.svg)

- **榜单位置（2026-12-22 快照）**：对比同基准版本下 1,295 份已完成提交，**0.7914** 排第 **129 位（前 10.0%）**（在 1,275 份未人工核验提交中排第 124 位）；已人工核验的头部系统分数仍更高（WebMesh v4.3 为 **0.8756**）。
- **评测口径与边界**：外部自动评分已完成，人工核验待进行（`unvalidated`）。`5453cc8` 属于参考前序评测报告迭代的**多提交增量运行**，而非盲测基线；已审计的评测脚本与核心模块零硬编码样本 ID。STEP 结构有效不代表尺寸完全准确或实物可直接制造。

[榜单](https://huggingface.co/spaces/HuggingAI4Engineering/CADGenBench) · [公开评分记录](https://huggingface.co/datasets/HuggingAI4Engineering/cadgenbench-submissions) · [完整分数历史、装配检查与 STEP 对照实验](../evaluations/cad-results.zh-CN.md)

### 功能装配体基准验证

**AgentSCAD 功能装配体基准**包含 **13 个家族、126 个用例**（27/27 参考设计通过；93 个对抗样本中拦截 82 个、明确标记不支持 11 个；零模型调用）。安装 Bun 依赖后，可在仓库根目录无密钥离线运行自带双件铰链验证：

```bash
bun run verify --spec examples/verify/two-part-hinge/verify.json --out report.json
```

[验证器](../VERIFY_CLI.md)按规格检查网格，输出 `PASS`、`FAIL`、`SKIP`、`ERROR` 或 `NOT_RUN`。仅提供 STL 时源码运动检查保持 `NOT_RUN`，采样姿态通过不能证明连续无碰撞运动或实物可制造。

## 快速开始

| 我想做什么 | 从哪里开始 | 需要准备 |
|---|---|---|
| 在界面中设计并迭代 *（推荐）* | [浏览器工作台](#浏览器工作台) | Node.js 22.22+、OpenSCAD 和模型服务 |
| 免装本机 OpenSCAD 快速自托管 | [Docker Compose](#部署) | Docker 和模型服务 |
| 命令行自动化或接入编码智能体 | [完整版 CLI](#cli) | Python 3、uv、Bun 和 OpenSCAD |
| 导入工程图或编辑 STEP 实体 | [工程图与 STEP 环境](#导入工程图或编辑-step) | 本地工作台或完整版 CLI，另需 Python 工具 |

### 浏览器工作台

从仓库根目录启动。先确保终端能运行 `openscad`，或将其绝对路径写入 `.env` 的 `OPENSCAD_BIN`。

```bash
git clone https://github.com/Kevoyuan/AgentSCAD.git
cd AgentSCAD
npm install
cp .env.example .env
mkdir -p db && touch db/dev.db
npm run db:generate
npm run db:push
npm run dev
```

1. 打开 [localhost:3000](http://localhost:3000) → **设置 → 提供方**，选择[服务商](../../src/lib/provider-catalog.ts)，按需填写密钥并测试保存。
2. 在输入框选择模型，试试下面的[安装板示例](#在工作台里完成一次迭代)。展开输入框上方的执行轨迹，可查看工具调用与报错。

本地工作台使用 SQLite，提供方配置保存在 `.agentscad/providers.json`。需求中注明 `不联网` 可跳过网页检索，模型请求仍会发往所选服务商。Windows PowerShell 与各平台说明见[开发说明](../DEVELOPMENT.md)。

### CLI

在 macOS 或 Linux 上，确保终端能找到 Python 3、[uv](https://docs.astral.sh/uv/)、Bun 和 `openscad`。在仓库根目录安装 CLI，并用自带铰链销试跑（无需模型密钥）：

```bash
python3 scripts/package/install-cli.py
export PATH="$HOME/.local/bin:$PATH"
agentscad doctor
agentscad inspect examples/verify/two-part-hinge/pin.stl --json
agentscad rebuild examples/verify/two-part-hinge/pin.scad --set length_mm=16 --out pin-build
agentscad inspect pin-build/pin.stl --json
```

对比两次 JSON 中的 `result.bounds.size`，尺寸会从 `[8, 8, 12]` 变为 `[8, 8, 16]` mm，新源码、网格与预览保存在 `pin-build/`（重复运行请更换目录）。[CLI 安装器](../integrations/CLI.md#running-it)会创建带独立数据库与配置的快照，拉取代码更新后重新运行即可升级。

<details>
<summary>独立离线命令行包（.tgz，运行时仅需 Node.js）</summary>

独立包尚未发布到 npm。需要时按[打包指南](../integrations/PACKAGING.md)用 Bun 从源码构建，将 `dist/` 中的 `.tgz` 放到 `model.stl` 同目录后用 Node.js 22.22+ 离线运行：

```bash
npx --offline --yes --package=./agentscad-0.6.2.0.tgz agentscad inspect model.stl --json
```

检查 STL 无需模型密钥或渲染器；原生重建需要 [OpenSCAD](https://openscad.org/downloads.html)。需要数据库任务管理请使用上方完整版 CLI。

</details>

## 部署

| 部署方式 | 数据库与存储 | OpenSCAD 后端 | 工程图与 STEP 导入 |
|---|---|---|---|
| **本地工作台** | SQLite (`db/dev.db`) + 本地磁盘 | 原生 `openscad`（可选 WASM） | 支持（需本地 Python 环境） |
| **Docker Compose** | SQLite (`./db`) + `./public/artifacts` | 默认 WASM（可切原生） | 可选（需配置 Python 环境） |
| **Vercel / 云端** | PostgreSQL + Vercel Blob | WASM | 托管演示版不开放 |

### Docker Compose 自托管

在仓库根目录准备好 `.env`（至少配置一个模型提供方密钥，如 `OPENROUTER_API_KEY`、`DEEPSEEK_API_KEY` 或 `MIMO_API_KEY`），在 `3000` 端口启动容器：

```bash
cp .env.example .env
docker compose up --build
```

- 默认启用 `AGENTSCAD_OPENSCAD_BACKEND=wasm`，宿主机无需安装 OpenSCAD（如需原生渲染，可改为 `native` 并设置 `OPENSCAD_BIN`）。
- 数据库持久化到 `./db`，渲染生成的 STL/PNG 持久化到 `./public/artifacts`。

### Vercel / 云端部署

仓库根目录已包含 [`vercel.json`](../../vercel.json)（构建命令为 `node scripts/prepare-vercel-prisma.mjs && bun run build`）。云端生产部署使用 PostgreSQL（`DATABASE_URL`）、Vercel Blob 存储产物与 WASM OpenSCAD 后端。默认配置中 `git.deploymentEnabled` 为 `false`，仅在显式触发时部署。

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

截图使用[基准参考源码](../../bench/slider/submissions/slider-crank-guided-8-28/reference.scad)渲染，曲柄半径 8 mm，连杆长 28 mm。可以试着输入 `rod_length = 30`，观察重建后的变化并对新版本重新验证。[原始任务](../../bench/slider/tasks/slider-crank-guided-8-28.json)检查先拆前导轨再取偏心键的顺序约束，装拆结论以对应版本的测量报告为准。

<details>
<summary>查看基准任务的英文原文</summary>

> Build a single-cylinder slider-crank with an 8 mm crank and a 28 mm rod, plus an eccentric retaining key and a front guide. A correct removal takes the guide before the key; the wrong order must be blocked by the guide. All six parts must export separately.

</details>

## 导入工程图或编辑 STEP

请在 [localhost:3000](http://localhost:3000) 的本地工作台操作（在线演示不提供该导入功能）。已安装 CLI 的用户可直接复用其共享 Python 环境。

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

- **PNG、JPEG、WebP 图纸**：选择视觉模型，按需补充单位或视图说明，点击「从图纸建模」。AgentSCAD 在本地执行生成的 OpenSCAD，测量网格并对照投影（默认尝试修复一次）。在「测量结果」中复核不确定的尺寸。
- **STEP、STP 实体**：用英文输入 `Shrink the diameter of the largest bore by 5mm.`，将最大孔直径缩小 5 mm。支持单实体的孔径/孔距调整、删孔与端面延伸。**离线编辑前请关闭视觉匹配**，否则匹配不明确时可能向模型发送投影视图和尺寸。

![工作台中的 STEP 编辑结果，回读孔径为 7 mm](../images/agentscad-step-import.png)

「STEP」和「导入报告」下载的是导入时的快照。请只使用可信文件，妥善保管 `.agentscad/import-cache` 中的模型响应。

### 几何验证：HLR 图纸对比与双向布尔证明

AgentSCAD 不只看“STEP 结构是否合法”，还会为图纸重建与局部编辑生成可复核的独立几何证据：

```mermaid
flowchart LR
  A["工程图 / STEP 输入"] --> B["本地 CLI / MCP 算子"]
  B --> C["实体回读与双向布尔体积证明"]
  B --> D["HLR 投影与剖视对比 (drawing.diff)"]
  C --> E["已验证 STEP 或发起澄清"]
  D --> E
```

**正交视图 HLR 对比（`drawing.diff`）。** 左栏为原始带标注工程图，中栏为重建 STEP 的消隐线投影（含虚线），右栏为对齐叠加差异。绿色为重合边缘，蓝色虚线为隐藏线，橙色为未匹配像素（本例中主要为 `250`、`165`、`Ø60 depth 8`、`21X Ø8.4` 等文字与引线标注）。指标：**IoU 0.929 · EdgeF1 0.962 · Chamfer 0.42% · MATCH**。

![正交底视图 HLR 对比示例：左为原图，中为 CAD 消隐投影，右为叠加差异](../images/drawing-diff-ortho-example.png)

**剖视图 HLR 对比（`SECTION B-B`）。** 支持真实 3D 剖切面，直接核对内部壁厚、筋位和槽阵，而不只比较外轮廓。洋红色为剖切截面。指标：**IoU 0.987 · EdgeF1 0.991 · Chamfer 0.27% · MATCH**。

![SECTION B-B 剖视图 HLR 对比示例：洋红色剖面与工程图对齐](../images/drawing-diff-section-example.png)

**STEP 局部编辑的双向布尔截面证明。** 水平孔缩小（`Ø25 mm → Ø10 mm`）并与竖直 `Ø46 mm` 孔相交的双剖面（`Z = 0` XY 平面与 `X = -25.790 mm` YZ 平面）。橙色区域为精确的 `model − input` 新增实体（单一合法闭合曲面套筒，实测 `16,916.41 mm³`，与解析积分 `16,916.50 mm³` 相差 5 ppm）；`input − model` 为空（`0.0 mm³`），确认零误删且未损伤相邻轴肩与相交孔。

![STEP 局部编辑双向布尔截面证明：橙色为精确新增曲面套筒，误删体积为 0](../images/step-edit-section-proof.png)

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

STEP 编辑默认离线（以下示例需要一个孔径大于 2 mm 的单实体零件）：

```bash
agentscad step inspect part.step --json
agentscad step edit part.step "Shrink the diameter of the largest bore by 2mm." --no-vision --out modified
agentscad step inspect modified/model.step --json
```

请使用新输出目录，使用导出实体前先核对 `summary.json` 中的 `reviewRequired` 和测量结果。

### 按任务选择命令

<!-- task-guide -->
| 任务 | 查看示例和用法 |
|---|---|
| 检查运行环境 | `agentscad doctor --help` |
| 对比图纸视图与 STEP 或 STL 模型 | `agentscad drawing diff --help` |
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

## 开发与贡献

基于 Next.js、React、TypeScript 和 Three.js，使用原生 OpenSCAD 或 WASM 渲染。

[贡献指南](../../.github/CONTRIBUTING.md) · [开发说明](../DEVELOPMENT.md) · [常见问题](../TROUBLESHOOTING.md) · [更新日志](../CHANGELOG.md) · [MIT 许可证](../../LICENSE)

<!-- 维护者提示：修改 src/cli/guide.ts 中的任务说明后，运行 `bun scripts/sync-cli-guide.ts` 同步更新中英文 README、CLI 文档与 Agent Skill。 -->
