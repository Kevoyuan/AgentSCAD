[English](./README.md) | **中文**

<p align="center">
  <img src="./public/logo.png" width="100" height="100" style="border-radius: 20%;" alt="AgentSCAD Logo" />
</p>

<h1 align="center">AgentSCAD</h1>

<p align="center">
  <strong>不只是渲染，而是被测量的 AI CAD。</strong>
</p>

<p align="center">
  <a href="https://agentscad.vercel.app"><img src="https://img.shields.io/badge/Live_Demo-open-orange" alt="Live Demo" /></a>
  <img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" />
  <img src="https://img.shields.io/badge/OpenSCAD-Native_%7C_WASM-blue" alt="OpenSCAD" />
  <img src="https://img.shields.io/badge/Benchmark-13_families-2ea44f" alt="Benchmark" />
</p>

![AgentSCAD 工作台中的导向式滑块曲柄与可编辑参数](./docs/images/agentscad-slider-crank-workspace.png)

AgentSCAD 是一个本地优先的开源 AI CAD 工作区。自然语言需求会被转化为可编辑的参数化 OpenSCAD 代码，由真实的几何引擎编译，再交由确定性代码完成测量与验证，而不是凭渲染图猜测是否可用。

**在线演示：** [agentscad.vercel.app](https://agentscad.vercel.app)

## 为什么做 AgentSCAD

大多数 text-to-CAD 演示停留在“形状看着对”。对于机械零件与装配体，真正的难点从渲染之后才开始：

- **确定性 STL 测量。** 直接解析二进制 STL 网格，构建 BVH 碰撞查询，探测截面与配合间隙，重渲染受控源码姿态，并检验导出后的重构一致性。模型从不负责评判自己的几何结果。
- **五态显式证据语义。** 每项检查都返回 `PASS`、`FAIL`、`SKIP`、`ERROR` 或 `NOT_RUN`。未观测或未执行的检查会如实保留为 `NOT_RUN`，绝不静默伪装为通过。
- **版本绑定证据（`assembly-evidence/v19-*`）。** 报告绑定源码 SHA-256、规格 SHA-256、已确认的需求指纹、逐件 STL 哈希以及检查器/后端版本。过期结果仅作历史记录，不能作为当前修改版本的通过凭据。
- **本地优先的自带密钥（BYO-key）工作流。** 任务、产物、SQLite 历史和模型密钥均保留在本机。从 OpenSCAD 提取的参数可通过步进器微调并本地重建，无需再次调用大模型；用户验收通过只追加的 `JobOutcome` 账本记录，与流水线的 `DELIVERED` 状态严格区分。

## 工作流与测量维度

```text
自然语言需求 ─▶ 意图检查（有歧义先确认） ─▶ 参数化 OpenSCAD ─▶ 原生 / WASM 渲染（STL + PNG） ─▶ 确定性检查与受限修复 ─▶ 参数微调与版本绑定导出
```

- 存在歧义的需求会在生成前停在 `HUMAN_REVIEW`（[查看人工确认界面](./docs/images/human_review.png)）。
- 当前以单缸路径作为核心纵向切片——六件导向式滑块曲柄（`bench/slider`、`slider-crank-guided-8-28`：8 mm 曲柄、28 mm 连杆、偏心保持键与前导向件；正确拆卸顺序为 `guide_front → eccentric_key → slider → rod → crank`，先拆键或滑块会被 `guide_front` 挡住）端到端验证配合、采样运动、拆卸顺序与源码驱动姿态。

![六件导向式滑块曲柄渲染样本](./docs/images/agentscad-slider-crank-detail.png)

| 层级 | 测量内容 |
|---|---|
| 零件与身份 | 独立导出的零件数量、选择器与实例身份 |
| 拓扑 | 单件实体与装配框架的连通性 |
| 配合 | 直径间隙、轴承配合、导向间隙、螺纹同轴度、接触间隙、缸孔/缸盖间隙 |
| 刚体运动 | 采样刚体位姿、两两 BVH 碰撞、运动范围 |
| 轴向保持 | 轴向保持约束与未解决的保持需求 |
| 路径与工具可达性 | 声明的装拆顺序与采样圆柱工具可达性 |
| 源码运动 | 跨越受控姿态参数的独立 OpenSCAD 重渲染验证 |
| 重构 | 导出装配包的重新导入与实例重组验证 |

## 快速开始

前置条件：[Bun](https://bun.sh)，以及可在 `PATH` 中调用的 [OpenSCAD CLI](https://openscad.org/downloads.html)（或设置 `OPENSCAD_BIN`）。本地开发默认使用原生 OpenSCAD；Serverless 与 Docker 构建使用校验和锁定的 OpenSCAD WASM 运行时。完整安装说明见[开发文档](./docs/DEVELOPMENT.md)。

```bash
git clone https://github.com/Kevoyuan/AgentSCAD.git
cd AgentSCAD
bun install
cp .env.example .env
bun run db:push
bun run dev
```

本机未安装 Bun？可使用 Docker Compose 运行：

```bash
cp .env.example .env && docker compose up --build
```

打开 [http://localhost:3000](http://localhost:3000)，进入 **设置 ⚙️ → Providers**：选择预设，粘贴 API key，点击 **Test** 并 **Save**（[Provider 设置截图](./docs/images/providers.png)）。密钥仅保存在本机 `.agentscad/providers.json`。

输入零件描述并按 `⌘/Ctrl + Enter`：

```text
做一个可壁挂的手机支架，圆角，开两个螺丝孔。
```

渲染完成后，可以直接通过参数步进器微调提取出的尺寸并在本地重建 STL/PNG，无需再次调用模型。

**CSG 后端说明：** `AGENTSCAD_OPENSCAD_CSG_BACKEND` 默认为 `auto`，会探测 OpenSCAD 二进制并在支持 `--backend` 时优先使用 Manifold（覆盖 OpenSCAD `2026+` 与内置 WASM 运行时），在 OpenSCAD `2021.01` 上自动回退 CGAL；如需强制指定后端，可显式设为 `cgal` 或 `manifold`。Manifold 速度显著更快，但三角化网格与 CGAL 不同，因此与 CGAL 网格不具备门禁等价性。详见 [CSG 后端选择](./docs/DEVELOPMENT.md#csg-backend-selection-v19-evidence)。

## 验证任意已有 STL 装配（CLI）

独立验证器可直接依据声明式规格（`AssemblySpec`）检查 AgentSCAD 或任意外部 CAD 工具导出的 STL 网格：

```bash
bun run verify --spec examples/verify/two-part-hinge/verify.json --out report.json
```

`verify.json` 声明零件、实例、关节、配合窗口、运动和拆卸操作。CLI 会计算输入 STL 的哈希，并输出相同的 `PASS / FAIL / SKIP / ERROR / NOT_RUN` 报告。由于 CLI 不编译 OpenSCAD，`sourceMotion` 会保持 `NOT_RUN`；传入 `--strict` 可在存在任何 `NOT_RUN` 时返回非零退出码。

→ [Verify CLI 文档](./docs/VERIFY_CLI.md) · [两零件外部 STL 示例](./examples/verify/two-part-hinge/README.md)

## 功能装配评测

`bench/` 套件跨 13 个原生家族（`assembly`、`gear`、`slider`、`l4`、`twin`、`vtwin`、`declaration`、`v8`、`planetary`、`planetary3`、`product`、`thread`、`cam`）检验确定性验证器能否将真实机构与“看着像但违背约束”的对抗提交区分开来。

**13 族公开门禁（2026-12-05 完整原生实跑，OpenSCAD 2021.01，零模型调用）：**

| 指标 | 数值 | 口径说明 |
|---|---:|---|
| 原生家族 | 13 | 总体门禁：`PASS` |
| 总用例数 | 126 | 27 个参考 + 93 个对抗 + 6 个不计分回放 |
| 研究者编写的参考提交 | 27 | 27 个全部 `PASS` |
| 对抗提交 | 93 | 82 个被拒绝（`FAIL` / 声明拒收），11 个显式列为 unsupported，0 个未解决 |
| 不计分回放 | 6 | `bench/assembly` 中记录的 DeepSeek v4 flash 回放 |
| 已观测证据层条目 | 426 / 624 | 各用例通过/已观测证据层之和（并非通过率） |

聚合自检合同只有在**全部参考通过**且**全部对抗提交要么被拒绝、要么显式列在 [`bench/unsupported-adversarial.json`](./bench/unsupported-adversarial.json)** 时才通过。任何未列明的对抗提交 `NOT_RUN`、`SKIP` 或 `ERROR` 都会让门禁失败。

**模型基线现状：**

- **L1/L2 装配基线（`bun run bench:baseline`、`bench/assembly`，6 个任务）：** DeepSeek v4 flash 在记录批次中取得 **6 / 6 PASS**（第 3 轮，英文提示词与输出合同，花费 0.391 元；此前中文提示词两轮分别为 4/6 与 5/6；单次 temperature 0 采样，在 L1/L2 上已饱和）。
- **L3–L5 机构阶梯：** 面向更复杂滑块曲柄、齿轮、螺纹、凸轮与 V8 家族的自主模型基线目前仍为 **`NOT_RUN`**。门禁中通过的 27 个参考提交均由研究者编写，用于验证确定性验证框架，而非模型自主生成能力。

**本地复现（零模型调用）：**

```bash
# 约 10 分钟快速路径（schema 测试、一次真实 WASM 渲染检查、基础装配自检）
bun install
bun run bench:test
bun run cad:eval:render
bun run bench:assembly:check

bun run bench:core            # 默认发布门禁
bun run bench:extended        # 扩展机构门禁
# 完整原生门禁（13 个家族串联渲染，需本机安装原生 OpenSCAD）
bun run bench:all
bun run test:openscad
bun run test
```

→ [评测报告](./docs/BENCHMARK_REPORT.md) · [评测模型与矩阵](./bench/README.md) · [失败图谱](./docs/FAILURE_ATLAS.md) · [证据模型](./docs/EVIDENCE_MODEL.md)

## 边界说明——它不证明什么

- **离散采样，而非连续运动。** 采样角度互不干涉，不代表样本之间的连续运动已被证明。
- **没有物理世界验证。** 不测量受力、摩擦、材料变形、公差堆叠、加工制造或真实用户验收。
- **不包含 L3–L5 自主生成声明。** DeepSeek v4 flash 的 6/6 基线仅覆盖 6 个 L1/L2 任务（temperature 0 单样本，已饱和）；L3–L5 自主基线仍为 `NOT_RUN`，27 个门禁参考均为研究者编写。
- **尚无独立隐藏评测。** 外部隐藏集框架已实现，但开发副本报告 `independentHiddenEvaluation = NOT_RUN`。
- **不支持 STEP / BOM / 二维工程图。** 当前输出为 OpenSCAD、STL、PNG 及版本绑定的证据包。

`PASS` 仅表示所声明的确定性检查在当前口径与记录几何上成立，不表示零件在物理世界中可直接制造使用。

## 技术栈与现状

| 层 | 选型 |
|---|---|
| 运行时 | Bun（主），Node.js 备选 |
| 应用 | Next.js 16、React 19、TypeScript |
| UI | Tailwind CSS v4、shadcn/ui、Three.js / React Three Fiber |
| CAD | 原生 OpenSCAD CLI / 可选无头 `openscad-daemon`，以及常驻校验和锁定的 WASM worker 池，默认采用 `auto` CSG 后端选择（Manifold / CGAL） |
| 数据 | 本地 Prisma + SQLite；托管模式支持 PostgreSQL + Vercel Blob |
| 模型 | OpenAI 兼容 provider，内置 OpenRouter / DeepSeek / MiMo 预设 |
| 测试 | Bun test、原生 OpenSCAD 套件、13 族装配评测 |

**现状（`v0.6.1.0`）：** 本地优先工作区，无用户账号体系。功能装配里程碑 A01–A14 正在推进中；单缸曲柄滑块路径是当前的纵向切片，而 V8 各级（`bench/v8`）是多曲拐封装与间隙验证载体，并非完整发动机。

- **单元测试（2026-12-08）：** `bun run test:unit` 在 **243 个文件** 中 **1,577 通过、4 跳过**（配置 `AGENTSCAD_MESH_VALIDATOR_PYTHON` 时为 **1,580 通过、1 跳过**；不含原生 OpenSCAD 与 WASM 测试套件）。
- **原生 OpenSCAD 与构建（2026-12-08）：** `bun run test:openscad` 在 **19 个文件** 中 **87 通过、1 跳过**（`19.53 s`；配置 `AGENTSCAD_MESH_VALIDATOR_PYTHON` 时为 **88 通过、0 跳过**，`22.98 s`），`bun run test:wasm` **1 通过、0 失败**，`bun run build` 通过。原生套件按决定不接入 CI（见[开发文档](./docs/DEVELOPMENT.md)）；涉及几何代码的修改请在本地运行 `bun run native:gate`。

## 常用命令

| 任务 | 命令 |
|---|---|
| 启动开发服务器 | `bun run dev` |
| 生产构建 | `bun run build` |
| 单元测试 | `bun run test` |
| 评测 schema 与框架测试 | `bun run bench:test` |
| 默认发布门禁 | `bun run bench:core` |
| 扩展机构门禁 | `bun run bench:extended` |
| 完整 13 族原生门禁 | `bun run bench:all` |
| 只刷新单个评测家族 | `bun run bench:refresh --family v8` |
| 原生 OpenSCAD 测试套件 | `bun run test:openscad` |
| 编译可选无头原生守护进程 | `bun run runtime:openscad:daemon:build` |
| 按改动触发的原生门禁 | `bun run native:gate` |
| 验证外部 STL 装配 | `bun run verify --spec verify.json --out report.json` |
| 重置本地数据库 | `bun run db:reset` |

在应用界面中，`⌘/Ctrl + K` 可打开命令面板，`Space` 可收起所有浮层面板以获得纯净 3D 视图。

## 文档索引

- [系统架构](./docs/ARCHITECTURE.md) · [开发与 CI](./docs/DEVELOPMENT.md) · [开发规则](./docs/DEVELOPMENT_RULES.md)
- [评测报告](./docs/BENCHMARK_REPORT.md) · [评测模型](./bench/README.md) · [评测命令](./docs/BENCHMARK.md)
- [证据模型](./docs/EVIDENCE_MODEL.md) · [失败图谱](./docs/FAILURE_ATLAS.md) · [案例研究](./docs/CASE_STUDY.md) · [Verify CLI](./docs/VERIFY_CLI.md)
- [属性测试与不变量](./docs/PROPERTY_TESTS_AND_INVARIANTS.md) · [装配证据日志](./docs/ASSEMBLY_EVIDENCE_LOG.md)
- [功能装配计划](./docs/FUNCTIONAL_ASSEMBLY_PLAN.md) · [执行待办清单](./docs/ASSEMBLY_EXECUTION_BACKLOG.md)
- [技能与路由](./docs/SKILLS.md) · [设计系统](./DESIGN.md) · [更新日志](./CHANGELOG.md) · [贡献指南](./CONTRIBUTING.md)

## 许可证

MIT，见 [LICENSE](./LICENSE)。
