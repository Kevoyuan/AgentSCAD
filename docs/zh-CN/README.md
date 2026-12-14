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

用一句话描述零件，得到可编辑的 OpenSCAD 源码、STL 模型和 PNG 预览。改尺寸时可以直接重建，检查装配时可以追溯到具体零件、姿态和测量结果。

[在线体验](https://agentscad.vercel.app) · [本地运行](#快速开始) · [文档导航](../README.md)

![浅色英文工作台，中央为滑块曲柄，右侧为尺寸和检查面板，底部为 Composer](../images/agentscad-workspace-light-en.png)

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

## 快速开始

安装 [Bun](https://bun.sh) 和 [OpenSCAD CLI](https://openscad.org/downloads.html)。确保终端能运行 `openscad`，或在 `.env` 中设置 `OPENSCAD_BIN`。

```bash
git clone https://github.com/Kevoyuan/AgentSCAD.git
cd AgentSCAD
bun install --frozen-lockfile
cp .env.example .env
mkdir -p db && touch db/dev.db
bun run db:generate
bun run db:push
bun run dev
```

也可以在仓库根目录准备好 `.env` 后执行 `docker compose up --build`。详见[开发说明](../DEVELOPMENT.md)。

1. 打开 [localhost:3000](http://localhost:3000)，进入 **设置 → 提供方**。选择预设，按需填入密钥，测试并保存。
2. 在 Composer 中选择模型。支持 OpenAI、Anthropic、Gemini、DeepSeek、OpenRouter、Ollama 等[预设](../../src/lib/provider-catalog.ts)。工作台自动获取可发现的模型，思考强度仅在识别到支持的档位时显示。
3. 输入需求并发送。展开输入框上方的执行轨迹，查看工具调用、时间戳和失败步骤。

本地模式使用 SQLite 和本机文件，密钥保存在 `.agentscad/providers.json`。模型请求会发往所选服务商。在需求中写明 `不联网` 可跳过外部检索，仍可能调用模型。

## 导入工程图或编辑 STEP

在本地工作台点击输入框旁的**回形针**，可拖入最大 32 MB 的文件。每次导入都会新建任务。首次使用，请在仓库根目录用 [uv](https://docs.astral.sh/uv/) 安装 Python 依赖。

```bash
cad_env="$HOME/.local/share/agentscad/.agentscad/python"
test -x "$cad_env/bin/python" || uv venv --python 3.12 "$cad_env"
uv pip install --python "$cad_env/bin/python" 'build123d==0.10.0' 'cadquery-ocp<8' trimesh manifold3d scipy opencv-python-headless pyyaml
```

- **PNG、JPEG、WebP 图纸**。选择视觉模型，按需补充单位或视图说明，点击「从图纸建模」。系统生成 OpenSCAD、测量网格并对照图纸投影，可选一次自动修复。展开「测量结果」查看实测尺寸和待确认项。
- **STEP、STP 实体**。输入英文指令，例如 `Shrink the diameter of the largest bore by 5mm.`，将最大孔的直径缩小 5 mm。当前支持单实体的部分孔径、孔距调整、移除孔和端面延伸。匹配失败时可将投影视图和候选尺寸发送至视觉模型。关闭视觉匹配即可离线编辑。

![工作台中的 STEP 编辑结果，回读孔径为 7 mm](../images/agentscad-step-import.png)

「STEP」和「导入报告」下载导入时的快照。工作台执行本地实体回读检查。批量评测和官方有效性检查见 [CADGenBench 运行说明](../../bench/cadgenbench/README.md)。请在本地使用可信文件，工作台会执行生成的 OpenSCAD，并在 `.agentscad/import-cache` 缓存模型响应。

macOS 或 Linux 用户可在仓库根目录安装[命令行工具](../integrations/CLI.md#running-it)。安装器会复用上述 Python 环境。确认 `~/.local/bin` 在 PATH 中后，就能在任意设计目录直接运行 `agentscad`。

```bash
python3 scripts/package/install-cli.py
```

```bash
agentscad drawing build plate.png --out plate-build --json
agentscad step inspect plate-build/model.step --json
agentscad step edit plate-build/model.step "Shrink the diameter of the largest bore by 2mm." --no-vision --out smaller-bore
```

### 按任务选择命令

<!-- task-guide -->
| 任务 | 查看示例和用法 |
|---|---|
| 检查运行环境 | `agentscad doctor --help` |
| 离线识别图纸格式 | `agentscad drawing inspect --help` |
| 用视觉模型读取图纸尺寸 | `agentscad drawing interpret --help` |
| 用视觉模型从图纸建模 | `agentscad drawing build --help` |
| 拉伸 DXF 或 SVG 轮廓 | `agentscad drawing extrude --help` |
| 离线测量 STEP 实体 | `agentscad step inspect --help` |
| 用英文指令编辑 STEP 实体 | `agentscad step edit --help` |
| 修改 OpenSCAD 参数 | `agentscad edit --help` |
| 从 OpenSCAD 生成 STL 和 PNG | `agentscad render --help` |
| 核对 STL 尺寸 | `agentscad validate --help` |
| 检查已有装配网格 | `agentscad verify --help` |
| 从文字请求创建任务 | `agentscad create --help` |
<!-- /task-guide -->

使用 MCP 时，选择[本地 `cad-import` 配置](../integrations/MCP.md#local-drawing-and-step-tools)接入读图、建模和 STEP 工具。离线编辑请传 `vision: false`。

## 智能体如何工作

```mermaid
flowchart TD
  A[Composer] --> B[意图路由]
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

简单几何可走本地路径。尺寸清晰的请求可以合并理解与生成，复杂请求可单独分析。自动修复默认尝试一次。详见[架构](../ARCHITECTURE.md)、[技能](../SKILLS.md)和[设计记忆](../MEMORY.md)。

## 几何验证与评测

用自带的双件铰链示例验证已有 STL，无需模型密钥。

```bash
bun run verify --spec examples/verify/two-part-hinge/verify.json --out report.json
```

[验证器](../VERIFY_CLI.md)按规格检查网格，结果分为 `PASS`、`FAIL`、`SKIP`、`ERROR`、`NOT_RUN`。仅提供 STL 时，源码运动检查为 `NOT_RUN`。采样姿态通过不能证明连续运动无碰撞，也不能证明实物可制造。

**2026-12-05 公开评测**覆盖 13 个家族、126 个案例。27 个研究者编写的参考提交全部通过，93 个对抗提交中 82 个被拒绝、11 个明确不支持，另有 6 个回放未计分。此次运行未调用模型，L3–L5 自主生成基线仍为 `NOT_RUN`。

[完整评测报告](../BENCHMARK_REPORT.md) · [复现命令](../../bench/README.md) · [证据范围](../EVIDENCE_MODEL.md) · [失败案例](../FAILURE_ATLAS.md)

## 在编码智能体中调用 AgentSCAD

同一套 CAD 引擎也能脱离工作台，在 [Bun](https://bun.sh) 下的仓库副本中运行：

- **CLI** —— `bun run agentscad` 运行 `src/cli/agentscad.ts`。
- **MCP stdio 服务** —— `bun run agentscad:mcp` 运行 `src/mcp/server.ts`。
- **TypeScript SDK** —— `src/sdk/index.ts` 导出 `createAgentSCAD`。

```bash
bun run agentscad -- doctor --json
bun run agentscad -- render model.scad --out out --json
bun run agentscad -- verify --spec examples/verify/two-part-hinge/verify.json --out report.json
bun run agentscad -- cases search hinge --limit 5 --json
```

三种接口调用同一个核心操作并返回同一种响应结构。直接、装配和知识操作都不需要数据库、网络、模型调用或浏览器。`agentscad` 这个 npm 包尚未发布，因此不存在 `npx agentscad`。

另有本地分发包：`bun scripts/package/build-distribution.ts` 会打出 `dist/agentscad-<version>.tgz`，`npm install ./dist/agentscad-<version>.tgz` 可在仓库外安装 `agentscad` CLI、`agentscad-mcp` 服务和 `agentscad/sdk`（仅支持 Bun，未发布）。远程 MCP 默认关闭，启用方式见 [REMOTE_MCP](../integrations/REMOTE_MCP.md)。

[CLI](../integrations/CLI.md) · [SDK](../integrations/SDK.md) · [MCP](../integrations/MCP.md) · [示例](../integrations/EXAMPLES.md) · [智能体技能](../integrations/AGENT_SKILL.md) · [远程 MCP](../integrations/REMOTE_MCP.md) · [打包](../integrations/PACKAGING.md) · [安全边界](../integrations/SECURITY.md) · [集成验证记录](../AGENT_INTEGRATION.md)

## 开发与贡献

基于 Next.js、React、TypeScript 和 Three.js，使用原生 OpenSCAD 或 WASM 渲染。托管部署使用 PostgreSQL 和 Vercel Blob。

[贡献指南](../../.github/CONTRIBUTING.md) · [常见问题](../TROUBLESHOOTING.md) · [更新日志](../CHANGELOG.md) · [MIT 许可证](../../LICENSE)
