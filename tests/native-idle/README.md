# macOS 后台资源测量

在仓库根目录运行。准备 Xcode 命令行工具、Rust 和 rustfmt，先安装 Node 依赖并缓存两份源码的 Cargo 依赖。测量时 Cargo 离线构建。仅使用可信源码，保持 Mac 唤醒并避免并行构建。

## 对照两个版本

将路径替换为旧版源码目录。先检查隔离副本能否正确插桩，再交替测量两轮。若原生接口变化导致准备失败，先检查 [插桩脚本](bench.mjs) 和 [系统接口替身](system-stub.m)。

```sh
node tests/native-idle/bench.mjs --baseline /path/to/old-source --prepare-only
node tests/native-idle/bench.mjs --baseline /path/to/old-source --run --rounds 2 --seconds 310
```

## 只测配对后的后台启动

```sh
node tests/native-idle/bench.mjs --paired-start --run --seconds 310
```

这条命令用临时数据库模拟配对后重启，不注册系统登录项。两种测量均用模拟客户端，结果不含浏览器本身的开销。

## 读数

打开终端打印的工作目录，查看 `results.json`，按相同采样区间比较。区分关窗初期和稳定后台，必要时查每轮的 `data.csv` 和 `cleanup.json`。内存优先比较足迹，跨进程相加的 RSS 可能重复计算共享页。CPU 以单核为 100%，CPU 功率估算不能代表整机耗电。
