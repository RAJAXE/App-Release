# Nifty Option Chain web app (Node.js) - Hostinger guide

Four tabs: **End of Day** (frozen NSE official closes), **Live Market**, **Strategy Payoff**,
**Paper Trade Ledger**, plus **Broker settings** (Dhan, Zerodha, Upstox) and a **password login**.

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
| `DATA_DIR` | Folder for your saved data (default: `data` inside the app) |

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
* `data/eod_data/` - frozen end-of-day files (Friday 4-Dec-2026 Nifty data is included)
* `data/paper_trades.json` - **your paper-trade ledger**
* `data/broker_settings.json` - your broker keys (private!)
* `data/auth.json` - your password (stored only as a secure hash)

**Uploading a new version of the app can replace this folder.** Before re-deploying, download
`data/paper_trades.json` (hPanel → File Manager) and put it back afterwards - or set `DATA_DIR`
to a folder outside the app.

## 5. Monthly job
In `server.js`, near the top: update `FUTURES_SECURITY_ID` / `FUTURES_EXPIRY` after each monthly
expiry (Dhan only), and check `LOT_SIZES` when NSE changes lot sizes. Re-deploy afterwards.

## 6. Try it on your own computer first (optional)
Install Node.js 18+ from nodejs.org, then in this folder run `npm install` and `npm start`,
and open http://localhost:3000.
