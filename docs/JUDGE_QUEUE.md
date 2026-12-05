# 评测队列拓扑（单容器 / 拆分 Worker）

> 相关代码：`lib/judge/queue-driver.ts`、`lib/judge/stream-queue.ts`、`lib/judge/worker.ts`、`judge-worker.ts`
> 验收脚本：`scripts/verify/split-queue-smoke.mjs`

## 1. 两种拓扑

|                        | 单容器（默认）              | 拆分 Worker（推荐生产）          |
| ---------------------- | --------------------------- | -------------------------------- |
| 驱动                   | `JUDGE_QUEUE_DRIVER=memory` | `JUDGE_QUEUE_DRIVER=redis`       |
| 谁执行评测             | API 进程内                  | 独立 `judge-worker.ts` 进程      |
| `JUDGE_WORKER_ENABLED` | `true`（默认）              | API 设 `false`，worker 设 `true` |
| 队列持久化             | 否（进程重启丢队列）        | 是（Redis Stream + PEL）         |
| 评测与 Web 隔离        | 无（抢 CPU/内存）           | 有（独立容器/进程）              |
| 水平扩容               | 不可能                      | `--scale worker=3`               |
| 适用                   | 单机小站、开发              | 多用户、长跑题、需要滚动更新     |

**默认拓扑没有变化**：不配置任何新变量时，行为与改造前完全一致。

## 2. 拆分拓扑怎么工作

```
提交 → API: addJudgeJob()
        └─ XADD judge:queue payload=<JSON>      （+ SET judge:queued:<id> 去重标记，1h）
                     ↓
        judge-worker: XREADGROUP GROUP judge-workers <consumer> COUNT 5 BLOCK 2000
                     └─ 收到 → judgeQueue.add(job)（进程内执行链路完全复用）
                     └─ 执行完成/失败 → XACK（从 PEL 移除）
                     └─ 执行中每 30s 写 judge:active:<id> 心跳（复用原心跳）
```

关键设计：

- **ACK 时机是「执行完成」而不是「收到消息」**。收到即 ACK 会让 worker 崩溃时任务永久丢失；不 ACK 则消息留在 PEL，60s 后被其它 worker 用 `XAUTOCLAIM` 接管（日志会打印「接管了其它 worker 未 ACK 的任务」）。
- **ACK 必须串行化并在关停时 flush**：ACK 是网络往返，如果 fire-and-forget，进程在「任务完成 → 退出」的窗口里可能还没发出去，消息留在 PEL → 60s 后被重投 → **重复评测**。实现上 ACK 串成一条链，`disposeWorker()` 会 `await flushStreamAcks(2000)` 后才退出。
- **已终态任务直接 ACK**：接管到的消息如果对应提交已是终态（AC/WA/…/SE），只 ACK 不再评测——覆盖「上个 worker 写完数据库但没来得及 ACK」的场景。
- **执行链路一行没改**：Stream 只负责可靠投递，worker 取到任务后仍走原来的 `judgeQueue`（并发控制、内存门控、逐测点进度、终态写库、首次 AC 计数、WebSocket 推送都在原处）。
- **去重标记** `judge:queued:<submissionId>`（TTL 1h）：`PENDING` 巡检重投前先查它，避免同一提交被投两次。消费到消息即删除标记。
- **`MAXLEN ~ 100000`**：Stream 长度封顶，防止长期运行无限增长（已消费的历史条目会被裁剪）。
- **恢复语义沿用**：中间态（JUDGING/RUNNING）仍按「无心跳 + 超过宽限期」判 SE；差异是心跳由 worker 写，所以 API 重启不会误判任何正在评测的任务。

## 3. 切换步骤

### 3.1 docker compose

`.env`：

```env
JUDGE_QUEUE_DRIVER=redis
JUDGE_WORKER_ENABLED=false     # app 只做 API
JUDGE_MAX_CONCURRENT=2         # worker 并发（每个 worker 独立生效）
```

启动：

```bash
docker compose --profile split up -d --build
docker compose --profile split ps          # 应看到 app / worker / mongo / redis
docker compose --profile split logs -f worker
```

扩容（CPU 与内存足够时）：

```bash
docker compose --profile split up -d --scale worker=3
```

> worker 服务的健康检查用 `pgrep -f judge-worker.ts`（它没有 HTTP 端口）。

### 3.2 裸机 / 开发

```bash
# 终端 1：API（worker 关闭）
JUDGE_QUEUE_DRIVER=redis JUDGE_WORKER_ENABLED=false npm run dev

# 终端 2：worker
JUDGE_QUEUE_DRIVER=redis npm run start:worker
```

## 4. 失败模式与排查

| 现象                                                 | 原因                                                | 处理                                                                          |
| ---------------------------------------------------- | --------------------------------------------------- | ----------------------------------------------------------------------------- |
| 提交一直 `PENDING`，`XLEN judge:queue` 增长          | worker 没起 / `JUDGE_QUEUE_DRIVER` 不一致           | `docker compose --profile split logs worker`；确认两侧都设了 `redis`          |
| 提交一直 `PENDING`，`XLEN` 为 0                      | API 是 `memory` 驱动但 `JUDGE_WORKER_ENABLED=false` | 启动日志有明确告警，改回 `memory + true` 或补齐 worker                        |
| 日志出现「接管了其它 worker 未 ACK 的任务」          | 原 worker 崩溃/被 OOM kill                          | 属预期自愈；查 worker 的 OOM 与 `dmesg`                                       |
| `judge_stream_pending` 长期 > 0                      | worker 卡在某个任务（编译挂起等）                   | 看 worker 日志与 `judge:active:*` 心跳；必要时重启 worker（消息会被重新接管） |
| 启动报 `JUDGE_QUEUE_DRIVER=redis 需要配置 REDIS_URL` | 漏配 Redis                                          | worker 进程会直接退出（避免空转）                                             |

指标（`GET /api/metrics`，需 `METRICS_TOKEN`）在拆分拓扑下额外暴露：

- `judge_stream_lag`：**真正的待消费积压**（Redis 7 的 `lag`，未投递给任何消费者）
- `judge_stream_length`：Stream 保留的条目总数（**含已消费、等待 MAXLEN 裁剪的历史**，别当队列深度用）
- `judge_stream_pending`：已投递但未 ACK 的条目数（PEL）
- `judge_stream_consumers`：消费组内消费者数
- `judge_queue_driver_redis`：1 表示当前是 redis 驱动

> `/api/health/ready` 的 `judgeQueue.waiting` 在拆分拓扑下取的是 `lag`，不是 `length`——否则「历史条目」会被误读成积压。

## 5. 验证

```bash
# API 以拆分模式启动、且先不要起 worker
BASE_URL=http://127.0.0.1:3000 ADMIN_USER=admin ADMIN_PASS='***' \
METRICS_TOKEN='***' REPO_DIR=$PWD \
node scripts/verify/split-queue-smoke.mjs
```

覆盖 12 项断言：任务停在 PENDING 但不丢、消息进 Stream、去重标记存在、拉起 worker 后消费并 ACK、PEL 清空、标记清理、metrics 暴露 Stream 指标。

## 6. 尚未做的（下一步）

- **取消/重判的跨进程语义**：`judgeQueue.cancel()` 目前只作用于本进程；拆分拓扑下取消一个「已投递未消费」的任务需要 `XDEL`（未实现，因为当前没有用户侧取消入口）。
- **优先级队列**：竞赛提交优先于练习提交，需要拆多个 Stream 或加优先级字段 + 消费端排序。
- **worker 级指标**：每个 worker 的并发利用率、编译耗时分布，目前只有进程级 RSS。
