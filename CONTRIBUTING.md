# 维护与提交

## 独立仓库原则

本目录是 `@xiaoxing/gateway` 的独立仓库根目录与 DSH 安装入口。源码、测试、`deploy/` 脚本与文档必须可单独检出和运行，**禁止相对导入兄弟插件目录**或共享父目录可变状态。

`deploy/` 目录保持零第三方依赖且不反向引用 `../lib/`，确保在未安装网关插件时也可独立分发运行。

## Git 身份

仓库本地提交使用（不修改全局 Git 配置）：

```sh
git config --local user.name 'xiaoxing-nya'
git config --local user.email 'xiaoxing_bot@luoli.my'
```

## 提交前检查

在仓库根目录执行：

```sh
npm run check
npm test
```

- `npm run check`：检查 `index.js`、`client.js` 语法并运行 `scripts/check-package.mjs`（包清单、导出路径、LF 换行、locale、SVG 图标、`deploy/` 独立性、相对文档链接与全量 JS/MJS 语法）。
- `npm test`：通过 `tests/run.mjs` 以继承标准输出的隔离进程顺序运行 **12 套测试**（兼容 Windows 沙盒）。

## 验收与私有数据约束

- 真实安装到 DSH Profile、注册系统服务/计划任务/`systemd`/`launchd`、重启运行中宿主或执行跨平台实机验收前，必须先确认隔离测试环境与用户授权。
- 验证结果如实记录到 [分平台验收与验证记录](docs/acceptance-matrix.md)，不得将隔离模拟结果写成实机通过。
- 严禁提交真实 `~/.dsh` 数据、会话数据库、凭据、日志或本机绝对路径；`package.json` 保持 `"private": true`。
