# 上游 DSH 0.4.x 适配与全自动发版记录

本文记录本仓库从 `0.2.1-rc.1` 升级至 `0.4.0-rc.2` 期间的上游断点、fnOS 封装层适配、以及全自动合入发版流水线的改造。

## 1. 上游 `0.2.1-rc.2 → 0.4.0-rc.2` 关键断点

| 版本 | 破坏点 | 影响与适配 |
| --- | --- | --- |
| `0.2.1-rc.2` | `PROFILE_TEMPLATES` 从 `@deepseek-ai/dsh-app-boot` 移至 `@deepseek-ai/dsh-official-bundles` | `app/profile-bootstrap.mjs` 改为优先从 `@deepseek-ai/dsh-official-bundles` 导入，缺失时回退到 `dsh-app-boot` |
| `0.2.3-alpha.1` | `engines.node` 提升至 `^24.22.3 \|\| >=26.13.1` | `cmd/main` 与 `cmd/install_callback` 精确校验 Node 版本 |
| `0.3.0-rc.4` | `credentials` 条目成为启动必需项，失败时打印 `startup failed` 并以退出码 1 退出 | `scripts/build-runtime.sh` 冒烟门禁增加拦截 `startup failed` |
| `0.4.0-alpha.1` | `storages/workspace.json` 升级至 v3，旧版本无法回退读取 | `app/profile-bootstrap.mjs` 在检测到 `< 3` 时自动一次性备份 `$DSH_HOME/storages` |

## 2. 剥离 `dshmarket` 强内置，回归上游原生插件生态

`0.4.x` 已内置完整的 `@deepseek-ai/dsh-plugin-manager` 与 `@deepseek-ai/dsh-experimental-plugin-market-bundle`（自定义插件索引 / 发现页）。为彻底避免第三方插件 `peerDependencies` 拖累上游自动合并、消除 `linkRuntimeBundle` 软链 hack：
- 从 `app/package.json` 移除 `dshmarket` 依赖，`upstream-update.yml` 只追踪 `@deepseek-ai/dsh`；
- `app/profile-bootstrap.mjs` 在启动时自动清理旧版本遗留的 `profiles/node_modules/dshmarket` 软链及未安装依赖的 bundle 引用，同时完整保留用户手动安装的插件。

## 3. 外层端口转发网关（`@fnos/dsh-fnos-access`）的定位

经核对 `@deepseek-ai/dsh-web-app@0.4.0-rc.2`：
- 上游仍然**禁止 `0.0.0.0` / `::` 通配监听**，只允许绑定单个具体本机地址；
- 上游仍然**没有静态管理密码登录**，只提供每次重启变化的 launch-token 与浏览器配对审批；
- NAS 局域网明文 HTTP 场景仍需要 Web Crypto `randomUUID` 兼容 shim。

因此 `@fnos/dsh-fnos-access` 边缘代理继续保留，它本身不侵入 DSH 内部模块，仅依赖启动日志中的 `?token=` 与 HTML 注入，维护成本极低。

## 4. 全自动合入与 FPK 发布闭环

旧流水线卡死在 3 个问题：
1. `GITHUB_TOKEN` 创建的 bot PR 触发 `Validate Runtime` 时进入 `action_required`（0 job 执行）并在 24 小时后超时失败；
2. `upstream-update.yml` 在宿主机直接运行 `npm install --package-lock-only` 且未删旧 lock，导致 `dsh-system-prompt` / `dsh-persona` / `dsh-official-bundles` 再次嵌套在 `@deepseek-ai/dsh/node_modules/` 下；
3. `dshmarket` 每日发版导致 70+ 个废弃 `bot/update-runtime-*` 分支堆积。

改造后：
- `upstream-update.yml` 仅追踪 `@deepseek-ai/dsh`，在 `node:24-bookworm` 容器内删除旧 lock 重生成，并**内联运行 `build-runtime.sh` 冒烟**；
- 冒烟通过后，使用固定分支 `bot/update-runtime` 与 `secrets.AUTO_MERGE_TOKEN` 自动 Squash Merge 到 `main`，随即触发 `tag-release.yml` → `release.yml`（全部在 `ubuntu-latest` 上完成 runtime 构建与 Linux `fnpack` 打包）；
- 冒烟失败则自动熔断，不合并到 `main`，并在 PR 中附带失败日志。
