# 华为网页卫戍部署

ArkStrongholdRL 于 2026-12-27 整理。基于 Stronghold Protocol v0.4.2（41776f6cc），保留上游版权、GPL-3.0-or-later 及 NOTICE 中的附加许可。修改涉及前端打包、界面按需导入、地图加载优先级、公告、本地缓存、内存占用与逐席轨迹记录。

## 客户端

使用 Node.js 22 或更新版本，安装锁定的依赖（含开发依赖）。在仓库根目录执行以下命令。

```sh
npm ci
npm run build:client
```

构建以 public/index.html 为模板，输出 .cache/client-build。把 assets 下的文件放到 public/build/assets/，包括 CSS、各模块、战斗模拟器和预演 Worker。保留旧版带哈希的文件，最后再用构建后的 index.html 切换线上入口。不要覆盖工作树里的源模板。静态站点还需保留 public/ 下的脚本、翻译、vendor、字体和图标，按上游说明运行配套服务。

线上旧入口 main-3ebc5d7be52c.js 的对应源码见标签 huawei-0.4.2-20261227-base。此前部分修改直接应用在压缩包上，这里将 WebP 协商、流量报告、加载优化还原到可编辑的源模块中。重新构建的模块划分及文件名可能变化。

public/sw.js 包含当前站点可用的 WebP 资源索引。没有对应副本的站点会回退到原图。游戏素材、站点备案图标、私有配置和对局记录不随代码分发。其他站点部署时请自行更换域名和备案信息。服务端采用上游源码布局，生产包裁剪与运行配置独立管理。
