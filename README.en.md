# Sim Companies Warehouse VWAP

[Download the latest release](https://github.com/Linjun-Chen/sim-companies-warehouse-vwap/releases/latest) · [简体中文](README.md) · [15 languages](docs/README.md)

This Chrome extension reads official volume-weighted average prices (VWAP) for the products and qualities you have in stock. Quotes and discounted prices appear in the warehouse overview and on each product page.

## Install and update

1. Download `warehouse-vwap-v*.zip` under **Assets** and extract it. [Latest release](https://github.com/Linjun-Chen/sim-companies-warehouse-vwap/releases/latest)
2. Open `chrome://extensions`, enable **Developer mode**, and select **Load unpacked**. Choose the `warehouse-vwap` folder containing `manifest.json`. [Chrome installation guide](https://developer.chrome.com/docs/extensions/get-started/tutorial/hello-world#load-unpacked)
3. Sign in to Sim Companies and open your warehouse. Expand **Warehouse VWAP** for an overview, or open a product to see quotes by quality. Official charts by quality require in-game Supporter access.

To update, extract the new files over the original folder. Click **Reload** on the existing extension card, check the version, then refresh the warehouse tab. Using the same folder keeps your local settings and cached quotes.

## Quote settings

- On a product page, click the percentage next to the discounted price to edit the product default and the discounts for Q0 through Q12. Leave a field blank to inherit, or enter 0 for no discount. Saving recalculates prices immediately using locally stored quotes. If the discounted price is hidden, enable it under **Display and data**.
- Set the default discount and choose yesterday, the day before yesterday, or both days in the toolbar popup. The preview shows the exact UTC dates.
- Open **All settings** to change the interface language, display options, or per-product rules. Search by English name, Chinese name, or product ID. The overview uses Chinese product names in Simplified Chinese and English product names in the other languages. A blank field inherits the product or global setting. Quality overrides apply to Q0 through Q12.
- The popup, settings, and warehouse quotes follow Chrome’s display language by default. Use the **Language** selector at the top of **All settings** to switch. **Display and data** controls the auto-fetch scope, visible fields, decimal places, number formatting, layout, and theme.

## How daily quotes work

Yesterday and the day before yesterday follow UTC. Selecting both shows each day's official VWAP and discounted price on its own line. A saved one-day setting maps to yesterday. A saved setting of two or more days maps to both days.

Each discounted price is the daily VWAP multiplied by (1 − discount rate). With a VWAP of $10.000 yesterday and $8.000 the day before, 5% off gives $9.500 and $7.600, respectively. Zero trading volume and missing candles have distinct messages for each day.

## Data and refresh

Opening the in-game daily chart can fill the quote cache. With auto-fetch enabled, the extension uses the game’s existing inventory list to queue missing quotes for stocked products and qualities in the current realm. You can also limit auto-fetch to the open product. All tabs share one cache and a minimum five-minute interval between extension requests.

The local cache keeps the latest two completed UTC days per realm, product, and quality. Date and discount changes use the saved candles. At midnight UTC, yesterday's quote moves to the day before and older candles expire. Open warehouse pages check for the new daily candle. If a candle is missing, the extension checks again after about 30 minutes. Reopening a warehouse page uses its local cache and checks for missing data.

## Development

After cloning, you can load the repository root directly in Chrome. Run `npm ci` and `npm test` with Node.js 24 to test the extension. [GitHub Actions test results](https://github.com/Linjun-Chen/sim-companies-warehouse-vwap/actions/workflows/test.yml)

Report a problem through the bug report form. [Issues](https://github.com/Linjun-Chen/sim-companies-warehouse-vwap/issues/new/choose)

The project uses the [MIT License](LICENSE).
