# 定时维护与夜间部署

两件事：游戏内的停机维护公告，以及按这个公告切换版本的部署脚本（`ops/site/`）。

## 维护公告

服务器读取环境变量 `SP_MAINTENANCE_FILE` 指定的本地 JSON 文件：

```json
{"scheduledAt": "2027-01-03T04:00:00+08:00", "message": "服务器即将更新维护，请及时结束当前对局。"}
```

- `scheduledAt` 必填，ISO 8601，必须带时区（`+08:00` 或 `Z`）。
- `message` 可省略，最长 200 字。省略时页面显示内置说明并按当前语言翻译；自己写的文字原样显示。
- 文件每 5 秒读一次，改动无需重启。请求只读缓存，不读磁盘。
- 文件不存在、超过 4 KiB、格式错误或时间已过，都视为没有公告。
- 没有任何网络接口可以写这个文件。删掉文件即撤销，改时间即改期。

`GET /healthz` 增加三个字段：

| 字段 | 含义 |
|---|---|
| `onlineHumans` | 当前在线、占着座位的真人数。不含 AI、LLM 代理、掉线保留的席位、旁观者，也不含停留在标题页或大厅的页面 |
| `activeHumanMatches` | 至少有一名上述真人的对局数 |
| `maintenance` | `null`，或 `{scheduledAt, message, remainingMs}` |

配对成功的真机房间（[HARNESS.md](HARNESS.md)）网页操作者也计入 `onlineHumans`，避免部署中断操作；它不计入 `activeHumanMatches`。

各赛季的房间都在同一个大厅里，独立进程里的对局只计一次。开了“AI 托管”的在线玩家仍算真人。

页面每 60 秒随版本检查读一次 `/healthz`，回到前台时立即再读一次，倒计时在本地计算。公告是一条从右向左滚动的半透明横条，最后 60 秒时间和倒计时变红，倒计时同时固定在横条右端。它不能关闭，也不拦截点击和触摸。

## 夜间部署

`ops/site/deploy.mjs` 的流程（北京时间）：

1. 02:00 由 systemd timer 启动，比较 `deploy` 分支和当前版本。没有新提交就退出，不发公告、不重启。
2. 在 `releases/<提交>/` 里构建候选版本，并在备用端口启动一次做预检。构建或预检失败时不切换。
3. 每 15 分钟查一次 `onlineHumans`。没有人时发布 10 分钟后的公告。读不到人数按有人处理。
4. 03:50 仍有人时发布 04:00 的公告。03:50 后才构建完成则放弃，次日再试。
5. 到时切换 `current` 软链接并重启。新进程不健康时自动换回旧版本。
6. 只保留当前版本和上一个版本。

切换会重启服务，进行中的对局不会保留。

候选版本先用硬链接复制当前版本，再覆盖仓库里的文件。素材、字体、备案图标、`plugins/` 里的公告插件和配置、缓存以及旧的哈希资源因此都带到新版本，旧版本不受影响。切换前后再把复制之后新增或替换的本地文件补链接过去，回滚时同样补齐。轨迹目录（`SP_TRAJECTORY_DIR`）仍应放在 `releases/` 之外。

### 首次安装

以下路径、用户名、服务名和端口是默认假设，按实际情况改 `deploy.json` 和两个单元文件。

1. 建目录 `/srv/stronghold/releases/`，把正在运行的目录移到 `releases/initial/`，让 `/srv/stronghold/current` 指向它。运行服务的用户需能读写整个 `/srv/stronghold`。
2. 复制 `ops/site/deploy.example.json` 到 `/etc/stronghold/deploy.json`。`precheckEnv` 填预检需要的环境变量（例如启用的版本），不要放密钥。
3. 记录正在运行的提交：`node /usr/local/lib/stronghold/deploy.mjs adopt <完整 SHA>`。
4. 把 `ops/site/stronghold.service.d-release.conf` 装成游戏服务的 drop-in，`daemon-reload` 后重启服务。
5. 允许部署用户免密重启这一个服务（`visudo`）：

   ```
   stronghold ALL=(root) NOPASSWD: /usr/bin/systemctl restart stronghold.service
   ```

6. 把审阅过的 `ops/site/deploy.mjs` 复制到 `/usr/local/lib/stronghold/deploy.mjs`（脚本不随分支自动更新，改动后需重新复制）。
7. 安装 `stronghold-deploy.service` 和 `.timer`，`systemctl enable --now stronghold-deploy.timer`。

第一次切换时线上还是旧版本，`/healthz` 没有人数，页面也不会显示公告。所以首次上线请手动执行，或接受它按“有人在线”等到 04:00。

需要 Node.js 22、git、支持 `cp -al` 的系统。构建受单元文件里的 `CPUQuota`、`MemoryMax` 限制；2 核 2 GB 的主机上请先手动跑一次，确认内存够用。

### 手动操作

```sh
CFG=/etc/stronghold/deploy.json
node /usr/local/lib/stronghold/deploy.mjs status   --config $CFG
node /usr/local/lib/stronghold/deploy.mjs run --dry-run --config $CFG   # 只报告，不构建、不写公告
node /usr/local/lib/stronghold/deploy.mjs run --manual  --config $CFG   # 窗口外部署，最迟两小时后切换
node /usr/local/lib/stronghold/deploy.mjs run --switch-at 2027-01-03T04:00:00+08:00 --config $CFG
node /usr/local/lib/stronghold/deploy.mjs cancel   --config $CFG        # 撤销公告并让正在等待的部署退出
node /usr/local/lib/stronghold/deploy.mjs rollback --config $CFG        # 换回上一个版本并重启
```

回滚掉的提交和切换失败的提交不会在下一晚自动重试；分支有新提交后恢复。同一时间只能有一个部署在运行。

`release.env` 由脚本写在每个版本目录里，包含 `SP_SOURCE_REV` 和 `SP_TRAJECTORY_REVISION`，回滚时随版本一起换回。
