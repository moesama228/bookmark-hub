# Bookmark Hub 开发约定

代码是项目事实和开发进度的唯一来源。先用 `git status --short --branch` 确认工作区，再沿本次操作的入口读实现和测试。遇到文档与代码不一致，先用可复现的用例确认行为。

## 按任务定位

| 改动 | 从哪里开始 | 验证什么 |
| --- | --- | --- |
| 合并、移动、排序、删除、还原 | [同步引擎用例](crates/sync-engine/tests) → [引擎](crates/sync-engine/src) | 同 URL 的不同书签保留各自身份。比较目录层级和同级顺序，重放同一变更不重复创建。 |
| 配对、写入、断线重试 | [连接器](apps/extension/entrypoints/background.ts) ↔ [Hub](crates/hub/src/wire.rs)，同时核对 [协议](packages/protocol) | 写入前目录或内容已变时停止。中断后重试不越界，只有目标端回读匹配才能确认对应版本。 |
| 预览、备份、迁移、操作日志 | [管理操作](crates/hub/src/admin.rs) → [持久化](crates/hub/src/store.rs) 和 [日志](crates/hub/src/activity.rs) | 用合成旧库逐项比对配对、快照、日志与回执。覆盖过期预览、重复拦截和单端还原，核对其他端保持原样。 |
| 桌面交互、菜单栏、登录项、通知 | [前端](apps/desktop/src) ↔ [原生层](apps/desktop/src-tauri/src) | 检查窄窗口、键盘操作和深色模式。原生改动另验关窗后同步、重开、唤醒和权限被拒。 |
| 扩展身份、打包、升级 | [WXT 配置](apps/extension/wxt.config.ts)、[Tauri 配置](apps/desktop/src-tauri/tauri.conf.json)、[验包脚本](tests/release.mjs) | 对照内置连接器与构建产物。更换扩展公钥会改变 ID，先评估来源校验和已有配对的迁移。 |

## 数据与操作边界

- 日常测试只用合成书签、临时浏览器配置、独立数据库和测试端口。直接启动桌面程序会访问正式库。仅在用户明确要求正式操作时触碰已安装应用、个人配置、书签或备份。
- 升级前按 [README](README.md#备份与升级) 创建完整备份并验证可读。升级成功且确认各端书签、应用内历史备份完整、同步正常后，只保留本次升级前的完整备份，将更早的升级备份移至废纸篓。升级失败或核验未通过时，保留全部升级备份。
- 浏览器联调复用 [测试工具](tests/harness.mjs) 的端口、扩展身份和工作目录检查。保持真实的 `HOME` 和 `CFFIXED_USER_HOME`，替换它们可能触发钥匙串提示。测试控制接口只编入独立测试服务。
- macOS 权限验证先用 [原生测试](tests/native)。遇到密码或钥匙串提示，停止触发该提示的操作。避免用 `sfltool dumpbtm` 轮询登录项，它可能反复要求授权。
- 诊断输出只保留必要的脱敏差异。配对码、令牌、真实书签、数据库和本机核验材料留在仓库外或受限的本地目录。只清理本次创建的临时文件和进程。
- 保留用户的未提交改动。只有用户明确要求时才暂存、提交、推送或安装。

## 选择验证范围

在仓库根目录执行。首次准备见 [README](README.md)，开发只需先运行 `npm ci`。以 [package.json](package.json) 和脚本实际调用为准。修复缺陷时，先用最小失败用例复现，再验证该用例和相邻行为。

- 只改文档或忽略规则时，检查相对链接、命令入口，并用 `git check-ignore -v --no-index` 同时验证应忽略的样本和应保留的源码。
- 浏览器联调前运行 `npx playwright install chromium`。默认用三个临时 Chromium 配置模拟三端。共享输出目录的测试串行运行。端口冲突时为整条命令设置空闲的 `BOOKMARK_TEST_PORT`。
- 首次导入性能用 `npm run test:import`。在同一台机器上用相同的[合成数据](tests/import-speed.mjs)和发布模式测试服务交替比较，分别记录各端回执与三端核对完成的耗时。
- 后台资源对比按 [采样说明](tests/native-idle/README.md) 执行。自动重载用 `npm run test:auto-update`，保持三个隔离浏览器运行，验证新版脚本、配对和快照。追加 `-- --interrupt` 验证写入中断后先续传再重载。升级演练用 `npm run test:upgrade -- /path/to/old-source`，先按 [升级脚本](tests/upgrade.mjs) 核对可信旧源码的版本和目录。追加 `--migrate` 验证改用固定目录后保留配对，追加 `--reload` 验证原路径重载。
- 交付时说明实际跑过的检查、未覆盖的环境和剩余风险。模拟结果与真机结果分开说明。文档只随操作步骤或风险变化而改，回归证据写进测试，测量结果留在本地。

## 开发约定（oil-dev）

- 静态：`bash scripts/cargo.sh fmt --all -- --check`
- 快测：`node --test --test-name-pattern='{target}' tests/connector.test.mjs`、`bash scripts/cargo.sh test --locked -p sync-engine {target}`、`bash scripts/cargo.sh test --locked -p hub {target}`，将占位符换成用例名，确认命中数大于零。
- 门禁：`npm test && npm run check:rust`
- 重测：`npm run test:e2e`、`npm run test:native`、`npm run test:soak`
- 发布用 `npm run bundle`，在固定目录 `.local/build.noindex/` 复用依赖和编译结果，验包通过后更新同版发布文件。先留存需要对比的旧包。可用 `npm run test:release` 复验。
- 日常保留打包缓存，避免每次另建临时仓库打包。缓存异常时用 `npm run bundle:clean` 重编。用户要求释放空间时用 `npm run cache:clean`，其他开发缓存见 [磁盘清理](README.md#打包缓存与磁盘清理)。
- 发布或升级后，清理旧版、构建和验包副本的应用注册与搜索索引，确认搜索结果只指向已安装的正式应用。保留固定目录连接器和已校验的安装包。
- 高风险：`crates/sync-engine/src/`、`crates/hub/src/`、`apps/extension/bookmarks.ts`、`apps/extension/entrypoints/background.ts`、`packages/protocol/`、`apps/desktop/src-tauri/src/`、`scripts/bundle.sh`、`scripts/bundle.mjs`
