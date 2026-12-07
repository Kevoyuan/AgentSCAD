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

![AgentSCAD 工作台中的导向式滑块曲柄，右侧可调整运动角度、曲柄半径和连杆长度](./docs/images/agentscad-slider-crank-workspace.png)

AgentSCAD 是一个本地优先的开源 AI CAD 工作区。一句自然语言需求会变成可编辑的参数化 OpenSCAD，由真实的几何引擎渲染，并由确定性代码检查。它测量渲染图看不出来的东西：配合、运动、保持、拆卸顺序和重构。

**在线演示：** [agentscad.vercel.app](https://agentscad.vercel.app)

## 大多数 text-to-CAD 演示跳过的那部分

大多数演示停在"形状看着对"。这不是 CAD 里最难的部分。真正难的是渲染之后：

- 孔和轴在声明的间隙下是否真的通过？
- 连杆在采样角度里是否会碰撞？
- 零件能否按声明的顺序拆出？
- 导出的装配能否重构，还是只有预览能看？
- 缺失的测量是 `FAIL`，还是 `NOT_RUN`？

AgentSCAD 用真实 STL 上的测量回答这些问题，而不是再问模型一遍。每个结果只能是 `PASS`、`FAIL`、`SKIP`、`ERROR` 或 `NOT_RUN`。缺失的必要事实永远不会被写成通过。

## 评测一览

| 指标 | 数值 |
|---|---:|
| 原生家族 | 13 |
| 用例 | 126 |
| 参考提交 | 27 |
| 对抗提交 | 93 |
| 已观测证据层 | 426 / 624 |

13 族门禁通过，是因为每个参考都通过，且每个对抗提交要么被拒绝（82），要么被显式列为 unsupported（11）；未解决为 0。对抗提交如果是普通的 `NOT_RUN`、`SKIP` 或 `ERROR`，门禁会失败。11 个 unsupported 案例列在 [`bench/unsupported-adversarial.json`](./bench/unsupported-adversarial.json)，单独报告，不计入拒绝数。自主生成是另一个诚实的结果：**35 次记录批次里，0 次通过 measured-core 门禁**，最好的一次是 14/15 层，差一个 `NOT_RUN`。验证器领先于模型。这个差距就是重点：评测让它可见，而不是用一张渲染图盖住。

→ [评测报告](./docs/BENCHMARK_REPORT.md) · [评测模型](./bench/README.md) · [可视化报告](./bench/index.html)

[![AgentSCAD 功能装配评测报告](./docs/images/benchmark-report-hero.png)](./bench/index.html)

**滑块曲柄评测提示词（英文原文）**

```text
Build a single-cylinder slider-crank with an 8 mm crank and a 28 mm rod, plus an eccentric retaining key and a front guide. A correct removal takes the guide before the key; the wrong order must be blocked by the guide. All six parts must export separately.
```

[查看 AgentSCAD 如何提示用户确认有歧义的需求。](./docs/images/human_review.png)

## 它测量什么

| 层 | 测量内容 |
|---|---|
| 零件 | 独立导出的零件、选择器、实例身份 |
| 拓扑 | 每个实体和装配框架的连通性 |
| 配合 | 直径间隙、轴承配合、导向间隙、螺纹同轴度、接触间隙 |
| 运动 | 采样刚体运动、碰撞、运动范围 |
| 保持 | 轴向保持与未解决的保持 |
| 路径 | 插入与拆卸顺序、工具可达性 |
| 源码运动 | OpenSCAD 源码在采样姿态之间做了什么 |
| 重构 | 导出、重新导入并重组装配 |

验证器是确定性的。它解析二进制 STL，建立 BVH 碰撞查询，测量截面和轮廓，并把每份报告绑定到源码、规格、零件哈希和检查器版本。模型不参与判断自己的输出是否通过。

## 验证已有装配

验证器可以直接跑其他生成器导出的 STL：

```bash
bun run verify --spec verify.json --out report.json
```

`verify.json` 声明零件、实例、关节、运动和拆卸操作。CLI 绑定 STL 哈希，返回同样的 `PASS/FAIL/NOT_RUN` 报告。它不编译 OpenSCAD，所以源码运动和重构检查会保持 `NOT_RUN`，除非 bundle 提供了相应证据。

→ [Verify CLI](./docs/VERIFY_CLI.md) · [两零件外部 STL 示例](./examples/verify/two-part-hinge/README.md)

## 它不证明什么

- **采样，不是连续。** 某个采样点通过，不等于连续运动被证明。
- **没有实物验证。** 没有力、摩擦、变形、公差堆叠、制造或用户验收。
- **没有自主成功率声明。** 记录的自主生成门禁是 0/35；评测参考是研究者编写的。
- **还没有独立隐藏评测。** 开发副本报告 `independentHiddenEvaluation = NOT_RUN`。
- **没有 STEP/BOM/工程图。** 当前输出是 OpenSCAD/STL/PNG 加上版本绑定的证据包。

这些是边界，不是脚注。`PASS` 只表示声明的测量在记录的几何上成立，不表示零件在物理世界里能用。

## 难在哪

1. **生成几何是容易的部分。** 难的是判断它是不是一个机构。这需要网格、轴、变换、碰撞查询和声明的意图，而不是视觉评分。
2. **缺失的检查不是失败。** 大多数流水线把"没测"折叠成"看起来没问题"。AgentSCAD 保留 `NOT_RUN`，并且在必要层未解决时拒绝把装配升级为通过。
3. **证据必须可回放。** 每份报告都绑定源码、规格、零件哈希和检查器版本。过期的报告不能算作当前通过；结果账本是只追加的，和交付状态分开。

## 技术栈

| 层 | 选择 |
|---|---|
| 运行时 | Bun（主），Node.js 备选 |
| 应用 | Next.js 16、React 19、TypeScript |
| UI | Tailwind CSS v4、shadcn/ui、Three.js / React Three Fiber |
| CAD | 原生 OpenSCAD CLI 与校验和锁定的 WASM |
| 数据 | 本地 Prisma + SQLite，Serverless 用 Vercel Blob |
| 模型 | OpenAI 兼容 provider，OpenRouter/DeepSeek/MiMo 预设 |
| 测试 | Bun test、原生 OpenSCAD 套件、13 族评测 |

## 复现

10 分钟路径：

```bash
bun install
bun run bench:test
bun run cad:eval:render
bun run bench:assembly:check
```

完整原生门禁：

```bash
bun run bench:all
bun run test:openscad
bun run test
```

评测不调用任何模型。应用只有在生成时才需要 provider key；渲染和验证都在本地运行。

## 快速开始

前置条件：[Bun](https://bun.sh)，以及可在 `PATH` 中直接调用的 [OpenSCAD CLI](https://openscad.org/downloads.html)（也可设置 `OPENSCAD_BIN`）。本地渲染默认使用原生 OpenSCAD；Serverless 构建使用校验和锁定的 WASM 运行时。安装步骤见[开发文档](./docs/DEVELOPMENT.md)。

```bash
git clone https://github.com/Kevoyuan/AgentSCAD.git
cd AgentSCAD
bun install
cp .env.example .env
bun run db:push
bun run dev
```

打开 [http://localhost:3000](http://localhost:3000)，然后 **设置 ⚙️ → Providers**：选一个预设，粘贴 API key，**测试**，**保存**。密钥只留在你本机。

[查看 Provider 设置截图。](./docs/images/providers.png)

没有 Bun？`cp .env.example .env && docker compose up --build`。

然后描述一个零件，按 `⌘/Ctrl + Enter`：

```text
做一个可壁挂的手机支架，圆角，开两个螺丝孔。
```

之后可以用参数步进器微调提取出的尺寸，不调用模型也能重建。

## 现状

v0.6.1.0。本地优先，没有账号体系。功能装配 A01–A14 仍在进行中；单缸路径是当前的纵向切片。V8 各级只是封装/机构载体，不是完整发动机。

2026-12-05 最后一次完整单元测试：1,460 个通过、3 个跳过。原生套件和生产构建最后一次验证是在 2026-12-04：84 个原生 OpenSCAD 检查通过、1 个跳过；构建通过。原生套件按决定不放进 CI（见[开发文档](./docs/DEVELOPMENT.md)）；涉及几何的改动请在本地跑。

## 给评审者

如果你把这里当作作品集来读，建议按这个顺序：

1. [`bench/index.html`](./bench/index.html)：设计过的可视化报告。直接打开，不需要构建或外部依赖。
2. [`docs/BENCHMARK_REPORT.md`](./docs/BENCHMARK_REPORT.md)：评测测什么、13 族结果和诚实的边界。
3. [`bench/README.md`](./bench/README.md)：任务阶梯、12 层证据、门禁与覆盖率的区别。
4. [`docs/ASSEMBLY_EVIDENCE_LOG.md`](./docs/ASSEMBLY_EVIDENCE_LOG.md)：真实运行、失败、费用和订正，包括 0/35 的自主结果。
5. [`src/lib/assembly/`](./src/lib/assembly)：确定性验证器。
6. [`src/lib/pipeline/execute-cad-job.ts`](./src/lib/pipeline/execute-cad-job.ts)：状态机。

这个项目展示的东西：确定性几何验证、带显式未知状态的证据设计、原生/WASM CAD 集成、全栈 TypeScript，以及在一个难领域里的测试和评测纪律。

## 文档

- [评测报告](./docs/BENCHMARK_REPORT.md)
- [评测模型](./bench/README.md) · [评测命令](./docs/BENCHMARK.md)
- [架构](./docs/ARCHITECTURE.md)
- [功能装配目标与执行计划](./docs/FUNCTIONAL_ASSEMBLY_PLAN.md)
- [技能与路由](./docs/SKILLS.md) · [开发与 CI](./docs/DEVELOPMENT.md)
- [设计系统](./DESIGN.md) · [更新日志](./CHANGELOG.md) · [贡献指南](./CONTRIBUTING.md)

## 常用命令

| 任务 | 命令 |
| :--- | :--- |
| 开发服务器 | `bun run dev` |
| 生产构建 | `bun run build` |
| 单元测试 | `bun run test` |
| 装配评测自检（13 个家族） | `bun run bench:all` |
| 原生 OpenSCAD 检查 | `bun run test:openscad` |
| 按改动触发的原生门禁 | `bun run native:gate` |
| 验证已有 STL 装配 | `bun run verify --spec verify.json` |
| 重置数据库 | `bun run db:reset` |

更多见 [`docs/DEVELOPMENT.md`](./docs/DEVELOPMENT.md)。应用内 `⌘/Ctrl + K` 打开命令面板，`Space` 收起全部面板以获得干净的 3D 视图。

## 许可证

MIT，见 [LICENSE](./LICENSE)。
