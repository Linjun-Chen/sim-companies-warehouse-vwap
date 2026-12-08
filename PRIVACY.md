# Warehouse VWAP Privacy Policy · 仓库 VWAP 隐私政策

This policy applies to Sim Companies Warehouse VWAP, an independent Chrome extension maintained by Linjun-Chen.

### Data and purpose

The extension reads the player's game account ID, the active company ID and realm, product names, and the product IDs and qualities in stock. It uses quantities to determine which products are in stock. On the Incoming contracts page, it reads the realm, product, quality, send time and unit price of pending offers to compare each offer with the matching official daily candle. The send time and unit price are processed on the page. It uses the official daily data and the player's preferences to display VWAP and discounted reference prices.

To retrieve missing prices, the extension sends read-only HTTPS requests to Sim Companies using the browser's existing game session. A game-issued chart token is kept in Chrome's session storage and sent only to Sim Companies for chart requests. Game account passwords are entered through Sim Companies.

### Storage and sharing

Preferences, product labels, the quote cache, request timing and each realm's inventory are kept in local extension storage. The inventory associates current and previously stocked product IDs and qualities with the game account and company. Whole-warehouse auto-fetch uses it to refresh quotes with the game tabs closed. The local quote cache covers the last two completed UTC dates. Chrome's temporary session storage holds provisional current-day prices, older chart prices for pending contracts, and temporary chart credentials. These are cleared when the Chrome session ends. Clicking a discounted amount writes the displayed numeric price to the clipboard. Users can change preferences in Settings or remove the extension to delete its local storage.

Sim Companies is the only remote destination for the requests described above. The developer receives no user data. The extension operates without analytics or advertising and does not sell user data. It uses data only to provide price references and follows the Limited Use requirements of the [Chrome Web Store User Data Policy](https://developer.chrome.com/docs/webstore/program-policies/limited-use).

Contact the maintainer through the [project's GitHub issues page](https://github.com/Linjun-Chen/sim-companies-warehouse-vwap/issues).

## 简体中文

本政策适用于 Linjun-Chen 维护的独立 Chrome 扩展 Sim Companies 仓库 VWAP。

### 数据及用途

扩展读取游戏账号编号、当前公司编号及服务器、商品名称，以及有库存的商品编号和星级。库存数量用于判断商品有无库存。在「接收合同」页，扩展根据待收合同的服务器、商品、星级和发出时间匹配官方日线，并比较合同单价与发出日市价。合同发出时间和单价在页面内处理。扩展使用官方日线和玩家设置显示 VWAP 及折后参考价。

为读取缺失报价，扩展借助浏览器现有的游戏登录会话，向 Sim Companies 发出只读 HTTPS 请求。游戏签发的图表令牌保存在 Chrome 会话存储中，仅发送给 Sim Companies 用来读取图表。游戏密码由玩家在 Sim Companies 登录页面填写。

### 保存与共享

偏好设置、商品名称、报价缓存、请求时间和各服的库存记录保存在本机的扩展存储中。库存记录将当前和曾经持有的商品编号和星级与游戏账号和公司关联，供全仓库自动读取在关闭游戏标签页时更新报价。本机报价缓存覆盖最近两个已收盘的 UTC 日期。当前 UTC 日的盘中报价、较早合同使用的图表报价和图表临时令牌存放在 Chrome 会话存储，会随会话结束而清除。点折后金额会把显示的单价数字写入剪贴板。用户可在设置页修改偏好，也可卸载扩展以删除其本机存储。

上文所述请求仅发送给 Sim Companies。开发者不会收到用户数据。扩展不做分析追踪、不展示广告，也不出售用户数据。扩展仅为提供价格参考处理数据，并遵守 [Chrome 网上应用店用户数据政策](https://developer.chrome.com/docs/webstore/program-policies/limited-use)的用途限制要求。

可通过 [项目的 GitHub Issues](https://github.com/Linjun-Chen/sim-companies-warehouse-vwap/issues) 联系维护者。
