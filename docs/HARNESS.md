# 真机房间（Harness 房间 v1）

网页操作玩家自己的真机对局。ArkHarness 从玩家电脑主动连接 `/ws`（`python -m tools.web_bridge`），网页玩家用房号和一次性配对码配对。服务端只转发局面与操作，不结算、不推进回合。实现见 `server/harness.js`、`shared/harness.js`、`public/js/harness/`、`public/js/screens/harness.js`。

## 房间

- 独立于普通房间：不在 `lobby.rooms`，不占 `session.roomCode`，没有对局、战绩、回放、房间广播和断线重连。
- 一个 Harness 连接、一个网页操作者。角色绑定到建房或配对时的套接字。任一端断线、另一标签页接管会话、主动离开或服务重启都会结束控制，在途操作丢弃，不补发。
- 配对码是 128 位随机数的 base64url（22 字符），只发给创建者，配对时原子消费，默认 5 分钟过期。失败限次：每会话每分钟 5 次，每网络地址 20 次，每房间 10 次后作废。房间上限：全站 100，每网络地址 4。默认值见 `HARNESS_DEFAULTS`。本机和局域网来源没有地址键，不受按地址限制。

## 消息

UTF-8 JSON 文本，入站每条上限 64 KiB（现有 `/ws` 限制）。先按现有协议 `hello` / `welcome`。

| 方向 | 消息 |
| --- | --- |
| Harness → 服务端 | `harness.create {version:1}`、`harness.status {status}`（idle / starting / waiting / ended）、`harness.frame`、`harness.result {revision, accepted, error?}` |
| 服务端 → Harness | `harness.created {version, code, pairCode}`、`harness.paired`、`harness.act {revision, action}`、`room.closed {reason}` |
| 网页 → 服务端 | `harness.join {code, pairCode}`、`harness.act {revision, action}`、`harness.leave {}` |
| 服务端 → 网页 | `harness.joined {version, code, status}`、`harness.frame`、`harness.status`、`harness.result`、`harness.closed {reason}` |

- `harness.frame`：`{revision, screen, round, state:{config, match, self}, legalActions:[{id, name, command}], selectedUid, manualLayout, makeRoom}`。`revision` 在本房间内递增，整帧替换。`state` 内字段可缺失或为 null，界面显示“未知”。
- 同一时间最多一个在途操作。`accepted:true` 后锁定到下一帧。`accepted:false` 可在同一帧改选。其他 revision 的回复被忽略。服务端拒绝网页的过期或非法操作时，也向网页发 `harness.result` 以解锁。
- `legalActions` 最多 4096 条（编队开局会列出全部 0–2 人组合），整帧仍受 64 KiB 限制。
- 操作白名单见 `shared/harness.js` 的 `resolveAction`，与 ArkHarness `tools/web_bridge/actions.py` 一致。`select` 对应 `legalActions[].id`。`manualLayout` 为真时才接受 `move` / `equip` / `destroy` / `ready`。`makeRoom` 为真时只接受出售和移动。坐标一律是棋盘坐标和棋盘朝向，首领回合右半场的镜像只在显示层做。
- `close` 原因：`pair_expired`、`pair_failed`、`disconnected`、`left`、`ended`、`shutdown`。

## 界面范围

显示最新帧的敌情、盟约、战场、手牌、装备栏、商店、机变和奖励。名称取自 `data/versions/act3autochess-v3_1_1/`（未启用该版本时取 `data/`）。查不到的 ID 显示“未知（ID）”。战术机变按 choices.json 中 cards.tactic 的 effectId 显示名称与效果。手动布阵时选中干员，点「移动」后可选原格转向、选其他干员换位，再选择朝向。普通点击仍可查看详情或装备。首领左右半场兼容 bossLeft / bossRight 和 bossL / bossR。战场是格子图，不用 3D 场景，也不做战斗预演。[ASSUMED] 首领回合的镜像显示按 `fieldTile` 规则实现，尚无真机首领帧核对。

## 联调

```sh
npm start
# 在 ArkHarness 源码目录
python -m tools.web_bridge --url ws://127.0.0.1:3000/ws --replay <decisions.jsonl>
```

自动测试：`node --test test/harness.test.js`。

兼容性：只新增消息，原有消息不变。`shared/protocol.js` 现在导入 `shared/harness.js`，它在内容清单的 `simFiles` 里，按清单加载协议模块的客户端（ark-play-core）可以取到。
