# 评测沙箱（bwrap）

> 相关代码：`lib/judge/sandbox.ts`（沙箱封装）、`lib/judge/executor-core.ts`（接入点）
> 验收脚本：`scripts/verify/sandbox-smoke.mjs`

## 1. 改造前的问题

旧实现只有 `ulimit` 资源限制，选手程序与 Web 应用**同 uid、同文件系统、同网络**：

| 攻击面     | 具体后果                                                                               |
| ---------- | -------------------------------------------------------------------------------------- |
| 读应用文件 | 可以读 `<repo>/.env`（`JWT_SECRET` / `DATABASE_URL` / `ENCRYPTION_KEY`），直接接管整站 |
| 读测点     | 可以读 `data/testdata` 里**其它题目**的输入与标准答案                                  |
| 网络       | 可以访问内网 Mongo(27017)/Redis(6379)，也可以连外网把数据传出去                        |
| 写文件     | 可以改应用目录里的任何文件（持久化后门）                                               |

## 2. 现在的做法

用 bwrap 构造「空 root」再按需 bind：

```
            ┌───────────────────────────── sandbox（独立 user/pid/net/mount ns）──┐
空 root ──► │ /usr,/etc   只读 bind（编译器、解释器、时区）                        │
            │ /proc /dev  最小设备集（dsoj-watch 需要读 RssAnon/stat）              │
            │ /tmp        tmpfs（选手可写，退出即销毁）                            │
            │ runner.sh / dsoj-watch  按原路径只读 bind（运行器代码不变）           │
            │ <temp>/judge  读写 bind（编译产物、stdin/stdout、mem/time 文件）      │
            │ data/testdata 只读 bind（大测点直接复用，不复制）                     │
            └─────────────────────────────────────────────────────────────────────┘
```

关键点：

- **按原绝对路径 bind**：执行器与 `runner.sh` 里已有大量绝对路径（可执行文件、IO 文件、mem/time），路径不变就**不需要任何路径改写**，改动面最小、回归风险最低。
- **`--unshare-all`**：user / pid / net / mount / ipc / uts / cgroup 全部隔离；`--cap-drop ALL`。
- **`--ro-bind-try /etc`**：`/etc` 里通常没有秘密（`shadow` 本来就读不到），但提供时区与动态链接配置；用 `-try` 保证在精简镜像里缺 `/etc` 时也能启动。
- **`HOME=<workdir>`**：避免 Python/编译器尝试写 `~/.cache`（根只读会报错）。
- 环境变量用 `--clearenv` + 白名单 `--setenv`，只透传 `PATH/LANG/TZ/DSOJ_*` 等。

## 3. 开关与降级

| 变量                | 取值           | 行为                                                                                                 |
| ------------------- | -------------- | ---------------------------------------------------------------------------------------------------- |
| `JUDGE_SANDBOX`     | `auto`（默认） | 探测 bwrap + 自检（用与真实执行**同一套**参数跑 `/bin/true`）；失败则降级为「仅 ulimit」并告警一次   |
|                     | `required`     | 不可用直接报错（提交会 SE，启动日志明确原因）——安全优先的生产建议                                    |
|                     | `none`         | 显式关闭（本地调试；会打 warn）                                                                      |
| `JUDGE_SANDBOX_BIN` | 路径           | 自定义 bwrap 位置；默认探测 `/usr/bin/bwrap`、`/usr/local/bin/bwrap`、`~/.local/bwrap/usr/bin/bwrap` |

指标：`judge_sandbox_enabled`（1 = 沙箱生效）。`/api/health/ready` 不强制依赖沙箱，但建议对 `judge_sandbox_enabled == 0` 单独告警。

## 4. Docker 部署注意

- 镜像已安装 `bubblewrap`。
- **worker 服务**加了 `security_opt: ['seccomp=unconfined']`：Docker 默认 seccomp 会拦住 `unshare`/`clone(CLONE_NEWUSER)`，bwrap 无法创建命名空间。放开 seccomp 只针对跑不可信代码的 worker，文件/网络隔离由 bwrap 提供。
- **单容器拓扑（默认）下沙箱大概率不生效**：app 容器保持默认 seccomp + `cap_drop: ALL`，bwrap 通常无法创建 user namespace，会降级为「仅 ulimit」。**要真正启用沙箱，请用拆分拓扑**（`--profile split`），让评测跑在 worker 容器里。
- 宿主内核必须允许非特权 user namespace（`kernel.unprivileged_userns_clone=1` 或 Ubuntu 24.04 默认允许）。若被禁用：
  - `JUDGE_SANDBOX=required` → worker 启动即报错（fail-closed）；
  - `auto` → 降级为 ulimit 并告警（不影响可用性，但没有隔离）。
- **首次部署务必验证一次**：`EXPECT='SAFE BLOCKED RO' RUN_EXTRA=1 node scripts/verify/sandbox-smoke.mjs`，并确认 `/api/metrics` 里 `judge_sandbox_enabled 1`。若为 0，先看 worker 启动日志里的 `[sandbox]` 告警。

## 5. 验收（对照实验）

```bash
# 对照组：关掉沙箱，探针应该能突破
#（服务以 JUDGE_SANDBOX=none 启动）
EXPECT='LEAK OPEN WROTE' ADMIN_USER=admin ADMIN_PASS='***' node scripts/verify/sandbox-smoke.mjs

# 实验组：开启沙箱（服务以 JUDGE_SANDBOX=required 启动）
EXPECT='SAFE BLOCKED RO' RUN_EXTRA=1 METRICS_TOKEN='***' \
  ADMIN_USER=admin ADMIN_PASS='***' node scripts/verify/sandbox-smoke.mjs
```

探针是一个 Python 程序，在**选手进程内部**检查：`<repo>/.env` 是否可读、能否连 `127.0.0.1:27017`、`data/testdata` 是否可写，并打印 `LEAK|SAFE`、`OPEN|BLOCKED`、`WROTE|RO`。

WSL 实测结果：

| 阶段                     | 探针输出                     | 结论                                    |
| ------------------------ | ---------------------------- | --------------------------------------- |
| `JUDGE_SANDBOX=none`     | `LEAK OPEN WROTE`            | 对照组成立：漏洞真实存在且可观测        |
| `JUDGE_SANDBOX=required` | `SAFE BLOCKED RO`            | 源码/密钥不可读、网络不可达、只读根生效 |
| 同上 + `RUN_EXTRA=1`     | AC / TLE / MLE / RE 全部正确 | 沙箱不改变判定语义                      |
| 全量冒烟（沙箱开启）     | 21 + 13 + 14 全过            | 无回归                                  |

## 6. 已知限制（下一步）

1. **编译不在沙箱内**：`g++ -O2 选手代码` 仍在宿主执行。编译器本身很少被当作攻击面（不可执行任意脚本），但理论上存在编译期资源滥用（如超大源文件）。后续可把编译也放进沙箱（只读 bind 源文件 + 输出目录 rw）。
2. **没有 seccomp 系统调用过滤**：bwrap 提供命名空间/文件/网络隔离，但不限制 `ptrace`、`bpf` 等系统调用（容器默认 seccomp 仍在）。要更严格可换 nsjail 或给 bwrap 加 `--seccomp` 策略文件。
3. **没有 cgroup 级 CPU/内存配额**：仍靠 `ulimit` + `dsoj-watch` 采样 + 内存门控；worker 容器级 `mem_limit` 是最后一道闸。
4. **`/proc` 可见**：沙箱内 `/proc` 是新 pid namespace 的 proc，只能看到选手自己的进程（可接受）。
