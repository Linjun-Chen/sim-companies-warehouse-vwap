# Sim Companies 仓库 VWAP

[下载最新版](https://github.com/Linjun-Chen/sim-companies-warehouse-vwap/releases/latest) · [English](README.en.md) · [15 种语言 / Languages](docs/README.md)

玩家社区 Chrome 扩展。打开仓库即可读取所有有库存的商品和星级，在总览或商品详情里查看官方成交量加权均价（VWAP）和折后单价。默认显示昨日 VWAP、折后价和统计日期。

## 在 Chrome 使用

1. 在最新版的 **Assets** 下下载 `warehouse-vwap-v*.zip` 并解压。[最新版下载](https://github.com/Linjun-Chen/sim-companies-warehouse-vwap/releases/latest)
2. 在 `chrome://extensions` 开启开发者模式，点「加载已解压的扩展程序」，选中包含 `manifest.json` 的 `warehouse-vwap` 文件夹。[Chrome 加载说明](https://developer.chrome.com/docs/extensions/get-started/tutorial/hello-world?hl=zh-cn#load-unpacked)
3. 登录游戏并打开仓库。展开「仓库 VWAP」看在库商品报价，或打开商品详情查看各星级的报价。官方分品质日线需要游戏的 Supporter 权限。

升级时把新版文件覆盖到原加载目录，在原扩展卡片点「重新加载」，确认版本号后再刷新仓库页。沿用原目录可继续使用本机设置和报价缓存。

点工具栏的扩展图标可以修改全局默认折扣和报价日期。日期可选「昨天」「前天」或「昨天和前天」。从商品详情页打开「完整设置」会定位当前商品。在设置页顶部可手动切换语言，默认跟随 Chrome 界面语言。

## 自定义报价

- 在商品详情页点折后价旁的百分比，可直接编辑商品默认折扣和 Q0 到 Q12 的折扣。留空继承，填 0 表示不打折。保存后立即用本机报价重算折后价。若只显示 VWAP，可在「显示与取数」打开折后价。
- 可按官方百科的中英文名称或商品编号搜索。总览商品名在简体中文界面显示中文，其他语言显示英文。展开「按星级设置」编辑 Q0 到 Q12。折扣和报价日期分别按星级、商品、全局的优先顺序生效。
- 「显示与取数」可调整自动读取范围、总览报价、显示字段、价格小数位、数字格式、库存行布局和主题。关闭自动读取后仍可复用本机缓存和游戏已加载的日线。

## 每天的报价怎么算

按 UTC 确定昨天和前天。选择「昨天和前天」时，同一星级下分别显示两条官方日线的 VWAP 和折后价。旧版的 1 天设置沿用「昨天」，2 天及以上改为「昨天和前天」。

每一天的折后价等于当天 VWAP 乘以（1 − 下调比例）。例如昨天 VWAP 为 $10.000，前天为 $8.000，下调 5% 后分别是 $9.500 和 $7.600。零成交或日线缺失时，在对应日期显示状态。

## 报价和取数

- 每次读取会保存可取得的两个已收盘 UTC 日，按服务器、商品、星级和日期保存在本机。重新打开仓库时直接显示已保存的报价，切换日期或修改折扣可立即使用缓存。
- UTC 00:00（北京时间 08:00）更新日期并清理更早的日线。有打开的仓库页时会检查新日线。昨天的报价转为前天，昨天一栏在新数据到达后更新。接口暂缺日线时，约 30 分钟后补查一次。浏览器关闭或仓库页休眠时，回到仓库页会自动检查补取。
- 缺报价的库存行可以点「日线」。在游戏图表中选择 Day（日线）后，扩展会复用该星级已经加载的官方数据。
- 扩展复用游戏打开仓库时加载的库存清单。默认排队读取当前服务器所有在库商品的实际星级。「显示与取数」可以把自动读取范围改为只读打开的商品。扩展主动请求全局合用至少五分钟的间隔，各标签页共享队列和缓存。
- 取数遇到排队、会话过期、图表权限或限流时，仓库行会显示对应状态。

## 开发与反馈

克隆源码后可直接在 Chrome 加载仓库根目录。测试用 Node.js 24 运行 `npm ci` 和 `npm test`。[GitHub Actions 测试结果](https://github.com/Linjun-Chen/sim-companies-warehouse-vwap/actions/workflows/test.yml)

问题可以提交到 [Issues](https://github.com/Linjun-Chen/sim-companies-warehouse-vwap/issues/new/choose)。源码采用 [MIT 许可](LICENSE)。
