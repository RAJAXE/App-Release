# Nifty Option Chain web app (Node.js) - Hostinger guide

Six tabs: **End of Day** (frozen NSE official closes), **Live Market**, **Strategy Payoff**,
**Paper Trade Ledger**, **Snap of Option Charts**, **Expired Contract Snaps**, plus **Broker settings**
(Dhan, Zerodha, Upstox) and a **password login**.

* **Where the data comes from** (Broker settings → *Where the data comes from*):
  * **End of Day = NSE's official F&O bhavcopy file** (`BhavCopy_NSE_FO_0_0_0_YYYYMMDD_F_0000.csv.zip`)
    plus NSE's index closing file (`ind_close_all_DDMMYYYY.csv`) for Spot and INDIA VIX. **No broker needed.**
    The future card uses the nearest monthly NIFTY future from the same file. If NSE has no file for a day
    (holiday / not published yet), nothing is frozen and the server retries every 10 minutes. If the
    download is *blocked*, it uses your broker's official daily candles instead (when a broker is connected).
    Downloaded NSE files are kept in `data/nse_cache/`.
  * **Live = broker API first, NSE website as backup.** You can also choose *Broker only* or *NSE only*.
    The green bar on the Live tab says which source is in use.
  * NSE's website sometimes **blocks web-hosting servers**. Press **Test connection** on the settings page:
    it checks the broker, the NSE live backup and the NSE bhavcopy separately.
* **Charting tab**: live candlestick chart (OHLC) for NIFTY 50, NIFTY BANK, FIN SERVICE, MIDCAP SELECT and
  INDIA VIX, timeframes 1 / 3 / 5 / 15 / 30 / 60 min and Daily, updating every 15 s (change it in the box).
  The **Renko Levels Fib ST** indicator is on by default: Renko bricks, Fib 44 / 50 / 66 % levels of the next
  brick (with shaded zone and price labels) and SuperTrend (10, 3) with Buy / Sell signals. Every input of the
  Pine script is in the side panel; your choices are remembered in your browser (*Reset to defaults* undoes them).
  Candles come from your broker (full history); without a broker, from the NSE website (today only).
  The **Nifty Synthetic Levels + Triangle** indicator is also on by default (NIFTY / BANK / FIN / MIDCAP charts):
  each trading day gets its own lines from 9:15 AM to 3:30 PM, worked out from the PREVIOUS day's official
  option close / high / low (frozen End of Day files, or NSE's bhavcopy) at the common ATM strike:
  Synthetic Future, Syn Fut High / Low, Syn Fut High BEP / Low BEP, Break-even High / Mid / Low, Triangle and
  Wide range corners. Past days (up to 10) stay on the chart, faded. All Pine inputs (expiry - default current
  weekly -, strike gap, strikes to scan, centre strike, past days, fade, holiday skip, line colours, labels,
  table) are in the side panel. A table under the chart shows the newest day's values.
* **Option Charts tab**: the triangle CALL and PUT legs as candles in one chart. Every day the common ATM (K)
  is picked from the PREVIOUS day's official closes; *Triangle* common = (Call + Put) / 2 rounded UP to the strike
  gap, *Wide range* = (Call + Put) rounded to nearest, *ATM* = 0. CALL candles = K - common (blue), PUT candles =
  K + common (orange); filled = closed up, hollow = closed down. Renko + Fib + SuperTrend and **Silambam** run on
  the leg chosen in *Apply Renko + Silambam to*.
* **Silambam** (your Pine script, on both chart tabs, on by default): CPR Pivot / BC / TC and S1 / R1 from the
  previous 60-min session block (counted from 9:15), "Tomorrow CPR", Gann HiLo (13 / 21), StdDev bands
  (x1, x1.5, x3 around Gann HiLo, shaded), Elder Impulse candle colours (EMA 13, MACD 12/26/9), and
  BUY / SELL = Elder bulls/bears + close crossing the 1.5 band and R1 / S1 on the same candle, with a popup,
  beep and browser notification. All inputs are in the side panel. Option candles come
  from the broker (Dhan / Zerodha / Upstox); without a broker, from the NSE website (today only).
* **Most Active Contracts** (End of Day and Live tabs, NSE-style, own Expiry list incl. All expiries): the top CALL / PUT contracts by
  volume and by open interest, with price and change; click a row to jump to that strike. Volume / OI come from
  the broker, the NSE bhavcopy or the NSE website (frozen files saved before this update have none).
  Change the list length with `MA_TOP` in `views/index.njk`.
* **What are the sellers doing? (guess)** (End of Day tab): from the 5 most active contracts it builds the strategies they fit (short / long iron condor or butterfly, short strangle, put / call ratio spreads) and draws each payoff at expiry with net credit, max profit / loss and break-evens.
* **Live tab extras**: the same sellers' strategy cards from LIVE prices, with earlier versions of each strategy drawn faded and dashed in the same payoff graph when the busy strikes migrate (kept per browser for the day), and a **Most Active Strike Migration** chart (busiest CALL / PUT strike by volume or OI through the day, older positions faded, current one bold). End of Day most-active lists are frozen once per day in `data/most_active/` and never change with live data.
* **All expiries**: the expiry list shows every expiry the broker offers (plus older frozen ones, marked
  *expired*). After 9 PM IST the server freezes the EOD data of **every available expiry** by itself
  (setting `FREEZE_INDICES`, default NIFTY; `MAX_FREEZE_EXPIRIES` 0 = all). It takes a few minutes because
  of broker rate limits. The End of Day tab has an **ALL EXPIRIES** table: ATM, synthetic future/high/low,
  BEPs, P High Low BEP and both triangles for each expiry - click a row to open it.

* **End of Day shows FROZEN data only - never live prices.** After the 3:30 PM close, NSE's official
  closing prices are published in the evening (by about 8:30 PM). So each trading day's data is fetched
  and **frozen at 9 PM IST**, locked (read-only) and never changed. All through the next day, while the
  market is live, the End of Day tab keeps showing that frozen copy; live prices appear **only** in the
  Live Market tab. An expiry with nothing frozen yet shows a message instead of any numbers.
* **Cards**: Spot, **INDIA VIX**, Future, Synthetic Future and Break-Even, each with the change and
  % change **vs yesterday's close** and **vs today's open** (Break-Even: vs the previous frozen day).
  `VIX_DHAN_ID` (21) near the top of `server.js` is Dhan's ID for INDIA VIX - check it if the VIX card is empty.
* **BEP High / Mid / Low cells in YELLOW** = value equal to or below the **synthetic low** at the ATM strike.
* **Snap of Option Charts**: the first time the End of Day tab is opened after a day is frozen, a PNG
  picture of the page is saved for that date for **every frozen expiry** (made one by one in the
  background), also locked. Once a contract's expiry date has passed, its snaps move to
  **Expired Contract Snaps**, grouped by expiry, with single downloads and a **Download all (ZIP)** button.
  Every snap has a **Delete** button (plus **Delete all** per expiry in the expired tab). A deleted snap is
  remembered in `data/snaps/deleted.json` and is not created again.
* **Live Market**: Close (prev day), High, Low and LTP. Each LTP cell is **green** when it is above that
  strike's *P High Low BEP* and **red** when below (levels from the last frozen End of Day data); a cell
  blinks when it crosses.

## 1. What you need
* A Hostinger plan that runs **Node.js apps** (Business or Cloud web hosting, or a VPS).
* Your domain or a Hostinger sub-domain for this app (e.g. `options.yourdomain.com`).

## 2. Upload and deploy (hPanel)
1. hPanel → **Websites** → **Add website** → choose **Node.js app** (Node.js Apps).
2. Choose **Upload your website files** and upload `nifty-option-chain-nodejs.zip`
   (the zip contains `package.json` and `server.js` at the top level).
3. Build settings (Hostinger usually fills these in from package.json):
   * Node.js version: **20** or **22** (18 also works)
   * Entry file: **server.js**
   * Build / install command: `npm install`
   * Start command: `npm start`
4. Click **Deploy** and wait until the build shows *completed*.
5. Open your app's address. **The first visit asks you to create the login password** -
   do this immediately after deploying, so nobody else can.

Optional environment variables (hPanel → your Node.js app → Environment variables):

| Variable | What it does |
|---|---|
| `APP_PASSWORD` | Use this as the login password instead of the one created on first visit |
| `BASE_URL` | Your full address, e.g. `https://options.yourdomain.com` (only if broker logins send you to a wrong address) |
| `DATA_DIR` | Folder for your saved data (default: `data` inside the app). On Hostinger it is set to `/home/u167707298/oc_data`, outside the app, so Git updates never wipe your password, broker keys, frozen EOD files or snaps |

## 3. Connect your broker (Broker settings, top-right)
* **Dhan** - web.dhan.co → Profile → *DhanHQ Trading APIs* → Access Token. Paste Client ID + token.
  If Dhan answers with an IP error, add your Hostinger server's IP address in Dhan's API settings.
* **Zerodha** - developers.kite.trade → your app → set **Redirect URL** to
  `https://YOUR-DOMAIN/zerodha/callback` → save API key + secret here → click **Login with Zerodha** every morning.
* **Upstox** - Upstox developer apps → **Redirect URL** `https://YOUR-DOMAIN/upstox/callback`
  → save API key + secret → click **Login with Upstox** every day.
  (The settings page shows the exact callback address for your domain.)
* Kotak Neo and Sahi: listed, data connection not built yet.

## 4. Your data (back it up!)
Everything you create is stored in the `data` folder on the server:
* `data/nse_cache/` - downloaded NSE official files (safe to delete)
* `data/eod_data/` - frozen end-of-day files (Friday 4-Dec-2026 Nifty data is included)
* `data/snaps/` - the daily PNG snaps
* `data/paper_trades.json` - **your paper-trade ledger**
* `data/broker_settings.json` - your broker keys (private!)
* `data/auth.json` - your password (stored only as a secure hash)

**Uploading a new version of the app can replace this folder.** Before re-deploying, download
`data/paper_trades.json` (hPanel → File Manager) and put it back afterwards - or set `DATA_DIR`
to a folder outside the app.

## 5. Monthly job
In `server.js`, near the top: update `FUTURES_SECURITY_ID` / `FUTURES_EXPIRY` after each monthly
expiry (Dhan live data only - the NSE End of Day file finds the future by itself), and check `LOT_SIZES` when NSE changes lot sizes. Re-deploy afterwards.

## 6. Try it on your own computer first (optional)
Install Node.js 18+ from nodejs.org, then in this folder run `npm install` and `npm start`,
and open http://localhost:3000.
