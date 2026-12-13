# Sim Companies Warehouse VWAP

[Download the latest release](https://github.com/Linjun-Chen/sim-companies-warehouse-vwap/releases/latest) · [简体中文](README.md) · [15 languages](docs/README.md) · [Privacy policy](PRIVACY.md)

This Chrome extension reads official volume-weighted average prices (VWAP) for the products and qualities you have in stock. Quotes and discounted prices appear in the warehouse overview and on each product page. By default, historical quotes show yesterday and the day before yesterday. Today's intraday quote is optional.

## Install and update

1. Download `warehouse-vwap-v*.zip` under **Assets** and extract it. [Latest release](https://github.com/Linjun-Chen/sim-companies-warehouse-vwap/releases/latest)
2. Open `chrome://extensions`, enable **Developer mode**, and select **Load unpacked**. Choose the `warehouse-vwap` folder containing `manifest.json`. [Chrome installation guide](https://developer.chrome.com/docs/extensions/get-started/tutorial/hello-world#load-unpacked)
3. Sign in to Sim Companies and open your warehouse. Expand **Warehouse VWAP** for an overview, or open a product to see quotes by quality. Official charts by quality require in-game Supporter access.

To update, extract the new files over the original folder. Click **Reload** on the existing extension card, check the version, then refresh any open Sim Companies tabs to load the new page scripts. Using the same folder keeps your local settings and cached quotes.

## Quote settings

- Product pages put quotes next to the quantity and quality by default. Yesterday and the day before share the discount and chart controls. Narrow rows wrap automatically and show month and day in UTC. Hover over the date for the year. Select **New line** under **Display and data** to keep prices below the quantity.
- Each row pairs the market VWAP with the discounted price for the same UTC date. Click the discounted amount to copy the unit price. A check mark confirms the copy. For example, clicking `$9.367` copies `9.367` for the contract price field.
- Click the percentage with the pencil icon to edit the product default and the discounts for Q0 through Q12. The current quality is highlighted. Leave a field blank to inherit, or enter 0 for no discount. Saving recalculates prices immediately using locally stored quotes. If the discounted price is hidden, enable it under **Display and data**.
- Incoming offers show the UTC month and day, market VWAP and copyable discounted price together below the unit price. Hover over the date to see the year. The comparison uses the displayed discounted unit price, or VWAP when discounts are hidden. Click the bar chart for the daily chart at that quality. Open **Details** for the sent-day and historical quotes. With both historical days selected and today off, if yesterday is missing or had no trades, an available price from two days ago appears separately. Yesterday’s comparison stays blank.
- Set the default discount and choose yesterday, the day before yesterday, or both days for historical quotes in the toolbar popup. The preview shows the exact UTC dates. Turn on **Show today’s intraday prices** in the popup or under **Display and data**.
- Open **All settings** to change the interface language, display options, or per-product rules. Search by English name, Chinese name, or product ID. The overview uses Chinese product names in Simplified Chinese and English product names in the other languages. A blank field inherits the product or global setting. Quality overrides apply to Q0 through Q12.
- The popup, settings, and warehouse quotes follow Chrome’s display language by default. Use the **Language** selector at the top of **All settings** to switch. **Display and data** controls the auto-fetch scope, visible fields, decimal places, number formatting, layout, and theme.

The warehouse overview counts qualities in stock. Expand **Background update status** in the toolbar popup to see the last inventory confirmation and separate counts of yesterday's checked, pending, and unavailable quotes for in-stock and previously stocked qualities in each realm. A confirmed day with zero trades counts as checked. The panel reads local state, shows check and inventory times in your device's time zone, and labels quote dates in UTC.

## How daily quotes work

Today, yesterday, and the day before yesterday change at midnight UTC. With **Show today’s intraday prices** on, the today row uses the official chart entry for the current date. It marks an available VWAP as provisional while the day is in progress and shows the quote status if the chart has yet to provide today's data. Selecting both historical dates shows each day's official VWAP and discounted price on its own line. A saved one-day setting maps to yesterday. A saved setting of two or more days maps to both historical dates.

Each discounted price is the daily VWAP multiplied by (1 − discount rate). With a VWAP of $10.000 yesterday and $8.000 the day before, 5% off gives $9.500 and $7.600, respectively. The extension distinguishes zero trades, missing candles, and malformed data. It saves valid quotes from the same response.

## Data and refresh

Product pages and incoming offers match official quotes by realm, product, quality, and UTC date. The summary compares the offer with the discounted price for the displayed date, or with that day's VWAP if discounted prices are hidden. Open **Details** to see the offer's UTC send date, its official VWAP, how the offer compares to that day's market price, and your discounted price for each selected day. With auto-fetch enabled, the page queues missing quotes for pending offers, including products and qualities you do not have in stock.

In realms with daily charts, each warehouse and incoming contract quote has a **Chart** shortcut. Choose **Day** in the game chart to fill the quote cache for that quality. Background and in-page reads share one GET queue with a minimum five-minute interval and honor any later server retry time. If a request from the contracts page times out or loses its connection, the next permitted request can try from the extension background.

The local cache keeps the latest two completed UTC days per realm, product, and quality. The provisional current-day quote stays in the Chrome session. After rollover, yesterday's quote needs a fresh official chart response. The session cache also merges contract candles by date and prioritizes requested send dates. At 00:00 UTC, older candles expire from the local cache. The popup displays the next rollover in the device's local date and time.

The extension remembers verified stock by game account, company, and realm. Whole-warehouse auto-fetch checks current stock first, then offers on open incoming contract pages, then previously stocked qualities. It rotates between realms with the same priority, checking yesterday's unattempted quotes first and prioritizing new work over retries. Under **Display and data**, you can turn off **Update previously stocked qualities** or limit auto-fetch to the open product.

Auto-fetch runs with Chrome minimized and game tabs closed while Chrome is running and the game session is valid. Fetching pauses while the computer sleeps or Chrome is fully closed, then checks for due work on wake or restart. A local check every five minutes also recovers from temporary failures. If yesterday’s candle is missing, the extension can retry after 10 minutes. If still missing, it can check once more at least 30 minutes after the first check and no earlier than 01:00 UTC. Missing prices from two days ago normally wait at least 30 minutes. Retries depend on the queue, server limits and UTC rollover. When today’s intraday prices are enabled, the extension makes a limited number of follow-up checks for missing intraday prices that day. A chart permission error pauses requests for that realm, product, and quality for the UTC day. If your session expires, sign in again. Fetching resumes through the shared queue once the extension verifies the login. When you switch accounts, the extension starts tracking inventory for the new account.

## Development

After cloning, you can load the repository root directly in Chrome. Run `npm ci` and `npm test` with Node.js 24 to test the extension. [GitHub Actions test results](https://github.com/Linjun-Chen/sim-companies-warehouse-vwap/actions/workflows/test.yml)

Report a problem through the bug report form. [Issues](https://github.com/Linjun-Chen/sim-companies-warehouse-vwap/issues/new/choose)

The project uses the [MIT License](LICENSE).
