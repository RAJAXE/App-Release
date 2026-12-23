// =====================================================================
//  NIFTY OPTION CHAIN WEB APP  -  Node.js version (for Hostinger)
// =====================================================================
//
//  WHAT IT IS
//  ----------
//  The same website as the Python version, with 4 tabs:
//    1. End of Day         - frozen NSE official-close data, tables, cards, triangles
//    2. Live Market        - the same tables with live prices (needs a connected broker)
//    3. Strategy Payoff    - build option strategies, see the payoff graph, take paper trades
//    4. Paper Trade Ledger - your paper trades, live P&L, entry / exit reviews
//  plus a Broker Settings page (Dhan, Zerodha, Upstox; Kotak Neo & Sahi listed, not connected yet)
//  and a PASSWORD LOGIN, because on the internet anyone could otherwise open it.
//
//  RUN ON YOUR OWN COMPUTER (to try it)
//  ------------------------------------
//    1. Install Node.js 18 or newer from https://nodejs.org
//    2. In this folder:   npm install      then   npm start
//    3. Open  http://localhost:3000
//
//  DEPLOY ON HOSTINGER  ->  see README.md (step by step)
//
//  SETTINGS YOU CAN CHANGE are in the "YOUR SETTINGS" block just below.
//  Secrets (password, broker keys) are NOT written in this file:
//    * the login password is created on the first visit (or set APP_PASSWORD
//      as an environment variable in Hostinger)
//    * broker keys are typed on the Broker Settings page and saved in the
//      data folder on the server
// =====================================================================

"use strict";

// ---------------------------------------------------------------------
// YOUR SETTINGS
// ---------------------------------------------------------------------
const STRIKES_EACH_SIDE   = 15;   // strikes shown above AND below the current price
const DEFAULT_PREMIUM     = "ltp";// "ltp" = Close column, "prev" = previous day's close
const CONTROL_MAX_DIFF    = 30;   // control strike: |CallHigh-PutHigh| and |CallLow-PutLow| <= this
const TRIANGLE_ROUND_TO   = 0;    // 0 = automatic (strike gap of the index); or a fixed number
const SYNTHETIC_TOLERANCE = 25;   // synthetic vs real futures: gap below this gets a green tick
const FREEZE_TIME         = "21:00"; // IST. NSE publishes official closes in the evening (by ~8 PM),
                                     // so the day's EOD data is fetched & frozen only after 9 PM.
const AUTO_REFRESH_SECONDS = 30;  // live refresh (don't go below 5: Dhan allows 1 chain call / 3 s)

// Dhan security ID of the CURRENT-MONTH futures (for the Future card).
// !! Update every month after expiry (search "NIFTY <MONTH> FUT" in Dhan).
const FUTURES_SECURITY_ID = { NIFTY: 58875 };            // NIFTY Dec-2026 futures
const FUTURES_EXPIRY      = { NIFTY: "2026-12-29" };

// INDIA VIX (shown as a card). Dhan's security ID for INDIA VIX in the IDX_I segment:
const VIX_DHAN_ID = 21;          // !! if the VIX card stays empty with Dhan, check this ID in Dhan's instrument list

// Index name -> Dhan's ID for that index
const INDICES = { NIFTY: 13, BANKNIFTY: 25, FINNIFTY: 27, MIDCPNIFTY: 442 };
const DEFAULT_INDEX = "NIFTY";

// ALL EXPIRIES: after FREEZE_TIME the server freezes the EOD data of EVERY available expiry of
// these indices by itself (even ones nobody opened). Takes a few minutes (broker rate limits).
const FREEZE_INDICES      = ["NIFTY"];   // add "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY" if you want them too
const MAX_FREEZE_EXPIRIES = 0;           // 0 = all available expiries; e.g. 6 = only the nearest 6

// Lot sizes for the Strategy tab  (!! check NSE's current lot sizes)
const LOT_SIZES = { NIFTY: 65, BANKNIFTY: 30, FINNIFTY: 60, MIDCPNIFTY: 120 };
/** Broker volume / OI come as QUANTITY; NSE shows CONTRACTS (lots). Convert. */
const perLot = (q, index) => (q == null || !Number.isFinite(Number(q)) ? null : Math.round(Number(q) / (LOT_SIZES[index] || 1)));
// ---------------------------------------------------------------------


// --- Libraries ---------------------------------------------------------
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const zlib = require("zlib");
const express = require("express");
const nunjucks = require("nunjucks");

const PORT = process.env.PORT || 3000;                      // Hostinger gives the port
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const SNAPSHOT_FOLDER = path.join(DATA_DIR, "eod_data");    // frozen EOD files
const SETTINGS_FILE = path.join(DATA_DIR, "broker_settings.json");
const LEDGER_FILE = path.join(DATA_DIR, "paper_trades.json");
const AUTH_FILE = path.join(DATA_DIR, "auth.json");
const SNAP_DIR = path.join(DATA_DIR, "snaps");             // daily PNG pictures of the EOD page
fs.mkdirSync(SNAPSHOT_FOLDER, { recursive: true });
fs.mkdirSync(SNAP_DIR, { recursive: true });
// When DATA_DIR is a folder OUTSIDE the app (so updates never wipe your data), copy the frozen
// End of Day files that ship with the app into it once (existing files are never overwritten).
try {
  const bundled = path.join(__dirname, "data", "eod_data");
  if (path.resolve(bundled) !== path.resolve(SNAPSHOT_FOLDER) && fs.existsSync(bundled))
    for (const f of fs.readdirSync(bundled)) {
      const to = path.join(SNAPSHOT_FOLDER, f);
      if (!fs.existsSync(to)) fs.copyFileSync(path.join(bundled, f), to);
    }
} catch (e) { console.log("Could not copy bundled EOD files:", e.message); }

const DHAN_BASE = "https://api.dhan.co/v2";
const KITE_BASE = "https://api.kite.trade";
const UPSTOX_BASE = "https://api.upstox.com/v2";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readJSON = (f, dflt) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return dflt; } };
const writeJSON = (f, v) => fs.writeFileSync(f, JSON.stringify(v, null, 1));


// =====================================================================
// INDIAN TIME HELPERS (the server may run in another time zone)
// =====================================================================
function istNow() {
  const d = process.env.OC_TEST_NOW ? new Date(process.env.OC_TEST_NOW + "Z")   // testing only: a fixed IST time
                                     : new Date(Date.now() + 5.5 * 3600 * 1000);   // shift to IST, then read UTC fields
  const date = d.toISOString().slice(0, 10);
  const weekday = (d.getUTCDay() + 6) % 7;                   // Monday = 0 ... Sunday = 6
  const minutes = d.getUTCHours() * 60 + d.getUTCMinutes();
  const iso = d.toISOString().slice(0, 19);                  // "2026-12-06T14:31:41" (IST)
  const stamp = `${date} ${d.toISOString().slice(11, 16)} IST`;
  return { d, date, weekday, minutes, iso, stamp };
}
const addDays = (ymd, n) => { const t = new Date(ymd + "T00:00:00Z"); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
const weekdayOf = (ymd) => (new Date(ymd + "T00:00:00Z").getUTCDay() + 6) % 7;

const FREEZE_MIN = Number(FREEZE_TIME.split(":")[0]) * 60 + Number(FREEZE_TIME.split(":")[1]);
/** The most recent trading day whose EOD data can be frozen (its FREEZE_TIME has passed). Weekends skipped; holidays unknown. */
function lastTradingDay(now) {
  if (now.weekday < 5 && now.minutes >= FREEZE_MIN) return now.date;
  let d = addDays(now.date, -1);
  while (weekdayOf(d) >= 5) d = addDays(d, -1);
  return d;
}
const marketIsOpen = (now) => now.weekday < 5 && now.minutes >= 9 * 60 + 15 && now.minutes < 15 * 60 + 30;
/** Weekday 9:15 AM - 9 PM: today's official EOD is not final yet, so nothing is frozen in this window. */
const eodWindowClosed = (now) => now.weekday < 5 && now.minutes >= 9 * 60 + 15 && now.minutes < FREEZE_MIN;


// =====================================================================
// BROKER SETTINGS
// =====================================================================
const BROKERS = {            // code -> [name shown on page, data connection built?]
  dhan:    ["Dhan", true],
  zerodha: ["Zerodha (Kite Connect)", true],
  upstox:  ["Upstox", true],
  kotak:   ["Kotak Neo", false],
  sahi:    ["Sahi", false],
};
const BROKER_FIELDS = {      // [field key, label, secret?]
  dhan:    [["client_id", "Client ID", false], ["access_token", "Access Token", true]],
  zerodha: [["api_key", "API Key", false], ["api_secret", "API Secret", true]],
  upstox:  [["api_key", "API Key", false], ["api_secret", "API Secret", true]],
  kotak:   [["consumer_key", "Consumer Key", false], ["consumer_secret", "Consumer Secret", true],
            ["mobile", "Mobile number (+91...)", false], ["ucc", "Client code (UCC)", false], ["mpin", "MPIN", true]],
  sahi:    [["api_key", "API Key", false], ["api_secret", "API Secret", true]],
};
let SETTINGS = readJSON(SETTINGS_FILE, { broker: "dhan" });

const BROKER = () => SETTINGS.broker || "dhan";
/** true when no usable broker connection -> show saved / demo data */
function isDemo() {
  const b = BROKER(), s = SETTINGS[b] || {};
  if (b === "dhan") return !(s.client_id && s.access_token);
  if (b === "zerodha" || b === "upstox") return !(s.api_key && s.access_token && s.token_date === istNow().date);
  return true;                                                // Kotak / Sahi: not built yet
}
const saveSettings = () => writeJSON(SETTINGS_FILE, SETTINGS);

// WHERE THE DATA COMES FROM (changed on the Broker settings page)
//  End of Day: "nse"    = NSE official bhavcopy (default; broker official candles only if the NSE download is blocked)
//              "broker" = broker official candles only
//  Live:       "auto"   = broker first, NSE website as backup (default)
//              "broker" = broker only,   "nse" = NSE website only
const EOD_SOURCE = () => (SETTINGS.eod_source === "broker" ? "broker" : "nse");
const LIVE_SOURCE = () => (["broker", "nse"].includes(SETTINGS.live_source) ? SETTINGS.live_source : "auto");
const brokerName = () => BROKERS[BROKER()][0];
/** Can the End of Day data be fetched & frozen at all? (NSE needs no broker) */
const eodCanFetch = () => EOD_SOURCE() === "nse" || !isDemo();


// =====================================================================
// DHAN
// =====================================================================
async function dhanPost(p, body) {
  const s = SETTINGS.dhan || {};
  const r = await fetch(DHAN_BASE + p, {
    method: "POST",
    headers: { "access-token": s.access_token || "", "client-id": s.client_id || "",
               "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
  });
  const text = await r.text();
  if (r.status !== 200) throw new Error(`Dhan said ${r.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

/** Today's high / low / previous close for many contracts at once. */
async function dhanHighLow(ids) {
  if (!ids.length) return {};
  const data = await dhanPost("/marketfeed/ohlc", { NSE_FNO: ids.map(Number) });
  const out = {};
  for (const [sid, info] of Object.entries((data.data || {}).NSE_FNO || {})) {
    const o = info.ohlc || {};
    out[String(sid)] = { open: o.open, high: o.high, low: o.low, ltp: info.last_price, prev_close: o.close };
  }
  return out;
}

/** NSE OFFICIAL daily candle (close = exchange official close, same as TradingView). */
async function dhanOfficialEod(securityId, instrument, day) {
  try {
    const r = await dhanPost("/charts/historical", {
      securityId: String(securityId), exchangeSegment: "NSE_FNO", instrument, expiryCode: 0, oi: false,
      fromDate: day, toDate: addDays(day, 1) });
    if (r.close && r.close.length) return { open: r.open ? r.open.at(-1) : undefined, high: r.high.at(-1), low: r.low.at(-1), close: r.close.at(-1) };
  } catch (e) { console.log("Official close not available for", securityId, ":", e.message); }
  return {};
}

/** Index (NIFTY, INDIA VIX ...) value, today's open / high / low and YESTERDAY's close.
 *  officialDate = "YYYY-MM-DD": that day's official daily candle + the candle before it. */
const idxCache = new Map();
async function dhanIndexStats(secId, officialDate) {
  const day = officialDate || istNow().date;
  const key = secId + "|" + day + "|" + (officialDate ? "eod" : "live");
  const hit = idxCache.get(key);
  if (hit && (officialDate || Date.now() - hit.t < 60000)) return hit.v;
  const out = {};
  let candles = [];
  try {
    const r = await dhanPost("/charts/historical", { securityId: String(secId), exchangeSegment: "IDX_I", instrument: "INDEX",
      expiryCode: 0, oi: false, fromDate: addDays(day, -14), toDate: addDays(day, 1) });
    candles = (r.timestamp || []).map((t, i) => ({ date: new Date((t + 19800) * 1000).toISOString().slice(0, 10),
      open: r.open[i], high: r.high[i], low: r.low[i], close: r.close[i] }));
  } catch (e) { console.log("Index daily candles not available for", secId, ":", e.message); }
  const before = candles.filter((c) => c.date < day);
  if (before.length) out.prev_close = before.at(-1).close;
  const today = candles.find((c) => c.date === day);
  if (officialDate && today) Object.assign(out, { value: today.close, open: today.open, high: today.high, low: today.low });
  if (!officialDate || !today) {                               // live value from the quote
    try {
      const q = await dhanPost("/marketfeed/ohlc", { IDX_I: [Number(secId)] });
      const info = ((q.data || {}).IDX_I || {})[String(secId)] || {}, o = info.ohlc || {};
      Object.assign(out, { value: info.last_price, open: o.open, high: o.high, low: o.low });
    } catch (e) { console.log("Index quote not available for", secId, ":", e.message); }
  }
  idxCache.set(key, { t: Date.now(), v: out });
  return out;
}

function pickNear(strikes, spot) {
  strikes = [...strikes].sort((a, b) => a - b);
  if (!strikes.length) return [];
  let i = 0;
  strikes.forEach((k, j) => { if (Math.abs(k - spot) < Math.abs(strikes[i] - spot)) i = j; });
  return strikes.slice(Math.max(0, i - STRIKES_EACH_SIDE), i + STRIKES_EACH_SIDE + 1);
}

async function dhanChain(index, expiry, officialDate) {
  const data = (await dhanPost("/optionchain", { UnderlyingScrip: INDICES[index], UnderlyingSeg: "IDX_I", Expiry: expiry })).data;
  const spot = data.last_price || 0, raw = data.oc || {};
  const keyOf = {}; Object.keys(raw).forEach((k) => (keyOf[parseFloat(k)] = k));
  const strikes = pickNear(Object.keys(keyOf).map(Number), spot);

  const ids = [];
  strikes.forEach((k) => ["ce", "pe"].forEach((s) => { const id = (raw[keyOf[k]][s] || {}).security_id; if (id) ids.push(String(id)); }));
  let hl = {};
  try { hl = await dhanHighLow(ids); } catch (e) { console.log("Could not fetch high/low:", e.message); }

  const side = (opt) => {
    opt = opt || {}; const x = hl[String(opt.security_id || "")] || {};
    return { prev_close: x.prev_close ?? opt.previous_close_price, open: x.open, high: x.high, low: x.low, close: opt.last_price,
             volume: perLot(opt.volume, index), oi: perLot(opt.oi, index) };
  };
  const rows = strikes.map((k) => ({ strike: k, ce: side(raw[keyOf[k]].ce), pe: side(raw[keyOf[k]].pe) }));

  if (officialDate) {                      // switch to NSE official closes (about 4 requests / second)
    for (let i = 0; i < strikes.length; i++) {
      for (const s of ["ce", "pe"]) {
        const id = (raw[keyOf[strikes[i]]][s] || {}).security_id;
        if (!id) continue;
        const eod = await dhanOfficialEod(id, "OPTIDX", officialDate);
        if (eod.close != null) { rows[i][s].ltp = rows[i][s].close; Object.assign(rows[i][s], eod); }
        await sleep(250);
      }
    }
  }
  const out = { spot, rows, close_type: officialDate ? "official" : "ltp" };

  // index + INDIA VIX: value, today's open, yesterday's close
  const sp = await dhanIndexStats(INDICES[index], officialDate);
  if (sp.value != null) out.spot = sp.value;
  Object.assign(out, { spot_open: sp.open, spot_high: sp.high, spot_low: sp.low, spot_prev_close: sp.prev_close });
  const vx = await dhanIndexStats(VIX_DHAN_ID, officialDate);
  Object.assign(out, { vix: vx.value, vix_open: vx.open, vix_high: vx.high, vix_low: vx.low, vix_prev_close: vx.prev_close });

  const fid = FUTURES_SECURITY_ID[index];
  if (fid) {
    try {
      const f = await dhanPost("/marketfeed/ohlc", { NSE_FNO: [fid] });
      const info = ((f.data || {}).NSE_FNO || {})[String(fid)] || {}, fo = info.ohlc || {};
      Object.assign(out, { future: info.last_price, future_open: fo.open, future_high: fo.high, future_low: fo.low,
                           future_prev_close: fo.close, future_expiry: FUTURES_EXPIRY[index] });
      if (officialDate) {
        const eod = await dhanOfficialEod(fid, "FUTIDX", officialDate);
        if (eod.close != null) Object.assign(out, { future_ltp: out.future, future: eod.close, future_open: eod.open ?? out.future_open, future_high: eod.high, future_low: eod.low });
      }
    } catch (e) { console.log("Could not fetch futures price:", e.message); }
  }
  return out;
}


// =====================================================================
// ZERODHA (Kite Connect)
// =====================================================================
const ZERODHA_INDEX = { NIFTY: "NSE:NIFTY 50", BANKNIFTY: "NSE:NIFTY BANK", FINNIFTY: "NSE:NIFTY FIN SERVICE", MIDCPNIFTY: "NSE:NIFTY MID SELECT" };

async function kiteGet(p, params = [], raw = false) {
  const z = SETTINGS.zerodha || {};
  const qs = params.length ? "?" + new URLSearchParams(params).toString() : "";
  const r = await fetch(KITE_BASE + p + qs, {
    headers: { "X-Kite-Version": "3", Authorization: `token ${z.api_key}:${z.access_token}` }, signal: AbortSignal.timeout(30000) });
  const text = await r.text();
  if (r.status !== 200) throw new Error(`Zerodha said ${r.status}: ${text.slice(0, 300)}`);
  return raw ? text : JSON.parse(text).data;
}

function parseCSV(text) {                  // small CSV reader (handles quoted fields)
  const lines = text.trim().split(/\r?\n/), split = (line) => {
    const out = []; let cur = "", q = false;
    for (const ch of line) {
      if (ch === '"') q = !q; else if (ch === "," && !q) { out.push(cur); cur = ""; } else cur += ch;
    }
    out.push(cur); return out;
  };
  const head = split(lines[0]);
  return lines.slice(1).map((l) => { const v = split(l), o = {}; head.forEach((h, i) => (o[h] = v[i])); return o; });
}

let kiteCache = { date: null, rows: [] };
async function kiteInstruments() {         // all NFO contracts, downloaded once a day
  const today = istNow().date;
  if (kiteCache.date !== today) kiteCache = { date: today, rows: parseCSV(await kiteGet("/instruments/NFO", [], true)) };
  return kiteCache.rows;
}
async function kiteQuote(keys) {
  const out = {};
  for (let i = 0; i < keys.length; i += 500) Object.assign(out, await kiteGet("/quote", keys.slice(i, i + 500).map((k) => ["i", k])));
  return out;
}
async function kiteEod(token, day) {
  try {
    const c = (await kiteGet(`/instruments/historical/${token}/day`, [["from", `${day} 00:00:00`], ["to", `${day} 23:59:59`]])).candles;
    if (c && c.length) return { open: c.at(-1)[1], high: c.at(-1)[2], low: c.at(-1)[3], close: c.at(-1)[4] };
  } catch (e) { console.log("Zerodha daily candle not available:", e.message); }
  return {};
}
async function zerodhaExpiries(index) {
  const today = istNow().date;
  return [...new Set((await kiteInstruments()).filter((r) => r.name === index && ["CE", "PE"].includes(r.instrument_type) && r.expiry >= today).map((r) => r.expiry))].sort();
}
async function zerodhaChain(index, expiry, officialDate) {
  const key = ZERODHA_INDEX[index];
  const spot = (await kiteGet("/quote/ltp", [["i", key]]))[key].last_price;
  const ins = await kiteInstruments(), by = {};
  ins.filter((r) => r.name === index && r.expiry === expiry && ["CE", "PE"].includes(r.instrument_type))
     .forEach((r) => { (by[parseFloat(r.strike)] ||= {})[r.instrument_type] = r; });
  const strikes = pickNear(Object.keys(by).map(Number), spot);
  const keys = []; strikes.forEach((k) => ["CE", "PE"].forEach((t) => by[k][t] && keys.push("NFO:" + by[k][t].tradingsymbol)));
  const q = await kiteQuote(keys);

  const side = async (k, t) => {
    const r = by[k][t]; if (!r) return {};
    const d = q["NFO:" + r.tradingsymbol] || {}, o = d.ohlc || {};
    const res = { prev_close: o.close, open: o.open, high: o.high, low: o.low, close: d.last_price, volume: perLot(d.volume, index), oi: perLot(d.oi, index) };
    if (officialDate) {
      const eod = await kiteEod(r.instrument_token, officialDate);
      if (eod.close != null) { res.ltp = res.close; Object.assign(res, eod); }
      await sleep(350);                     // Zerodha: max 3 history calls / second
    }
    return res;
  };
  const rows = [];
  for (const k of strikes) rows.push({ strike: k, ce: await side(k, "CE"), pe: await side(k, "PE") });
  const out = { spot, rows, close_type: officialDate ? "official" : "ltp" };
  // index + INDIA VIX (Kite quote: ohlc.close = yesterday's close)
  try {
    const iq = await kiteQuote([key, "NSE:INDIA VIX"]), a = iq[key] || {}, v = iq["NSE:INDIA VIX"] || {};
    Object.assign(out, { spot_open: (a.ohlc || {}).open, spot_prev_close: (a.ohlc || {}).close,
      vix: v.last_price, vix_open: (v.ohlc || {}).open, vix_prev_close: (v.ohlc || {}).close });
  } catch (e) { console.log("Zerodha index / VIX quote failed:", e.message); }

  const futs = ins.filter((r) => r.name === index && r.instrument_type === "FUT" && r.expiry >= istNow().date).sort((a, b) => a.expiry.localeCompare(b.expiry));
  if (futs.length) {
    const f = futs[0], d = (await kiteQuote(["NFO:" + f.tradingsymbol]))["NFO:" + f.tradingsymbol] || {};
    Object.assign(out, { future: d.last_price, future_open: (d.ohlc || {}).open, future_prev_close: (d.ohlc || {}).close, future_expiry: f.expiry });
    if (officialDate) { const eod = await kiteEod(f.instrument_token, officialDate); if (eod.close != null) Object.assign(out, { future_ltp: out.future, future: eod.close }); }
  }
  return out;
}


// =====================================================================
// UPSTOX
// =====================================================================
const UPSTOX_INDEX = { NIFTY: "NSE_INDEX|Nifty 50", BANKNIFTY: "NSE_INDEX|Nifty Bank", FINNIFTY: "NSE_INDEX|Nifty Fin Service", MIDCPNIFTY: "NSE_INDEX|NIFTY MID SELECT" };

async function upstoxGet(p, params = {}) {
  const u = SETTINGS.upstox || {};
  const qs = Object.keys(params).length ? "?" + new URLSearchParams(params).toString() : "";
  const r = await fetch(UPSTOX_BASE + p + qs, { headers: { Accept: "application/json", Authorization: `Bearer ${u.access_token}` }, signal: AbortSignal.timeout(30000) });
  const text = await r.text();
  if (r.status !== 200) throw new Error(`Upstox said ${r.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text).data;
}
async function upstoxExpiries(index) {
  const today = istNow().date;
  const rows = await upstoxGet("/option/contract", { instrument_key: UPSTOX_INDEX[index] });
  return [...new Set(rows.filter((r) => (r.expiry || "") >= today).map((r) => r.expiry))].sort();
}
async function upstoxEod(key, day) {
  try {
    const c = (await upstoxGet(`/historical-candle/${encodeURIComponent(key)}/day/${day}/${day}`)).candles;
    if (c && c.length) return { open: c[0][1], high: c[0][2], low: c[0][3], close: c[0][4] };
  } catch (e) { console.log("Upstox daily candle not available:", e.message); }
  return {};
}
async function upstoxChain(index, expiry, officialDate) {
  const data = await upstoxGet("/option/chain", { instrument_key: UPSTOX_INDEX[index], expiry_date: expiry });
  if (!data || !data.length) return { spot: 0, rows: [] };
  const spot = data[0].underlying_spot_price || 0, by = {};
  data.forEach((r) => (by[parseFloat(r.strike_price)] = r));
  const strikes = pickNear(Object.keys(by).map(Number), spot);

  const keys = []; strikes.forEach((k) => ["call_options", "put_options"].forEach((s) => by[k][s] && keys.push(by[k][s].instrument_key)));
  const ohlc = {};
  for (let i = 0; i < keys.length; i += 500) {
    const d = await upstoxGet("/market-quote/ohlc", { instrument_key: keys.slice(i, i + 500).join(","), interval: "1d" });
    Object.values(d).forEach((v) => (ohlc[v.instrument_token] = v));
  }
  const side = async (k, s) => {
    const o = by[k][s]; if (!o) return {};
    const md = o.market_data || {}, q = (ohlc[o.instrument_key] || {}).ohlc || {};
    const res = { prev_close: md.close_price, open: q.open, high: q.high, low: q.low, close: md.ltp, volume: perLot(md.volume, index), oi: perLot(md.oi, index) };
    if (officialDate) {
      const eod = await upstoxEod(o.instrument_key, officialDate);
      if (eod.close != null) { res.ltp = res.close; Object.assign(res, eod); }
      await sleep(250);
    }
    return res;
  };
  const rows = [];
  for (const k of strikes) rows.push({ strike: k, ce: await side(k, "call_options"), pe: await side(k, "put_options") });
  const out = { spot, rows, close_type: officialDate ? "official" : "ltp" };   // (Upstox: futures price not fetched yet)
  // index + INDIA VIX: yesterday's close = last price - net change
  try {
    const vk = "NSE_INDEX|India VIX", q = await upstoxGet("/market-quote/quotes", { instrument_key: `${UPSTOX_INDEX[index]},${vk}` });
    const find = (k) => Object.values(q).find((v) => v.instrument_token === k) || {};
    const a = find(UPSTOX_INDEX[index]), v = find(vk);
    const pc = (x) => (x.last_price != null && x.net_change != null ? x.last_price - x.net_change : undefined);
    Object.assign(out, { spot_open: (a.ohlc || {}).open, spot_prev_close: pc(a), vix: v.last_price, vix_open: (v.ohlc || {}).open, vix_prev_close: pc(v) });
  } catch (e) { console.log("Upstox index / VIX quote failed:", e.message); }
  return out;
}


// =====================================================================
// NSE OFFICIAL DATA (no broker needed)
//  * End of Day: NSE's official F&O bhavcopy (daily ZIP file) + index closing file.
//  * Live backup: NSE website (used when the broker is not connected or fails).
// =====================================================================
// Index names exactly as NSE writes them (closing file / live index list)
const NSE_INDEX_NAME = { NIFTY: "Nifty 50", BANKNIFTY: "Nifty Bank", FINNIFTY: "Nifty Financial Services", MIDCPNIFTY: "Nifty Midcap Select" };
const NSE_CACHE = path.join(DATA_DIR, "nse_cache");          // downloaded NSE files (small, re-usable after a restart)
fs.mkdirSync(NSE_CACHE, { recursive: true });
const NSE_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const ymdCompact = (d) => d.replace(/-/g, "");                                   // 2026-12-09 -> 20261209
const dmyCompact = (d) => d.slice(8, 10) + d.slice(5, 7) + d.slice(0, 4);        // 2026-12-09 -> 09122026
const MON = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
const nseDate = (d) => `${d.slice(8, 10)}-${MON[Number(d.slice(5, 7)) - 1]}-${d.slice(0, 4)}`;   // 2026-12-09 -> 09-Dec-2026
const fromNseDate = (s) => {                                                     // "09-Dec-2026" / "09-DEC-2026" -> 2026-12-09
  const m = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/.exec(String(s || "").trim());
  if (!m) return null;
  const mi = MON.findIndex((x) => x.toLowerCase() === m[2].toLowerCase());
  return mi < 0 ? null : `${m[3]}-${String(mi + 1).padStart(2, "0")}-${m[1].padStart(2, "0")}`;
};
const num = (v) => { const n = parseFloat(String(v ?? "").replace(/,/g, "")); return Number.isFinite(n) ? n : null; };
const pos = (v) => { const n = num(v); return n ? n : null; };                   // 0 / blank -> no value

/** File not on NSE (holiday, or not published yet). */
class NseMissing extends Error {}

// NSE's website wants a browser-like visit first (cookies) before its data addresses answer.
let nseJar = { v: "", t: 0 };
async function nseCookies(force = false) {
  if (!force && nseJar.v && Date.now() - nseJar.t < 4 * 60 * 1000) return nseJar.v;
  const r = await fetch("https://www.nseindia.com/option-chain", {
    headers: { "User-Agent": NSE_UA, Accept: "text/html,application/xhtml+xml", "Accept-Language": "en-US,en;q=0.9" },
    signal: AbortSignal.timeout(8000) });
  const list = typeof r.headers.getSetCookie === "function" ? r.headers.getSetCookie() : [r.headers.get("set-cookie") || ""];
  nseJar = { v: list.map((c) => c.split(";")[0]).filter(Boolean).join("; "), t: Date.now() };
  return nseJar.v;
}

// If NSE refuses this server, stop asking it for a while (pages must never hang waiting for NSE)
const nseDown = { until: 0, why: "" };
const NSE_PAUSE_MIN = 10;
/** Download from NSE. json=true for website data, otherwise raw bytes (files). */
async function nseGet(url, json = false) {
  if (Date.now() < nseDown.until) throw new Error(`NSE skipped for now (${nseDown.why})`);
  try { return await nseGetOnce(url, json); }
  catch (e) {
    if (!(e instanceof NseMissing)) Object.assign(nseDown, { until: Date.now() + NSE_PAUSE_MIN * 60000, why: String(e.message).slice(0, 80) });
    throw e;
  }
}
async function nseGetOnce(url, json) {
  const headers = { "User-Agent": NSE_UA, Accept: json ? "application/json, text/plain, */*" : "*/*",
                    "Accept-Language": "en-US,en;q=0.9", Referer: "https://www.nseindia.com/" };
  for (let attempt = 0; attempt < 2; attempt++) {
    if (json || attempt > 0) headers.Cookie = await nseCookies(attempt > 0);
    let r;
    try { r = await fetch(url, { headers, signal: AbortSignal.timeout(json ? 10000 : 25000) }); }
    catch (e) { throw new Error(`NSE not reachable (${e.message})`); }
    if (r.status === 404) throw new NseMissing(`NSE has no file at ${url.split("/").pop()} yet (holiday or not published)`);
    if (r.status === 200) {
      if (!json) return Buffer.from(await r.arrayBuffer());
      const text = await r.text();
      try { const j = JSON.parse(text); if (j && Object.keys(j).length) return j; } catch {}
      // empty answer = cookies refused -> try again with fresh cookies
    } else if (attempt === 1 || ![401, 403].includes(r.status)) throw new Error(`NSE said ${r.status} (it may be blocking this server)`);
    await sleep(800);
  }
  throw new Error("NSE gave an empty answer (it may be blocking this server)");
}

/** Take the first file out of a ZIP (NSE zips hold one CSV). */
function unzipFirst(buf) {
  if (buf.readUInt32LE(0) !== 0x04034b50) return buf;                      // not zipped
  let e = buf.length - 22;
  while (e >= 0 && buf.readUInt32LE(e) !== 0x06054b50) e--;                 // "end of zip" record
  if (e < 0) throw new Error("Broken ZIP from NSE");
  const cd = buf.readUInt32LE(e + 16);                                      // first file's directory entry
  const method = buf.readUInt16LE(cd + 10), csize = buf.readUInt32LE(cd + 20), lho = buf.readUInt32LE(cd + 42);
  const start = lho + 30 + buf.readUInt16LE(lho + 26) + buf.readUInt16LE(lho + 28);
  const data = buf.subarray(start, start + csize);
  return method === 0 ? data : zlib.inflateRawSync(data);
}

/** The day's OFFICIAL F&O bhavcopy, reduced to our indices:
 *  { trade_date, opts: {NIFTY: {"2026-12-15": {"25800": {ce:{...}, pe:{...}}}}}, futs: {NIFTY: [{expiry, open, high, low, close, prev_close}]}, und: {NIFTY: 25812.4} } */
const bhavMem = new Map();
async function nseBhavcopy(day) {
  if (bhavMem.has(day)) return bhavMem.get(day);
  const cacheFile = path.join(NSE_CACHE, `fo_${day}.json`);
  let out = readJSON(cacheFile, null);
  if (out && !out.v2) out = null;                         // cache from before volume / OI were kept -> download again
  if (!out) {
    const url = `https://nsearchives.nseindia.com/content/fo/BhavCopy_NSE_FO_0_0_0_${ymdCompact(day)}_F_0000.csv.zip`;
    const rows = parseCSV(unzipFirst(await nseGet(url)).toString("utf8"));
    if (!rows.length || !("ClsPric" in rows[0])) throw new Error("NSE bhavcopy format not recognised");
    out = { trade_date: day, opts: {}, futs: {}, und: {}, v2: true };
    for (const r of rows) {
      const sym = (r.TckrSymb || "").trim();
      if (!INDICES[sym]) continue;                                          // only our indices
      if (r.TradDt && r.TradDt.trim() !== day) continue;                    // wrong day = not trusted
      const expiry = (r.FininstrmActlXpryDt || r.XpryDt || "").trim();
      const px = { open: pos(r.OpnPric), high: pos(r.HghPric), low: pos(r.LwPric), close: num(r.ClsPric),
                   ltp: pos(r.LastPric), prev_close: num(r.PrvsClsgPric), settle: num(r.SttlmPric),
                   volume: num(r.TtlTradgVol),                                          // already in contracts
                   oi: num(r.OpnIntrst) != null ? Math.round(num(r.OpnIntrst) / (num(r.NewBrdLotQty) || LOT_SIZES[sym] || 1)) : null };   // quantity -> contracts
      if (r.FinInstrmTp === "IDO") {
        const k = String(num(r.StrkPric)), side = r.OptnTp === "CE" ? "ce" : "pe";
        (((out.opts[sym] ||= {})[expiry] ||= {})[k] ||= {})[side] = px;
        if (num(r.UndrlygPric)) out.und[sym] = num(r.UndrlygPric);
      } else if (r.FinInstrmTp === "IDF") (out.futs[sym] ||= []).push({ expiry, ...px });
    }
    if (!Object.keys(out.opts).length) throw new Error("NSE bhavcopy has no index options for " + day);
    writeJSON(cacheFile, out);
  }
  bhavMem.set(day, out);
  if (bhavMem.size > 5) bhavMem.delete(bhavMem.keys().next().value);
  return out;
}

/** The day's official index closes (Nifty 50, India VIX ...): { "nifty 50": {open, high, low, close, prev_close}, ... } */
async function nseIndexCloses(day) {
  const cacheFile = path.join(NSE_CACHE, `ind_${day}.json`);
  const hit = readJSON(cacheFile, null);
  if (hit) return hit;
  const rows = parseCSV((await nseGet(`https://nsearchives.nseindia.com/content/indices/ind_close_all_${dmyCompact(day)}.csv`)).toString("utf8"));
  const out = {};
  for (const r of rows) {
    const name = (r["Index Name"] || "").trim().toLowerCase();
    const close = num(r["Closing Index Value"]), chg = num(r["Points Change"]);
    if (!name || close == null) continue;
    out[name] = { open: num(r["Open Index Value"]), high: num(r["High Index Value"]), low: num(r["Low Index Value"]),
                  close, prev_close: chg != null ? Math.round((close - chg) * 100) / 100 : null };
  }
  if (!Object.keys(out).length) throw new Error("NSE index closing file is empty");
  writeJSON(cacheFile, out);
  return out;
}

/** Expiries in the day's bhavcopy (for freezing ALL expiries). */
async function nseEodExpiries(index, day) {
  const b = await nseBhavcopy(day);
  return Object.keys(b.opts[index] || {}).filter((e) => e >= day).sort();
}

/** END OF DAY option chain from NSE's official files (same shape as the broker chains). */
async function nseEodChain(index, expiry, day) {
  const b = await nseBhavcopy(day);
  const chain = (b.opts[index] || {})[expiry];
  if (!chain) throw new NseMissing(`NSE bhavcopy of ${day} has no ${index} expiry ${expiry}`);
  let ix = {};
  try { ix = await nseIndexCloses(day); } catch (e) { console.log("NSE index closing file:", e.message); }
  const sp = ix[NSE_INDEX_NAME[index].toLowerCase()] || {}, vx = ix["india vix"] || {};
  const spot = sp.close ?? b.und[index];
  const strikes = pickNear(Object.keys(chain).map(Number), spot);
  const empty = { prev_close: null, open: null, high: null, low: null, close: null };
  const rows = strikes.map((k) => ({ strike: k, ce: chain[String(k)].ce || { ...empty }, pe: chain[String(k)].pe || { ...empty } }));
  const out = { spot, rows, close_type: "official", source: "NSE official bhavcopy",
    spot_open: sp.open, spot_high: sp.high, spot_low: sp.low, spot_prev_close: sp.prev_close,
    vix: vx.close, vix_open: vx.open, vix_high: vx.high, vix_low: vx.low, vix_prev_close: vx.prev_close };
  const fut = (b.futs[index] || []).filter((f) => f.expiry >= day).sort((a, c) => a.expiry.localeCompare(c.expiry))[0];
  if (fut) Object.assign(out, { future: fut.close, future_open: fut.open, future_high: fut.high, future_low: fut.low,
                                future_prev_close: fut.prev_close, future_ltp: fut.ltp, future_expiry: fut.expiry });
  return out;
}

// ---- NSE website: LIVE backup ----
/** Every live contract of an index (options + futures) from NSE's derivatives quote page. */
const nseLiveMem = new Map();
async function nseLiveContracts(index) {
  const hit = nseLiveMem.get(index);
  if (hit && Date.now() - hit.t < 15000) return hit.v;             // one NSE call per 15 s per index is plenty
  const v = await nseLiveContractsFetch(index);
  nseLiveMem.set(index, { t: Date.now(), v });
  return v;
}
async function nseLiveContractsFetch(index) {
  const j = await nseGet(`https://www.nseindia.com/api/quote-derivative?symbol=${encodeURIComponent(index)}`, true);
  const list = (j.stocks || []).map((s) => ({ ...(s.metadata || {}),
    _oi: num(((s.marketDeptOrderBook || {}).tradeInfo || {}).openInterest) }));
  if (!list.length) throw new Error("NSE live quote was empty");
  return { list, underlying: num(j.underlyingValue) };
}
/** Live index values (NIFTY 50, INDIA VIX ...) from NSE. */
async function nseLiveIndices() {
  const j = await nseGet("https://www.nseindia.com/api/allIndices", true), out = {};
  for (const r of j.data || []) out[String(r.index || r.indexSymbol || "").trim().toLowerCase()] =
    { value: num(r.last), open: num(r.open), high: num(r.high), low: num(r.low), prev_close: num(r.previousClose) };
  return out;
}
async function nseLiveExpiries(index) {
  const { list } = await nseLiveContracts(index);
  return [...new Set(list.filter((m) => /option/i.test(m.instrumentType || "")).map((m) => fromNseDate(m.expiryDate)).filter(Boolean))].sort();
}
async function nseLiveChain(index, expiry) {
  const { list, underlying } = await nseLiveContracts(index);
  const px = (m) => ({ prev_close: num(m.prevClose), open: pos(m.openPrice), high: pos(m.highPrice), low: pos(m.lowPrice),
                       close: pos(m.lastPrice),                      // 0 = not traded -> blank
                       volume: num(m.numberOfContractsTraded), oi: m._oi });
  const chain = {};
  for (const m of list) {
    if (!/option/i.test(m.instrumentType || "") || fromNseDate(m.expiryDate) !== expiry) continue;
    const k = num(m.strikePrice), side = /^c/i.test(m.optionType || "") ? "ce" : "pe";
    (chain[k] ||= {})[side] = px(m);
  }
  if (!Object.keys(chain).length) throw new Error(`NSE has no live ${index} contracts for ${expiry}`);
  let ix = {};
  try { ix = await nseLiveIndices(); } catch (e) { console.log("NSE live index values:", e.message); }
  const sp = ix[NSE_INDEX_NAME[index].toLowerCase()] || {}, vx = ix["india vix"] || {};
  const spot = sp.value ?? underlying;
  const empty = { prev_close: null, open: null, high: null, low: null, close: null };
  const rows = pickNear(Object.keys(chain).map(Number), spot).map((k) => ({ strike: k, ce: chain[k].ce || { ...empty }, pe: chain[k].pe || { ...empty } }));
  const out = { spot, rows, close_type: "ltp", source: "NSE website (backup)",
    spot_open: sp.open, spot_high: sp.high, spot_low: sp.low, spot_prev_close: sp.prev_close,
    vix: vx.value, vix_open: vx.open, vix_high: vx.high, vix_low: vx.low, vix_prev_close: vx.prev_close };
  const fut = list.filter((m) => /future/i.test(m.instrumentType || "")).map((m) => ({ m, e: fromNseDate(m.expiryDate) }))
    .filter((x) => x.e).sort((a, b) => a.e.localeCompare(b.e))[0];
  if (fut) Object.assign(out, { future: num(fut.m.lastPrice), future_open: pos(fut.m.openPrice), future_high: pos(fut.m.highPrice),
                                future_low: pos(fut.m.lowPrice), future_prev_close: num(fut.m.prevClose), future_expiry: fut.e });
  return out;
}


// =====================================================================
// CHART TAB: candles (OHLC) for an index / INDIA VIX
//  broker API first (Dhan / Zerodha / Upstox), NSE website as backup (today only)
// =====================================================================
const CHART_SYMBOLS = { NIFTY: "NIFTY 50", BANKNIFTY: "NIFTY BANK", FINNIFTY: "NIFTY FIN SERVICE", MIDCPNIFTY: "NIFTY MID SELECT", INDIAVIX: "INDIA VIX" };
const KITE_TOKENS = { NIFTY: 256265, BANKNIFTY: 260105, FINNIFTY: 257801, MIDCPNIFTY: 288009, INDIAVIX: 264969 };
const UPSTOX_KEYS = { ...UPSTOX_INDEX, INDIAVIX: "NSE_INDEX|India VIX" };
const DHAN_IDS = { ...INDICES, INDIAVIX: VIX_DHAN_ID };
const NSE_CHART_NAME = { NIFTY: "NIFTY 50", BANKNIFTY: "NIFTY BANK", FINNIFTY: "NIFTY FINANCIAL SERVICES", MIDCPNIFTY: "NIFTY MIDCAP SELECT", INDIAVIX: "INDIA VIX" };
const CHART_INTERVALS = [1, 2, 3, 5, 10, 15, 20, 25, 30, 45, 60, 75, 120, 125, 180, 240, 375, 1440];   // minutes (375 = whole session, 1440 = daily)
/** Any whole number of minutes from 1 to 375, or 1440 (daily), is allowed (custom timeframe). */
const okInterval = (iv) => Number.isInteger(iv) && ((iv >= 1 && iv <= 375) || iv === 1440);
const DAYS_BACK = (iv) => (iv === 1440 ? 400 : iv >= 120 ? 85 : iv >= 30 ? 45 : iv >= 5 ? 12 : 5);   // enough history for ATR / SuperTrend

/** Join small candles into bigger ones (buckets start at 9:15 AM IST, like the exchange). */
function groupCandles(c, iv) {
  if (iv === 1440) return c;
  const out = [];
  for (const k of c) {
    const ist = k.time + 19800, dayStart = ist - (ist % 86400), mins = Math.floor((ist - dayStart) / 60) - 555;  // 555 = 9:15
    const t = dayStart - 19800 + (555 + Math.floor(Math.max(mins, 0) / iv) * iv) * 60;
    const last = out.at(-1);
    if (last && last.time === t) { last.high = Math.max(last.high, k.high); last.low = Math.min(last.low, k.low); last.close = k.close; last.volume += k.volume || 0; }
    else out.push({ time: t, open: k.open, high: k.high, low: k.low, close: k.close, volume: k.volume || 0 });
  }
  return out;
}
const tsIST = (d) => Math.floor(Date.parse(d.length <= 10 ? d + "T00:00:00+05:30" : d.replace(" ", "T") + "+05:30") / 1000);

async function dhanCandles(sym, iv, from, to, inst = null) {
  const secId = String(inst ? inst.id : DHAN_IDS[sym]), seg = inst ? "NSE_FNO" : "IDX_I", ins = inst ? "OPTIDX" : "INDEX";
  let r;
  if (iv === 1440) r = await dhanPost("/charts/historical", { securityId: secId, exchangeSegment: seg, instrument: ins, expiryCode: 0, oi: false, fromDate: from, toDate: addDays(to, 1) });
  else {
    const base = [60, 25, 15, 5, 1].find((b) => iv % b === 0 && b <= iv) || 1;
    r = await dhanPost("/charts/intraday", { securityId: secId, exchangeSegment: seg, instrument: ins, interval: String(base), oi: false,
      fromDate: `${from} 09:15:00`, toDate: `${to} 15:30:00` });
  }
  return (r.timestamp || []).map((t, i) => ({ time: iv === 1440 ? tsIST(new Date((t + 19800) * 1000).toISOString().slice(0, 10)) : t,
    open: r.open[i], high: r.high[i], low: r.low[i], close: r.close[i], volume: (r.volume || [])[i] || 0 }));
}
async function kiteCandles(sym, iv, from, to, inst = null) {
  const names = { 1: "minute", 3: "3minute", 5: "5minute", 15: "15minute", 30: "30minute", 60: "60minute", 1440: "day" };
  const base = iv === 1440 ? 1440 : [60, 30, 15, 5, 3, 1].find((b) => iv % b === 0), name = names[base];   // bigger frames are joined later
  const c = (await kiteGet(`/instruments/historical/${inst ? inst.id : KITE_TOKENS[sym]}/${name}`, [["from", `${from} 09:00:00`], ["to", `${to} 23:59:59`]])).candles || [];
  return c.map((k) => ({ time: Math.floor(Date.parse(k[0]) / 1000), open: k[1], high: k[2], low: k[3], close: k[4], volume: k[5] || 0 }));
}
async function upstoxCandles(sym, iv, from, to, inst = null) {
  const key = encodeURIComponent(inst ? inst.id : UPSTOX_KEYS[sym]);
  const conv = (c) => (c || []).map((k) => ({ time: Math.floor(Date.parse(k[0]) / 1000), open: k[1], high: k[2], low: k[3], close: k[4], volume: k[5] || 0 })).reverse();
  if (iv === 1440) return conv((await upstoxGet(`/historical-candle/${key}/day/${to}/${from}`)).candles);
  const unit = iv % 30 === 0 ? "30minute" : "1minute";
  const past = conv((await upstoxGet(`/historical-candle/${key}/${unit}/${addDays(to, -1)}/${from}`)).candles);
  let today = [];
  try { today = conv((await upstoxGet(`/historical-candle/intraday/${key}/${unit}`)).candles); } catch (e) { console.log("Upstox intraday:", e.message); }
  return [...past, ...today];
}
/** NSE backup: today's intraday price points -> candles. */
async function nseCandles(sym, nseId = null) {
  const j = await nseGet(nseId ? `https://www.nseindia.com/api/chart-databyindex?index=${encodeURIComponent(nseId)}`
                               : `https://www.nseindia.com/api/chart-databyindex?index=${encodeURIComponent(NSE_CHART_NAME[sym])}&indices=true`, true);
  const pts = j.grapthData || j.graphData || [];
  if (!pts.length) throw new Error("NSE chart data was empty");
  // NSE stamps these as IST clock time written as UTC -> shift back to real time
  return pts.map((p) => ({ time: Math.floor(p[0] / 1000) - 19800, open: p[1], high: p[1], low: p[1], close: p[1], volume: 0 }))
    .sort((a, b) => a.time - b.time);
}

const candleMem = new Map();
async function getCandles(sym, iv) {
  if (!CHART_SYMBOLS[sym]) throw new Error("Unknown symbol");
  if (!okInterval(iv)) throw new Error("Timeframe must be 1 to 375 minutes, or daily");
  const key = sym + "|" + iv, hit = candleMem.get(key);
  if (hit && Date.now() - hit.t < 5000) return hit.v;
  const to = istNow().date, from = addDays(to, -DAYS_BACK(iv)), problems = [], ls = LIVE_SOURCE();
  let raw = null, source = "";
  if (ls !== "nse" && !isDemo()) {
    try {
      const b = BROKER();
      raw = b === "zerodha" ? await kiteCandles(sym, iv, from, to) : b === "upstox" ? await upstoxCandles(sym, iv, from, to) : await dhanCandles(sym, iv, from, to);
      source = brokerName() + " API";
    } catch (e) { problems.push(`${brokerName()}: ${String(e.message).slice(0, 120)}`); raw = null; }
  } else if (ls !== "nse") problems.push(`${brokerName()} not connected`);
  if ((!raw || !raw.length) && ls !== "broker" && iv !== 1440) {
    try { raw = await nseCandles(sym); source = "NSE website (backup, today only)"; }
    catch (e) { problems.push(`NSE website: ${String(e.message).slice(0, 120)}`); }
  }
  if (!raw || !raw.length) return { candles: [], source: "", note: "No candle data - " + problems.join("  |  ") };
  const seen = new Set(), clean = raw.filter((k) => k.time && k.open != null && !seen.has(k.time) && seen.add(k.time)).sort((a, b) => a.time - b.time);
  const v = { candles: groupCandles(clean, iv), source, note: problems.length ? "Backup in use (" + problems.join("; ") + ")" : "" };
  candleMem.set(key, { t: Date.now(), v });
  return v;
}


// =====================================================================
// OPTION CHARTS TAB: triangle CALL + PUT candles
//  Each day: COMMON ATM (K) from the PREVIOUS day's official closes, then
//  Triangle  -> common = (Call + Put) / 2 rounded UP to the strike gap
//  Wide range-> common = (Call + Put) rounded to the NEAREST strike gap,  ATM -> common = 0
//  CALL candles = strike K - common,  PUT candles = strike K + common
// =====================================================================
const contractMem = new Map();
/** Broker id of one option contract (Dhan security id / Zerodha token / Upstox key). */
async function optionContract(index, expiry, strike, type) {
  const b = BROKER(), key = `${b}|${index}|${expiry}`;
  let m = contractMem.get(key);
  if (!m || Date.now() - m.t > 6 * 3600000) {
    const map = {};
    if (b === "zerodha") {
      (await kiteInstruments()).filter((r) => r.name === index && r.expiry === expiry && ["CE", "PE"].includes(r.instrument_type))
        .forEach((r) => (map[`${parseFloat(r.strike)}${r.instrument_type}`] = r.instrument_token));
    } else if (b === "upstox") {
      (await upstoxGet("/option/contract", { instrument_key: UPSTOX_INDEX[index], expiry_date: expiry }))
        .forEach((r) => (map[`${parseFloat(r.strike_price)}${r.instrument_type}`] = r.instrument_key));
    } else {
      const oc = ((await dhanPost("/optionchain", { UnderlyingScrip: INDICES[index], UnderlyingSeg: "IDX_I", Expiry: expiry })).data || {}).oc || {};
      for (const [k, v] of Object.entries(oc)) for (const [s2, t] of [["ce", "CE"], ["pe", "PE"]])
        if (v[s2] && v[s2].security_id) map[`${parseFloat(k)}${t}`] = v[s2].security_id;
    }
    m = { t: Date.now(), map }; contractMem.set(key, m);
  }
  const id = m.map[`${strike}${type}`];
  if (!id) throw new Error(`${type} ${strike} not found at ${brokerName()}`);
  return { id };
}
/** NSE's name for an option contract, e.g. OPTIDXNIFTY15-12-2026CE26000.00 */
const nseOptId = (index, expiry, strike, type) =>
  `OPTIDX${index}${expiry.slice(8, 10)}-${expiry.slice(5, 7)}-${expiry.slice(0, 4)}${type}${Number(strike).toFixed(2)}`;

/** Candles of one option contract between two dates (broker first, NSE website for today as backup). */
async function optionCandles(index, expiry, strike, type, iv, from, to) {
  const ls = LIVE_SOURCE(), problems = [];
  if (ls !== "nse" && !isDemo()) {
    try {
      const inst = await optionContract(index, expiry, strike, type), b = BROKER();
      const raw = b === "zerodha" ? await kiteCandles(null, iv, from, to, inst) : b === "upstox" ? await upstoxCandles(null, iv, from, to, inst)
                : await dhanCandles(null, iv, from, to, inst);
      if (raw.length) return { raw, source: brokerName() + " API" };
    } catch (e) { problems.push(`${brokerName()}: ${String(e.message).slice(0, 100)}`); }
  } else if (ls !== "nse") problems.push(`${brokerName()} not connected`);
  if (ls !== "broker" && iv !== 1440 && to >= istNow().date) {
    try { return { raw: await nseCandles(null, nseOptId(index, expiry, strike, type)), source: "NSE website (backup, today only)" }; }
    catch (e) { problems.push(`NSE website: ${String(e.message).slice(0, 100)}`); }
  }
  return { raw: [], source: "", problem: problems.join("; ") };
}

/** Pick the triangle strikes of one day from the previous day's chain (same steps as the Pine script). */
function triangleStrikes(prevDay, gap, mode, atmIn, nScan) {
  const by = new Map(prevDay.rows.map((r) => [r.strike, r]));
  const centre = atmIn > 0 ? atmIn : Math.round(prevDay.spot / gap) * gap, scan = atmIn > 0 ? 0 : nScan;
  let K = null, C = null, P = null, best = Infinity;
  for (let i = -scan; i <= scan; i++) {
    const r = by.get(centre + i * gap);
    if (!r || r.ce.close == null || r.pe.close == null) continue;
    const g = Math.abs(r.ce.close - r.pe.close);
    if (g < best) { best = g; K = r.strike; C = r.ce.close; P = r.pe.close; }
  }
  if (K == null) return null;
  const common = mode === "Triangle" ? Math.ceil(((C + P) / 2) / gap) * gap : mode === "Wide range" ? Math.round((C + P) / gap) * gap : 0;
  // previous day's official High / Low / Close of the two contracts that will be charted
  const hlc = (k, side) => { const r = by.get(k); return r && r[side] ? { high: r[side].high, low: r[side].low, close: r[side].close } : null; };
  return { K, atmC: C, atmP: P, common, callK: K - common, putK: K + common, callPrev: hlc(K - common, "ce"), putPrev: hlc(K + common, "pe") };
}

const optMem = new Map();
async function getOptionCandles(q) {
  const index = INDICES[q.index] ? q.index : DEFAULT_INDEX, iv = okInterval(Number(q.interval)) && Number(q.interval) !== 1440 ? Number(q.interval) : 5;
  const mode = ["Triangle", "Wide range", "ATM"].includes(q.mode) ? q.mode : "Triangle";
  const gap = Number(q.gap) > 0 ? Number(q.gap) : TICK_STEP[index] || 50;
  const atmIn = Number(q.atm) || 0, nScan = Math.max(0, Math.min(4, Number(q.nscan ?? 2))), daysBack = Math.max(1, Math.min(30, Number(q.days) || 3));
  const list = await getExpiries(index, true), now = istNow();
  let expiry = q.expiry && q.expiry !== "auto" ? String(q.expiry) : list.find((e) => e > now.date || (e === now.date && now.minutes < 930)) || list.at(-1);
  const key = JSON.stringify([index, expiry, iv, mode, gap, atmIn, nScan, daysBack]), hit = optMem.get(key);
  if (hit && Date.now() - hit.t < 10000) return hit.v;

  // trading days with official data (newest first) -> sessions to draw, each with the day before it
  const eod = await synDays(index, expiry, daysBack + 1);
  const sessions = [];
  const today = now.date, todayOpen = weekdayOf(today) < 5 && now.minutes >= 555;
  if (todayOpen && (!eod.length || eod[0].trade_date < today) && eod.length) sessions.push({ date: today, prev: eod[0] });
  for (let i = 0; i < eod.length - 1 && sessions.length < daysBack; i++) sessions.push({ date: eod[i].trade_date, prev: eod[i + 1] });
  const days = [];
  for (const ss of sessions.slice(0, daysBack)) {
    const t = triangleStrikes(ss.prev, gap, mode, atmIn, nScan);
    if (t) days.push({ date: ss.date, from: ss.prev.trade_date, ...t });
  }
  if (!days.length) return { index, expiry, expiries: list, days: [], call: [], put: [], note: `No official End of Day data for ${index} ${expiry} to pick the triangle strikes from.` };

  // fetch each strike once for all the days that use it, keep only those days' candles
  const want = {};                                    // "CE|25600" -> [dates]
  for (const d of days) { (want[`CE|${d.callK}`] ||= []).push(d.date); (want[`PE|${d.putK}`] ||= []).push(d.date); }
  const got = {}, problems = new Set(), sources = new Set();
  for (const [k, dates] of Object.entries(want)) {
    const [type, strike] = k.split("|"), from = dates.reduce((a, b) => (a < b ? a : b)), to = dates.reduce((a, b) => (a > b ? a : b));
    const r = await optionCandles(index, expiry, Number(strike), type, iv, from, to);
    if (r.problem) problems.add(r.problem);
    if (r.source) sources.add(r.source);
    got[k] = groupCandles(r.raw.filter((c) => c.open != null).sort((a, b) => a.time - b.time), iv)
      .filter((c) => dates.includes(new Date((c.time + 19800) * 1000).toISOString().slice(0, 10)));
  }
  const series = (type, field) => {
    const seen = new Set(), out = [];
    for (const d of [...days].reverse()) for (const c of got[`${type}|${d[field]}`] || []) {
      if (new Date((c.time + 19800) * 1000).toISOString().slice(0, 10) === d.date && !seen.has(c.time)) { seen.add(c.time); out.push({ ...c, strike: d[field] }); }
    }
    return out.sort((a, b) => a.time - b.time);
  };
  const v = { index, expiry, expiries: list, gap, mode, days, call: series("CE", "callK"), put: series("PE", "putK"),
              source: [...sources].join(" + "), note: problems.size ? [...problems].join("  |  ") : "" };
  optMem.set(key, { t: Date.now(), v });
  return v;
}

// =====================================================================
// CHARTING TAB: "Nifty Synthetic Levels + Triangle" indicator data
//  For each of the last N trading days: that day's OFFICIAL option closes / highs / lows
//  (frozen End of Day file, otherwise NSE's official bhavcopy). The page works out the levels.
// =====================================================================
async function synDays(index, expiry, want) {
  const now = istNow(), out = [];
  let day = now.date;
  const todayDone = weekdayOf(day) < 5 && now.minutes >= 930;          // today's session is over (3:30 PM)
  if (!todayDone) day = addDays(day, -1);
  const tries = [];
  for (let n = 0; tries.length < want + 4 && n < 40; n++, day = addDays(day, -1)) {
    if (weekdayOf(day) < 5 && day <= expiry) tries.push(day);
  }
  const slim = (rows) => rows.map((r) => ({ strike: r.strike,
    ce: { close: r.ce.close, high: r.ce.high, low: r.ce.low }, pe: { close: r.pe.close, high: r.pe.high, low: r.pe.low } }));
  const loadOne = async (d) => {
    const f = snapshotPath(index, expiry, d);
    if (fs.existsSync(f)) { const s = readJSON(f, null); if (s && s.rows && s.rows.length) return { trade_date: d, spot: s.spot, rows: slim(s.rows), from: "frozen" }; }
    if (EOD_SOURCE() !== "nse") return null;
    try {
      const c = await within(nseEodChain(index, expiry, d), 8000);
      return { trade_date: d, spot: c.spot, rows: slim(c.rows), from: "NSE bhavcopy" };
    } catch { return null; }                                           // holiday / not published / slow
  };
  const got = await Promise.all(tries.map(loadOne));
  for (const g of got) if (g && out.length < want) out.push(g);
  return out;
}
const TICK_STEP = { NIFTY: 50, BANKNIFTY: 100, FINNIFTY: 50, MIDCPNIFTY: 25 };


// =====================================================================
// WHICH DATA TO SHOW: frozen EOD / live / saved / demo
// =====================================================================
const snapshotPath = (i, e, d) => path.join(SNAPSHOT_FOLDER, `${i}_${e}_${d}.json`);
function latestSnapshot(index, expiry) {
  const files = fs.readdirSync(SNAPSHOT_FOLDER).filter((f) => f.startsWith(`${index}_${expiry}_`)).sort();
  return files.length ? readJSON(path.join(SNAPSHOT_FOLDER, files.at(-1)), null) : null;
}

/** Expiries that already have frozen EOD data on this server. */
const savedExpiries = (index) => [...new Set(fs.readdirSync(SNAPSHOT_FOLDER).filter((f) => f.startsWith(index + "_") && f.endsWith(".json")).map((f) => f.split("_")[1]))].sort();

/** Every expiry the broker offers right now. */
async function brokerExpiries(index) {
  if (BROKER() === "zerodha") return zerodhaExpiries(index);
  if (BROKER() === "upstox") return upstoxExpiries(index);
  return (await dhanPost("/optionchain/expirylist", { UnderlyingScrip: INDICES[index], UnderlyingSeg: "IDX_I" })).data || [];
}

/** withSaved = true (End of Day tab): ALL available expiries + every expiry already frozen here. */
/** Levels of the previous FROZEN trading day (same index + expiry), before `beforeDate`. */
function prevLevels(index, expiry, beforeDate) {
  const files = fs.readdirSync(SNAPSHOT_FOLDER).filter((f) => f.startsWith(`${index}_${expiry}_`) && f.endsWith(".json"))
    .filter((f) => f.replace(".json", "").split("_")[2] < beforeDate).sort();
  if (!files.length) return null;
  const d = readJSON(path.join(SNAPSHOT_FOLDER, files.at(-1)), {}), lv = levelsOf(d);
  return { trade_date: d.trade_date, spot: d.spot, vix: d.vix, future: d.future, synthetic: lv.synthetic,
           bep_high: lv.bep_high, bep_mid: lv.bep_mid, bep_low: lv.bep_low, syn_low: lv.syn_low };
}
const withPrev = (d, index, expiry) => (d && d.rows && d.rows.length && d.trade_date ? { ...d, prev: prevLevels(index, expiry, d.trade_date) } : d);

/** Expiries from the most recent NSE bhavcopy that is out (looks back up to a week). */
async function nseRecentExpiries(index) {
  let day = lastTradingDay(istNow());
  for (let i = 0; i < 6; i++) {
    try { return await nseEodExpiries(index, day); }
    catch (e) { if (!(e instanceof NseMissing)) throw e; }
    do day = addDays(day, -1); while (weekdayOf(day) >= 5);
  }
  return [];
}

/** Wait at most `ms` for a slow source (it keeps loading in the background and is used next time). */
const within = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error("still loading")), ms))]);
const expCache = new Map();                    // "index|eod/live" -> {t, list}
async function getExpiries(index, withSaved = false) {
  const key = index + "|" + (withSaved ? "eod" : "live"), hit = expCache.get(key);
  if (hit && Date.now() - hit.t < 5 * 60000) return [...new Set([...hit.list, ...(withSaved ? savedExpiries(index) : [])])].sort();
  const list = await getExpiriesFresh(index, withSaved);
  if (list.real) expCache.set(key, { t: Date.now(), list: list.slice() });
  return list;
}
async function getExpiriesFresh(index, withSaved) {
  const saved = savedExpiries(index), ls = LIVE_SOURCE();
  let list = [];
  if (!isDemo() && ls !== "nse") {                                   // 1) broker
    try { list = await brokerExpiries(index); }
    catch (e) { if (ls === "broker" && !saved.length) throw e; console.log("Broker expiries failed:", e.message); }
  }
  if (!list.length && withSaved && EOD_SOURCE() === "nse") {         // 2) End of Day: NSE official bhavcopy
    try { list = await within(nseRecentExpiries(index), 4000); } catch (e) { console.log("NSE bhavcopy expiries failed:", e.message); }
  }
  if (!list.length && ls !== "broker" && !(withSaved && saved.length)) {   // 3) NSE website (live)
    try { list = await within(nseLiveExpiries(index), 4000); } catch (e) { console.log("NSE live expiries failed:", e.message); }
  }
  if (!list.length && !saved.length) {                              // nothing at all: next 4 Tuesdays (pages show a message)
    const t = istNow().date, first = addDays(t, (1 - weekdayOf(t) + 7) % 7);
    return [0, 1, 2, 3].map((i) => addDays(first, 7 * i));
  }
  const real = list.length > 0;
  const out = withSaved || !list.length ? [...new Set([...list, ...saved])].sort() : list;
  out.real = real;
  return out;
}

function liveChain(index, expiry, officialDate = null) {
  if (BROKER() === "zerodha") return zerodhaChain(index, expiry, officialDate);
  if (BROKER() === "upstox") return upstoxChain(index, expiry, officialDate);
  return dhanChain(index, expiry, officialDate);
}

function demoChain(index) {                  // made-up numbers when nothing is connected
  const spot = { NIFTY: 26150, BANKNIFTY: 59400, FINNIFTY: 27800, MIDCPNIFTY: 13600 }[index];
  const step = { NIFTY: 50, BANKNIFTY: 100, FINNIFTY: 50, MIDCPNIFTY: 25 }[index];
  const atm = Math.round(spot / step) * step, rows = [], r2 = (v) => Math.round(v * 100) / 100;
  for (let i = -STRIKES_EACH_SIDE; i <= STRIKES_EACH_SIDE; i++) {
    const k = atm + i * step;
    const fake = (intr) => {
      const close = r2(Math.max(intr, 0) + 60 * Math.exp(-Math.abs(k - spot) / (8 * step)) + 2);
      const prev = r2(close * (0.8 + Math.random() * 0.4));
      return { prev_close: prev, high: r2(Math.max(close, prev) * 1.15), low: r2(Math.min(close, prev) * 0.85), close };
    };
    rows.push({ strike: k, ce: fake(spot - k), pe: fake(k - spot) });
  }
  return { spot, rows };
}

/** Fetch one expiry's OFFICIAL end-of-day data for `day` (to be frozen). */
async function eodFetch(index, expiry, day) {
  if (EOD_SOURCE() === "nse") {
    try { return await nseEodChain(index, expiry, day); }
    catch (e) {
      // Not published / holiday -> never freeze anything for that day.
      // Download blocked or broken -> use the broker's official daily candles instead (if a broker is connected).
      if (e instanceof NseMissing || isDemo()) throw e;
      console.log(`NSE bhavcopy failed (${e.message}) - using ${brokerName()} official closes`);
      const d = await liveChain(index, expiry, day);
      d.source = `${brokerName()} official candles (NSE download failed)`;
      return d;
    }
  }
  const d = await liveChain(index, expiry, day);
  d.source = `${brokerName()} official candles`;
  return d;
}

const inFlight = new Map();                  // stops two visitors starting the same EOD fetch at once
async function getChain(index, expiry, live = false) {
  const now = istNow();
  if (live) {
    // Reference levels for the LTP colours: the last FROZEN end-of-day highs / lows of each strike
    const addRef = (d) => {
      const ref = latestSnapshot(index, expiry);
      if (ref && ref.rows) {
        d.eod_ref_date = ref.trade_date || null;
        d.eod_ref = {};
        ref.rows.forEach((r) => (d.eod_ref[r.strike] = { ch: r.ce.high, cl: r.ce.low, ph: r.pe.high, pl: r.pe.low }));
      }
      return d;
    };
    const addPrev = (d) => {
      const pv = prevLevels(index, expiry, "9999-99-99");      // the last frozen day = "yesterday's close"
      d.prev = pv;
      if (pv) { if (d.spot_prev_close == null) d.spot_prev_close = pv.spot; if (d.vix_prev_close == null) d.vix_prev_close = pv.vix;
                if (d.future_prev_close == null) d.future_prev_close = pv.future; }
      return d;
    };
    // 1) broker API   2) NSE website as backup   (Broker settings page -> "Live data source")
    const ls = LIVE_SOURCE(), problems = [];
    let d = null;
    if (ls !== "nse") {
      if (isDemo()) problems.push(`${brokerName()} not connected`);
      else {
        try { d = await liveChain(index, expiry); d.source = d.source || brokerName() + " API"; }
        catch (e) { problems.push(`${brokerName()}: ${String(e.message).slice(0, 120)}`); console.log("Broker live failed:", e.message); }
      }
    }
    if (!d && ls !== "broker") {
      try { d = await nseLiveChain(index, expiry); }
      catch (e) { problems.push(`NSE website: ${String(e.message).slice(0, 120)}`); console.log("NSE live failed:", e.message); }
    }
    if (!d) return addPrev(addRef({ spot: null, rows: [], empty: true, live: true, expiry,
      note: "No live data right now - " + problems.join("  |  ") + ". Connect a broker in Broker settings, or allow the NSE backup there." }));
    d = addPrev(addRef(d));
    d.live = true;
    const backup = problems.length ? `  |  Backup in use (${problems.join("; ")})` : "";
    d.note = (marketIsOpen(now) ? `LIVE MARKET DATA from ${d.source} (refreshes automatically)`
      : `Market is closed - last traded prices from ${d.source} (not official closes). Use the End of Day tab for frozen official data.`) + backup;
    return d;
  }
  // ---------------- END OF DAY: FROZEN DATA ONLY ----------------
  // The End of Day tab NEVER shows live or demo prices. A trading day's data is fetched once,
  // after FREEZE_TIME (9 PM IST, when NSE's official closes are out), and locked. During the next
  // day's live market it keeps showing that frozen copy; live prices appear only in the Live tab.
  const tradeDate = lastTradingDay(now), p = snapshotPath(index, expiry, tradeDate);
  if (fs.existsSync(p)) return withPrev(readJSON(p, {}), index, expiry);   // a) already frozen
  const notYet = () => ({ spot: null, rows: [], empty: true, expiry,
    note: `No frozen End of Day data for expiry ${expiry} yet. End of Day data is frozen after ${FREEZE_TIME} IST on each trading day (live prices are only in the Live Market tab).` });
  if (!eodCanFetch()) return withPrev(latestSnapshot(index, expiry), index, expiry) || notYet();   // b) no source: saved data only
  if (!eodWindowClosed(now)) {                                        // c) after 9 PM / weekend -> fetch once & FREEZE
    if (!inFlight.has(p)) inFlight.set(p, (async () => {
      try {
        const data = await eodFetch(index, expiry, tradeDate);
        Object.assign(data, { frozen: true, trade_date: tradeDate, index, expiry, saved_at: now.stamp });
        // write-once: never overwrite, then make the file read-only so it cannot be edited
        fs.writeFileSync(p, JSON.stringify(data, null, 1), { flag: "wx" });
        try { fs.chmodSync(p, 0o444); } catch {}
        return data;
      } catch (e) {
        if (e.code === "EEXIST") return readJSON(p, {});
        throw e;
      } finally { inFlight.delete(p); }
    })());
    try { return withPrev(await inFlight.get(p), index, expiry); }
    catch (e) {
      // NSE has not published this day's file (holiday / late), or the download failed:
      // keep showing the last frozen day with a message (never live data here)
      const msg = e instanceof NseMissing
        ? `NSE official file for ${tradeDate} is not available yet (holiday, or not published) - retrying every 10 minutes.`
        : `Could not fetch ${tradeDate} End of Day data: ${String(e.message).slice(0, 160)} - retrying every 10 minutes.`;
      const snap = withPrev(latestSnapshot(index, expiry), index, expiry);
      return snap ? { ...snap, note_pending: msg } : { ...notYet(), note: msg };
    }
  }
  const snap = withPrev(latestSnapshot(index, expiry), index, expiry);                         // d) 9:15 AM - 9 PM -> last frozen day
  if (snap) return { ...snap, note_pending: `Today's EOD data is frozen after ${FREEZE_TIME} IST.` };
  return notYet();                                                    //    nothing frozen yet: no live data here
}


// =====================================================================
// FREEZE ALL EXPIRIES (background job after FREEZE_TIME)
// =====================================================================
const freezeStatus = {};                     // index -> {running, trade_date, done, total, failed, finished_at}
async function freezeAllExpiries(index) {
  const now = istNow();
  if (!eodCanFetch() || eodWindowClosed(now) || (freezeStatus[index] || {}).running) return;
  const tradeDate = lastTradingDay(now), fromNse = EOD_SOURCE() === "nse";
  let list;
  try { list = (fromNse ? await nseEodExpiries(index, tradeDate) : await brokerExpiries(index)).filter((e) => e >= tradeDate).sort(); }
  catch (e) {
    if (fromNse && !isDemo() && !(e instanceof NseMissing)) {     // NSE blocked -> broker's list
      try { list = (await brokerExpiries(index)).filter((x) => x >= tradeDate).sort(); } catch {}
    }
    if (!list) {
      freezeStatus[index] = { running: false, trade_date: tradeDate, done: 0, total: 0, failed: [], waiting: e.message };
      console.log("Freeze-all: could not get expiries:", e.message); return;
    }
  }
  if (MAX_FREEZE_EXPIRIES > 0) list = list.slice(0, MAX_FREEZE_EXPIRIES);
  const todo = list.filter((e) => !fs.existsSync(snapshotPath(index, e, tradeDate)));
  if (!todo.length) return;
  const st = (freezeStatus[index] = { running: true, trade_date: tradeDate, done: list.length - todo.length, total: list.length, failed: [] });
  console.log(`Freeze-all ${index} ${tradeDate}: ${todo.length} expiries to freeze`);
  for (const e of todo) {
    try { const d = await getChain(index, e); if (d && d.frozen) st.done++; else st.failed.push(e); }
    catch (err) { st.failed.push(e); console.log(`Freeze-all ${index} ${e} failed:`, err.message); }
    await sleep(fromNse ? 100 : 3500);                       // NSE: one file for all; Dhan: 1 option-chain call per 3 s
  }
  Object.assign(st, { running: false, finished_at: istNow().stamp });
  console.log(`Freeze-all ${index} ${tradeDate}: done ${st.done}/${st.total}` + (st.failed.length ? `, failed ${st.failed.join(", ")}` : ""));
}
async function freezeAllTick() {
  for (const i of FREEZE_INDICES) await freezeAllExpiries(i);
}
setTimeout(freezeAllTick, 20 * 1000);                        // shortly after start (catches a missed night)
setInterval(freezeAllTick, 10 * 60 * 1000);                  // then every 10 minutes

/** One row per frozen expiry of the latest frozen trading day: the key levels at its ATM. */
function eodSummary(index) {
  const files = fs.readdirSync(SNAPSHOT_FOLDER).filter((f) => f.startsWith(index + "_") && f.endsWith(".json"));
  const dates = [...new Set(files.map((f) => f.replace(".json", "").split("_")[2]))].sort();
  const day = dates.at(-1);
  if (!day) return { trade_date: null, rows: [] };
  const rows = files.filter((f) => f.endsWith(`_${day}.json`)).map((f) => {
    const expiry = f.split("_")[1], d = readJSON(path.join(SNAPSHOT_FOLDER, f), {}), lv = levelsOf(d);
    const r = (d.rows || []).find((x) => x.strike === lv.atm) || { ce: {}, pe: {} };
    const ok = [r.ce.high, r.pe.high, r.ce.low, r.pe.low].every((v) => v != null);
    return { expiry, spot: d.spot, ...lv,
      p_hl_bep: ok ? (Math.max(r.ce.high, r.pe.high) + Math.min(r.ce.low, r.pe.low)) / 2 : null,
      has_snap: fs.existsSync(path.join(SNAP_DIR, `${index}_${expiry}_${day}.png`)),
      snap_deleted: deletedSnaps().has(`${index}_${expiry}_${day}.png`) };
  }).sort((a, b) => a.expiry.localeCompare(b.expiry));
  return { trade_date: day, rows, freeze: freezeStatus[index] || null };
}


// =====================================================================
// PAPER TRADE LEDGER  (rule-based reviews = learning aid, not advice)
// =====================================================================
const ledgerLoad = () => readJSON(LEDGER_FILE, []);
const ledgerSave = (t) => writeJSON(LEDGER_FILE, t);
const f2 = (v) => (v == null ? "-" : Number(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }));

async function chainForTrading(index, expiry) {
  try { const d = await getChain(index, expiry, true); if (d.rows && d.rows.length) return [d, "live"]; }
  catch (e) { console.log("Live prices failed, using EOD:", e.message); }
  return [await getChain(index, expiry), "eod"];
}

/** Your levels from a chain: ATM, synthetic future/high/low, BEPs, triangles. */
function levelsOf(d) {
  const rows = (d.rows || []).filter((r) => r.ce.close != null && r.pe.close != null);
  if (!rows.length) return {};
  const ks = (d.rows || []).map((r) => r.strike).sort((a, b) => a - b);
  let gap = Infinity; for (let i = 1; i < ks.length; i++) if (ks[i] > ks[i - 1]) gap = Math.min(gap, ks[i] - ks[i - 1]);
  if (!isFinite(gap)) gap = 50;
  const r = rows.reduce((a, b) => (Math.abs(b.ce.close - b.pe.close) < Math.abs(a.ce.close - a.pe.close) ? b : a));
  const K = r.strike, c = r.ce, p = r.pe, C = c.close, P = p.close;
  const lv = { spot: d.spot, atm: K, gap, atm_call: C, atm_put: P, synthetic: K + C - P };
  if ([c.high, c.low, p.high, p.low].every((v) => v != null)) {
    lv.syn_high = K + (c.high - p.low); lv.syn_low = K - (p.high - c.low);
    const bh = ((K + c.high) + (K - p.high)) / 2, bl = ((K + c.low) + (K - p.low)) / 2;
    Object.assign(lv, { bep_high: bh, bep_low: bl, bep_mid: (bh + bl) / 2 });
  }
  const n = Math.ceil(((C + P) / 2) / gap) * gap, w = Math.round((C + P) / gap) * gap;
  Object.assign(lv, { tri_common: n, tri_call: K - n, tri_put: K + n, wide_common: w, wide_call: K - w, wide_put: K + w });
  return lv;
}
function legPrice(d, leg) {
  const r = (d.rows || []).find((r) => Number(r.strike) === Number(leg.strike));
  if (!r) return null;
  const v = (leg.type === "CE" ? r.ce : r.pe).close;
  return v == null ? null : Number(v);
}
const pnlAt = (legs, lot, S) => legs.reduce((t, l) => {
  const val = l.type === "CE" ? Math.max(S - l.strike, 0) : Math.max(l.strike - S, 0);
  return t + (l.side === "BUY" ? 1 : -1) * (val - l.premium) * l.lots * lot;
}, 0);
function payoffStats(legs, lot, spot, gap) {
  const ks = legs.map((l) => l.strike);
  const lo = Math.min(spot * 0.85, ...ks.map((k) => k - 10 * gap)), hi = Math.max(spot * 1.15, ...ks.map((k) => k + 10 * gap));
  const xs = [...new Set([...Array(801).keys()].map((i) => lo + (hi - lo) * i / 800).concat(ks))].sort((a, b) => a - b);
  const ys = xs.map((x) => pnlAt(legs, lot, x)), bes = [];
  for (let i = 1; i < xs.length; i++) {
    const [x0, y0, x1, y1] = [xs[i - 1], ys[i - 1], xs[i], ys[i]];
    if ((y0 < 0 && y1 >= 0) || (y0 > 0 && y1 <= 0)) bes.push(Math.round(x0 + (x1 - x0) * (-y0) / (y1 - y0)));
  }
  const n = ys.length - 1;
  const unlUp = ys[1] - ys[0] < -1e-9 || ys[n] - ys[n - 1] > 1e-9, unlDn = ys[1] - ys[0] > 1e-9 || ys[n] - ys[n - 1] < -1e-9;
  const net = legs.reduce((t, l) => t + (l.side === "SELL" ? 1 : -1) * l.premium * l.lots * lot, 0);
  const r2 = (v) => Math.round(v * 100) / 100;
  return { net: r2(net), max_profit: unlUp ? null : r2(Math.max(...ys)), max_loss: unlDn ? null : r2(Math.min(...ys)),
           breakevens: [...new Set(bes)].sort((a, b) => a - b) };
}

function entryOpinion(t) {
  const lv = t.levels_in, st = t.stats, ops = [];
  ops.push((st.net >= 0 ? "Credit" : "Debit") + ` trade: net premium ${f2(Math.abs(st.net))}.`);
  if (st.max_loss == null) ops.push("Risk is UNLIMITED on at least one side - decide your stop-loss level before the market moves.");
  else {
    ops.push(`Risk is defined: maximum loss ${f2(st.max_loss)}, maximum profit ` + (st.max_profit == null ? "unlimited." : f2(st.max_profit) + "."));
    if (st.max_profit && st.max_loss) {
      const rr = Math.abs(st.max_profit / st.max_loss);
      ops.push(`Reward : risk = ${rr.toFixed(2)} : 1` + (rr < 1 ? " - you risk more than you can make; this needs a high win rate." : "."));
    }
  }
  const bes = st.breakevens;
  if (lv.syn_low != null && bes.length) {
    const lo = lv.syn_low, hi = lv.syn_high, rng = `synthetic range ${f2(lo)} - ${f2(hi)}`;
    if (bes.length >= 2) {
      const a = bes[0], b = bes.at(-1);
      if (a <= lo && b >= hi) ops.push(`Break-evens ${a} / ${b} are OUTSIDE the ${rng}: the market can swing across the whole range the options priced in and you still break even.`);
      else if (a >= lo && b <= hi) ops.push(`Break-evens ${a} / ${b} are INSIDE the ${rng}: a move the options already priced in can put you in loss.`);
      else ops.push(`Break-evens ${a} / ${b} only partly cover the ${rng}.`);
    } else ops.push(`Single break-even ${bes[0]} (${bes[0] > lv.synthetic ? "above" : "below"} the synthetic future ${f2(lv.synthetic)}); ${rng}.`);
  }
  if (lv.spot && lv.synthetic) {
    const diff = lv.spot - lv.synthetic;
    ops.push(`At entry spot ${f2(lv.spot)} was ${f2(Math.abs(diff))} ${diff > 0 ? "above" : "below"} the synthetic future ${f2(lv.synthetic)}.`);
  }
  if (lv.bep_mid != null && lv.spot) {
    const where = lv.spot > Math.max(lv.bep_high, lv.bep_low) ? "above BEP High" : lv.spot < Math.min(lv.bep_high, lv.bep_low) ? "below BEP Low" : "between the BEP High and BEP Low";
    ops.push(`Spot was ${where} (BEP mid ${f2(lv.bep_mid)}).`);
  }
  const corners = new Set([lv.tri_call, lv.tri_put, lv.wide_call, lv.wide_put]);
  const hits = [...new Set(t.legs.map((l) => l.strike))].filter((k) => corners.has(k)).sort((a, b) => a - b);
  if (hits.length) ops.push("Uses your triangle corner strike(s): " + hits.join(", ") + ".");
  if (!t.note_in) ops.push("No entry reason written - add one next time so the ledger can teach you something.");
  return ops;
}
function exitOpinion(t) {
  const st = t.stats, ops = [], pnl = t.pnl;
  ops.push((pnl >= 0 ? "PROFIT " : "LOSS ") + f2(Math.abs(pnl)) + ".");
  if (pnl > 0 && st.max_profit) ops.push(`Captured ${Math.round(pnl / st.max_profit * 100)}% of the maximum possible profit.`);
  if (pnl < 0 && st.max_loss) ops.push(`Lost ${Math.round(Math.abs(pnl / st.max_loss) * 100)}% of the maximum possible loss.`);
  if (pnl < 0 && st.max_loss == null) ops.push("Loss on an unlimited-risk trade - check that you exited at the stop you planned.");
  const h = (new Date(t.closed_at + "Z") - new Date(t.opened_at + "Z")) / 3600000;
  ops.push(h < 48 ? `Held for ${h.toFixed(1)} hours.` : `Held for ${(h / 24).toFixed(1)} days.`);
  const lv0 = t.levels_in, lv1 = t.levels_out || {};
  if (lv0.spot && lv1.spot) {
    const mv = lv1.spot - lv0.spot;
    ops.push(`Spot moved ${mv >= 0 ? "+" : ""}${f2(mv)} while you held it (${f2(lv0.spot)} → ${f2(lv1.spot)}).`);
    if (lv0.syn_high != null) ops.push(lv1.spot > lv0.syn_high ? "Spot finished ABOVE the entry-day synthetic high."
      : lv1.spot < lv0.syn_low ? "Spot finished BELOW the entry-day synthetic low." : "Spot stayed inside the entry-day synthetic range.");
  }
  if (!t.note_out) ops.push("No exit reason written.");
  return ops;
}
function overallReview(trades) {
  const closed = trades.filter((t) => t.status === "closed");
  if (!closed.length) return ["No closed paper trades yet."];
  const wins = closed.filter((t) => t.pnl > 0).map((t) => t.pnl), losses = closed.filter((t) => t.pnl <= 0).map((t) => t.pnl);
  const sum = (a) => a.reduce((x, y) => x + y, 0);
  const ops = [`${closed.length} closed trades, win rate ${Math.round(wins.length / closed.length * 100)}%, total P&L ${f2(sum(closed.map((t) => t.pnl)))}.`];
  if (wins.length && losses.length) {
    const aw = sum(wins) / wins.length, al = Math.abs(sum(losses) / losses.length);
    ops.push(`Average win ${f2(aw)} vs average loss ${f2(al)}` + (al > aw ? " - your losses are bigger than your wins; tighten stops or let winners run." : " - good: wins are bigger than losses."));
  }
  const unl = closed.filter((t) => t.stats.max_loss == null);
  if (unl.length) ops.push(`Unlimited-risk trades: ${unl.length}, their total P&L ${f2(sum(unl.map((t) => t.pnl)))}.`);
  const noNote = closed.filter((t) => !t.note_in).length;
  if (noNote) ops.push(`${noNote} trade(s) have no entry reason written.`);
  return ops;
}


// =====================================================================
// LOGIN (password protection)
// =====================================================================
// Password: APP_PASSWORD environment variable, or created on the first visit
// (stored as a salted scrypt hash in data/auth.json - never as plain text).
const auth = readJSON(AUTH_FILE, {});
if (!auth.secret) { auth.secret = crypto.randomBytes(32).toString("hex"); writeJSON(AUTH_FILE, auth); }
const hashPw = (pw, salt) => crypto.scryptSync(pw, salt, 64).toString("hex");
const passwordIsSet = () => !!(process.env.APP_PASSWORD || auth.hash);
function checkPassword(pw) {
  if (process.env.APP_PASSWORD) {
    const a = Buffer.from(String(pw)), b = Buffer.from(process.env.APP_PASSWORD);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }
  return auth.hash && crypto.timingSafeEqual(Buffer.from(hashPw(String(pw), auth.salt), "hex"), Buffer.from(auth.hash, "hex"));
}
const sign = (v) => crypto.createHmac("sha256", auth.secret).update(v).digest("hex");
function makeSession() {
  const exp = Date.now() + 30 * 24 * 3600 * 1000;              // stay logged in for 30 days
  return `${exp}.${sign(String(exp) + (auth.hash || process.env.APP_PASSWORD || ""))}`;
}
function sessionValid(tok) {
  if (!tok) return false;
  const [exp, sig] = tok.split(".");
  if (!exp || !sig || Number(exp) < Date.now()) return false;
  const good = sign(exp + (auth.hash || process.env.APP_PASSWORD || ""));   // changing the password logs everyone out
  return sig.length === good.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good));
}
const cookies = (req) => Object.fromEntries((req.headers.cookie || "").split(";").map((c) => c.trim().split("=").map(decodeURIComponent)).filter((p) => p[0]));

const loginTries = new Map();                // slow down password guessing: 10 tries / 15 min per IP
function tooManyTries(ip) {
  const now = Date.now(), list = (loginTries.get(ip) || []).filter((t) => now - t < 15 * 60 * 1000);
  loginTries.set(ip, list);
  return list.length >= 10;
}


// =====================================================================
// WEB SERVER
// =====================================================================
const app = express();
app.set("trust proxy", 1);                    // Hostinger runs the app behind a proxy (HTTPS)
app.disable("x-powered-by");
app.use(express.json({ limit: "200kb" }));
app.use(express.urlencoded({ extended: false }));

const env = nunjucks.configure(path.join(__dirname, "views"), { autoescape: true, express: app, noCache: false });
env.addFilter("tojson", (v) => new nunjucks.runtime.SafeString(JSON.stringify(v).replace(/</g, "\\u003c")));
const view = (res, name, ctx) => res.render(name, ctx);

const baseUrl = (req) => process.env.BASE_URL || `${req.protocol}://${req.get("host")}`;
const commonCtx = () => ({ broker_name: BROKERS[BROKER()][0], demo: isDemo(), eod_source: EOD_SOURCE(), live_source: LIVE_SOURCE(), lots: LOT_SIZES });

// ---- login pages (open to everyone) ----
app.get("/login", (req, res) => view(res, "login.njk", { setup: !passwordIsSet(), msg: req.query.msg || "" }));
app.post("/login", (req, res) => {
  const ip = req.ip;
  if (tooManyTries(ip)) return res.redirect("/login?msg=" + encodeURIComponent("Too many tries. Wait 15 minutes."));
  const pw = String(req.body.password || "");
  if (!passwordIsSet()) {                                        // first visit: create the password
    if (pw.length < 8 || pw !== String(req.body.password2 || "")) return res.redirect("/login?msg=" + encodeURIComponent("Use at least 8 characters, typed the same twice."));
    auth.salt = crypto.randomBytes(16).toString("hex"); auth.hash = hashPw(pw, auth.salt); writeJSON(AUTH_FILE, auth);
  } else if (!checkPassword(pw)) {
    loginTries.get(ip).push(Date.now());
    return res.redirect("/login?msg=" + encodeURIComponent("Wrong password."));
  }
  res.setHeader("Set-Cookie", `oc_session=${makeSession()}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000${req.secure ? "; Secure" : ""}`);
  res.redirect("/");
});
app.get("/theme.css", (req, res) => res.sendFile(path.join(__dirname, "public", "theme.css")));   // site colours (no login needed)
app.get("/logout", (req, res) => { res.setHeader("Set-Cookie", "oc_session=; Path=/; Max-Age=0"); res.redirect("/login"); });

// ---- everything below needs a login ----
app.use((req, res, next) => {
  if (sessionValid(cookies(req).oc_session)) return next();
  if (req.path.startsWith("/api/")) return res.status(401).json({ error: "Please log in again." });
  res.redirect("/login");
});

// ---- tabs ----
app.get(["/", "/live"], (req, res) => view(res, "index.njk", {
  mode: req.path === "/live" ? "live" : "eod", indices: Object.keys(INDICES), default: DEFAULT_INDEX,
  refresh: AUTO_REFRESH_SECONDS, premium: DEFAULT_PREMIUM, ctrl: CONTROL_MAX_DIFF, triround: TRIANGLE_ROUND_TO,
  tol: SYNTHETIC_TOLERANCE, ...commonCtx() }));
app.get("/strategy", (req, res) => view(res, "strategy.njk", { mode: "strategy", indices: Object.keys(INDICES), default: DEFAULT_INDEX, lots: LOT_SIZES, ...commonCtx() }));
app.get("/ledger", (req, res) => view(res, "ledger.njk", commonCtx()));

const wrap = (fn) => async (req, res) => { try { res.json(await fn(req, res)); } catch (e) { res.status(500).json({ error: String(e.message || e) }); } };
const indexOk = (i) => { if (!INDICES[i]) throw new Error("Unknown index"); return i; };
const expiryOk = (e) => { if (!/^\d{4}-\d{2}-\d{2}$/.test(e || "")) throw new Error("Bad expiry"); return e; };

app.get("/api/expiries", wrap((req) => getExpiries(indexOk(req.query.index || DEFAULT_INDEX), req.query.all === "1")));
app.get("/api/eod/summary", wrap(async (req) => {
  const index = indexOk(req.query.index || DEFAULT_INDEX);
  if (FREEZE_INDICES.includes(index)) freezeAllExpiries(index).catch(() => {});   // nudge the job (no wait)
  return eodSummary(index);
}));
app.get("/chart", (req, res) => view(res, "chart.njk", { symbols: CHART_SYMBOLS, intervals: CHART_INTERVALS, default: DEFAULT_INDEX, ...commonCtx() }));
app.get("/api/synlevels", wrap(async (req) => {
  const index = String(req.query.index || DEFAULT_INDEX);
  if (!INDICES[index]) return { days: [], note: "Synthetic levels work on the four indices only (not INDIA VIX)." };
  let expiry = String(req.query.expiry || "");
  const list = await getExpiries(index, true);
  if (!expiry || expiry === "auto") {                                   // nearest weekly that is not over yet
    const now = istNow();
    expiry = list.find((e) => e > now.date || (e === now.date && now.minutes < 930)) || list.at(-1);
  }
  const want = Math.max(1, Math.min(11, Number(req.query.days || 11)));
  const days = await synDays(index, expiry, want);
  return { index, expiry, expiries: list, gap: TICK_STEP[index] || 50, days,
           note: days.length ? "" : `No official End of Day data found for ${index} ${expiry} yet.` };
}));
app.get("/option-chart", (req, res) => view(res, "optchart.njk", { indices: Object.keys(INDICES), default: DEFAULT_INDEX, ...commonCtx() }));
app.get("/api/optcandles", wrap((req) => getOptionCandles(req.query)));
// MOST ACTIVE CONTRACTS (like NSE's page): one expiry or all expiries, end-of-day or live.
app.get("/api/mostactive", wrap(async (req) => {
  const index = INDICES[req.query.index] ? req.query.index : DEFAULT_INDEX, live = req.query.mode === "live";
  const want = String(req.query.expiry || "all"), now = istNow(), list = [];
  const add = (expiry, strike, type, x, src) => x && list.push({ expiry, strike: Number(strike), type,
    open: x.open ?? null, high: x.high ?? null, low: x.low ?? null, close: x.close ?? null, prev_close: x.prev_close ?? null,
    ltp: x.ltp ?? (live ? x.close : null) ?? null, volume: x.volume ?? null, oi: x.oi ?? null, src });
  const fromRows = (expiry, rows) => rows.forEach((r) => { add(expiry, r.strike, "CE", r.ce); add(expiry, r.strike, "PE", r.pe); });
  let source = "", day = null, note = "";
  const MA_DIR = path.join(DATA_DIR, "most_active"); fs.mkdirSync(MA_DIR, { recursive: true });
  const snapFile = (d2) => path.join(MA_DIR, `${index}_${d2}.json`);
  let frozenSnap = null;
  if (!live) {
    day = lastTradingDay(now);
    // already frozen for this day? (write-once file, never changed by later live data)
    const fz = readJSON(snapFile(day), null);
    if (fz) { frozenSnap = fz; source = fz.source + " (frozen snapshot)";
      for (const c of fz.list) if (want === "all" || c.expiry === want) list.push(c); }
  }
  if (!live && !frozenSnap) {
    // newest day that has data: NSE bhavcopy (every strike, every expiry) or the frozen files
    let bh = null;
    for (let i = 0; i < 6 && !bh; i++) {
      try { if (EOD_SOURCE() === "nse") bh = await within(nseBhavcopy(day), 9000); } catch (e) { if (!(e instanceof NseMissing)) break; }
      if (!bh) { const has = fs.readdirSync(SNAPSHOT_FOLDER).some((f) => f.startsWith(index + "_") && f.endsWith(`_${day}.json`)); if (has) break;
                 do day = addDays(day, -1); while (weekdayOf(day) >= 5); }
    }
    if (bh) {
      source = "NSE official bhavcopy";
      const allList = [], keep = list.length;
      for (const [e, chain] of Object.entries(bh.opts[index] || {}))
        for (const [k, v] of Object.entries(chain)) { add(e, k, "CE", v.ce); add(e, k, "PE", v.pe); }
      allList.push(...list.splice(keep));
      // FREEZE this day's list once (all expiries); later requests read the frozen file
      try {
        const f = snapFile(bh.trade_date);
        if (!fs.existsSync(f) && !eodWindowClosed(now)) {
          fs.writeFileSync(f, JSON.stringify({ index, trade_date: bh.trade_date, source, frozen_at: new Date().toISOString(),
            list: allList.filter((c) => (c.volume || 0) > 0 || (c.oi || 0) > 0) }), { flag: "wx" });
          fs.chmodSync(f, 0o444);
        }
      } catch (e) { if (e.code !== "EEXIST") console.log("most-active freeze:", e.message); }
      day = bh.trade_date;
      for (const c of allList) if (want === "all" || c.expiry === want) list.push(c);
    } else {
      source = "frozen End of Day files";
      for (const f of fs.readdirSync(SNAPSHOT_FOLDER).filter((f) => f.startsWith(index + "_") && f.endsWith(`_${day}.json`))) {
        const e = f.split("_")[1]; if (want !== "all" && e !== want) continue;
        const sdat = readJSON(path.join(SNAPSHOT_FOLDER, f), null); if (sdat && sdat.rows) fromRows(e, sdat.rows);
      }
    }
  } else if (want !== "all") {
    const d = await getChain(index, want, true); source = d.source || ""; fromRows(want, d.rows || []);
  } else {
    // all expiries live: NSE website gives every contract in one call; otherwise the broker, nearest 4 expiries
    try {
      const { list: L } = await nseLiveContracts(index); source = "NSE website";
      for (const m of L) { if (!/option/i.test(m.instrumentType || "")) continue;
        add(fromNseDate(m.expiryDate), num(m.strikePrice), /^c/i.test(m.optionType || "") ? "CE" : "PE",
            { open: pos(m.openPrice), high: pos(m.highPrice), low: pos(m.lowPrice), close: pos(m.lastPrice), ltp: pos(m.lastPrice),
              prev_close: num(m.prevClose), volume: num(m.numberOfContractsTraded), oi: m._oi }); }
    } catch (e) {
      const ex = (await getExpiries(index)).filter((x) => x > now.date || (x === now.date && now.minutes < 930)).slice(0, 4);
      for (const e2 of ex) { try { const d = await getChain(index, e2, true); source = d.source || source; fromRows(e2, d.rows || []); } catch {} }
      note = "All expiries = the nearest 4 expiries, strikes near the money (broker data).";
    }
  }
  const top = Math.max(1, Math.min(50, Number(req.query.top) || 10));
  const rank = (key) => list.filter((c) => c[key] > 0).sort((a, b) => b[key] - a[key]).slice(0, top)
    .map((c) => { const last = c.ltp ?? c.close, chg = last != null && c.prev_close != null ? last - c.prev_close : null;
      return { ...c, last, change: chg, pchange: chg != null && c.prev_close ? (chg / c.prev_close) * 100 : null }; });
  return { index, mode: live ? "live" : "eod", expiry: want, trade_date: day, source, note, lot: LOT_SIZES[index] || 1,
           underlying: null, by_volume: rank("volume"), by_oi: rank("oi"), contracts: list.length };
}));
app.get("/api/candles", wrap((req) => getCandles(String(req.query.symbol || DEFAULT_INDEX), Number(req.query.interval || 5))));
app.get("/vendor/lightweight-charts.js", (req, res) => res.sendFile(path.join(__dirname, "node_modules", "lightweight-charts", "dist", "lightweight-charts.standalone.production.js")));
// ---- MOST ACTIVE STRIKE MIGRATION: during market hours every live chain load records which strikes are
//      the most active (by volume and by OI) for that expiry, at most once a minute, into a small day file.
const TRACK_DIR = path.join(DATA_DIR, "ma_track"); fs.mkdirSync(TRACK_DIR, { recursive: true });
const trackFile = (index, expiry, day) => path.join(TRACK_DIR, `${index}_${expiry}_${day}.json`);
function trackActive(index, expiry, d) {
  const now = istNow();
  if (!marketIsOpen(now) || !d || !d.rows || !d.rows.length) return;
  const best = (side, key) => { let b = null; for (const r of d.rows) { const v = (r[side] || {})[key]; if (v > 0 && (!b || v > b.v)) b = { k: r.strike, v }; } return b; };
  const cv = best("ce", "volume"), pv = best("pe", "volume"), co = best("ce", "oi"), po = best("pe", "oi");
  if (!cv && !pv && !co && !po) return;
  const f = trackFile(index, expiry, now.date), j = readJSON(f, { index, expiry, date: now.date, points: [] });
  const t = now.minutes;                                    // minutes since midnight IST
  if (j.points.length && j.points.at(-1).t === t) return;  // once a minute is enough
  j.points.push({ t, spot: d.spot ?? null, ce_vol: cv && cv.k, pe_vol: pv && pv.k, ce_oi: co && co.k, pe_oi: po && po.k });
  writeJSON(f, j);
}
app.get("/api/chain", wrap(async (req) => {
  const index = indexOk(req.query.index || DEFAULT_INDEX), expiry = expiryOk(req.query.expiry), live = req.query.live === "1";
  const d = await getChain(index, expiry, live);
  if (live) try { trackActive(index, expiry, d); } catch (e) { console.log("track:", e.message); }
  return d;
}));
app.get("/api/matrack", wrap((req) => {
  const index = indexOk(req.query.index || DEFAULT_INDEX), expiry = expiryOk(req.query.expiry);
  const day = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || "") ? req.query.date : istNow().date;
  return readJSON(trackFile(index, expiry, day), { index, expiry, date: day, points: [] });
}));

// ---- broker settings ----
const mask = (v) => (v ? "•".repeat(8) + String(v).slice(-4) : "");
app.get("/settings", (req, res) => {
  const saved = {};
  for (const b of Object.keys(BROKERS)) { saved[b] = {}; for (const [k, , secret] of BROKER_FIELDS[b]) { const v = (SETTINGS[b] || {})[k] || ""; saved[b][k] = secret ? mask(v) : v; } }
  view(res, "settings.njk", { brokers: BROKERS, fields: BROKER_FIELDS, saved, current: BROKER(),
    status: { zerodha: (SETTINGS.zerodha || {}).token_date || "", upstox: (SETTINGS.upstox || {}).token_date || "" },
    msg: req.query.msg || "", today: istNow().date, base_url: baseUrl(req), eod_source: EOD_SOURCE(), live_source: LIVE_SOURCE() });
});
app.post("/api/settings", (req, res) => {
  const b = req.body.broker;
  if (!BROKERS[b]) return res.status(400).json({ error: "unknown broker" });
  SETTINGS.broker = b; const cur = (SETTINGS[b] ||= {});
  if (["nse", "broker"].includes(req.body.eod_source)) SETTINGS.eod_source = req.body.eod_source;
  if (["auto", "broker", "nse"].includes(req.body.live_source)) SETTINGS.live_source = req.body.live_source;
  for (const [k, , secret] of BROKER_FIELDS[b]) {
    const v = String((req.body.fields || {})[k] || "").trim();
    if (secret && v.startsWith("•")) continue;                   // unchanged masked value
    cur[k] = v;
  }
  saveSettings();
  res.json({ ok: true, demo: isDemo(), eod_source: EOD_SOURCE(), live_source: LIVE_SOURCE() });
});
app.get("/api/test", async (req, res) => {
  const lines = [];
  if (isDemo()) lines.push(`Broker (${brokerName()}): not connected yet (missing details, or today's login not done).`);
  else {
    try { const ex = await brokerExpiries(DEFAULT_INDEX); lines.push(`Broker (${brokerName()}): connected. ${ex.length} expiries, nearest ${ex[0] || "-"}.`); }
    catch (e) { lines.push(`Broker (${brokerName()}): FAILED - ${String(e.message).slice(0, 200)}`); }
  }
  try { const ex = await nseLiveExpiries(DEFAULT_INDEX); lines.push(`NSE website (live backup): working. ${ex.length} expiries.`); }
  catch (e) { lines.push(`NSE website (live backup): FAILED - ${String(e.message).slice(0, 200)}`); }
  try { const ex = await nseRecentExpiries(DEFAULT_INDEX); lines.push(`NSE official bhavcopy (End of Day): ${ex.length ? "working. " + ex.length + " expiries." : "no recent file found."}`); }
  catch (e) { lines.push(`NSE official bhavcopy (End of Day): FAILED - ${String(e.message).slice(0, 200)}`); }
  res.json({ ok: true, msg: lines.join("\n") });
});

// ---- Zerodha daily login ----
app.get("/zerodha/login", (req, res) => {
  const key = (SETTINGS.zerodha || {}).api_key;
  if (!key) return res.redirect("/settings?msg=" + encodeURIComponent("Save your Zerodha API key first"));
  res.redirect(`https://kite.zerodha.com/connect/login?v=3&api_key=${encodeURIComponent(key)}`);
});
app.get("/zerodha/callback", async (req, res) => {
  const z = (SETTINGS.zerodha ||= {}), rt = req.query.request_token;
  if (!rt) return res.redirect("/settings?msg=" + encodeURIComponent("Zerodha login was cancelled"));
  const checksum = crypto.createHash("sha256").update((z.api_key || "") + rt + (z.api_secret || "")).digest("hex");
  const r = await fetch(KITE_BASE + "/session/token", { method: "POST", headers: { "X-Kite-Version": "3", "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ api_key: z.api_key || "", request_token: rt, checksum }) });
  const text = await r.text();
  if (r.status !== 200) return res.redirect("/settings?msg=" + encodeURIComponent("Zerodha login failed: " + text.slice(0, 150)));
  Object.assign(z, { access_token: JSON.parse(text).data.access_token, token_date: istNow().date });
  SETTINGS.broker = "zerodha"; saveSettings();
  res.redirect("/settings?msg=" + encodeURIComponent("Zerodha login OK for today"));
});

// ---- Upstox daily login ----
app.get("/upstox/login", (req, res) => {
  const key = (SETTINGS.upstox || {}).api_key;
  if (!key) return res.redirect("/settings?msg=" + encodeURIComponent("Save your Upstox API key first"));
  res.redirect(`https://api.upstox.com/v2/login/authorization/dialog?response_type=code&client_id=${encodeURIComponent(key)}&redirect_uri=${encodeURIComponent(baseUrl(req) + "/upstox/callback")}`);
});
app.get("/upstox/callback", async (req, res) => {
  const u = (SETTINGS.upstox ||= {}), code = req.query.code;
  if (!code) return res.redirect("/settings?msg=" + encodeURIComponent("Upstox login was cancelled"));
  const r = await fetch(UPSTOX_BASE + "/login/authorization/token", { method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code, client_id: u.api_key || "", client_secret: u.api_secret || "",
                                redirect_uri: baseUrl(req) + "/upstox/callback", grant_type: "authorization_code" }) });
  const text = await r.text();
  if (r.status !== 200) return res.redirect("/settings?msg=" + encodeURIComponent("Upstox login failed: " + text.slice(0, 150)));
  Object.assign(u, { access_token: JSON.parse(text).access_token, token_date: istNow().date });
  SETTINGS.broker = "upstox"; saveSettings();
  res.redirect("/settings?msg=" + encodeURIComponent("Upstox login OK for today"));
});

// ---- paper trade ledger ----
app.get("/api/paper", (req, res) => { const t = ledgerLoad(); res.json({ trades: t, overall: overallReview(t) }); });
app.post("/api/paper/open", wrap(async (req) => {
  const b = req.body;
  const legs = (b.legs || []).map((l) => ({ side: l.side === "SELL" ? "SELL" : "BUY", type: l.type === "PE" ? "PE" : "CE",
    strike: Number(l.strike), lots: parseInt(l.lots, 10) || 1, premium: Number(l.premium) || 0 }));
  if (!legs.length) throw new Error("No legs");
  const index = indexOk(b.index), expiry = expiryOk(b.expiry);
  const [d, src] = await chainForTrading(index, expiry), lv = levelsOf(d), lot = parseInt(b.lot, 10) || 1;
  const t = { id: Date.now(), status: "open", index, expiry, lot, legs, note_in: String(b.note || "").trim().slice(0, 2000),
    price_source: src, opened_at: istNow().iso, levels_in: lv, stats: payoffStats(legs, lot, lv.spot || legs[0].strike, lv.gap || 50) };
  t.opinion_in = entryOpinion(t);
  const all = ledgerLoad(); all.push(t); ledgerSave(all);
  return t;
}));
app.get("/api/paper/mtm", wrap(async () => {
  const out = {}, cache = {};
  for (const t of ledgerLoad().filter((t) => t.status === "open")) {
    const key = t.index + "|" + t.expiry;
    if (!cache[key]) { try { cache[key] = await chainForTrading(t.index, t.expiry); } catch (e) { cache[key] = [{ rows: [] }, "error: " + String(e.message).slice(0, 80)]; } }
    const [d, src] = cache[key], prices = t.legs.map((l) => legPrice(d, l));
    const pnl = prices.includes(null) ? null : t.legs.reduce((s, l, i) => s + (l.side === "BUY" ? 1 : -1) * (prices[i] - l.premium) * l.lots * t.lot, 0);
    out[t.id] = { prices, pnl, spot: d.spot, source: src };
  }
  return out;
}));
app.post("/api/paper/close", wrap(async (req) => {
  const all = ledgerLoad(), t = all.find((x) => x.id === req.body.id);
  if (!t || t.status !== "open") throw new Error("Trade not found or already closed");
  const exits = (req.body.exit_prices || []).map(Number);
  if (exits.length !== t.legs.length || exits.some((v) => isNaN(v))) throw new Error("Enter an exit price for every leg.");
  const [d] = await chainForTrading(t.index, t.expiry);
  Object.assign(t, { status: "closed", exit_prices: exits, note_out: String(req.body.note || "").trim().slice(0, 2000),
    closed_at: istNow().iso, levels_out: levelsOf(d),
    pnl: Math.round(t.legs.reduce((s, l, i) => s + (l.side === "BUY" ? 1 : -1) * (exits[i] - l.premium) * l.lots * t.lot, 0) * 100) / 100 });
  t.opinion_out = exitOpinion(t);
  ledgerSave(all);
  return t;
}));
app.post("/api/paper/delete", (req, res) => { ledgerSave(ledgerLoad().filter((t) => t.id !== req.body.id)); res.json({ ok: true }); });

// ---- SNAP OF OPTION CHARTS: one PNG per frozen trading day ----
// The End of Day page draws itself into a PNG (in the browser) and sends it here once per
// index + expiry + trading day. Saved write-once and read-only, like the frozen data.
const snapName = (i, e, d) => `${i}_${e}_${d}.png`;
const SNAP_RE = /^[A-Z]+_\d{4}-\d{2}-\d{2}_\d{4}-\d{2}-\d{2}\.png$/;
const DELETED_FILE = path.join(SNAP_DIR, "deleted.json");    // snaps you deleted: never re-created
const deletedSnaps = () => new Set(readJSON(DELETED_FILE, []));
const snapKeyOk = (q) => INDICES[q.index] && /^\d{4}-\d{2}-\d{2}$/.test(q.expiry || "") && /^\d{4}-\d{2}-\d{2}$/.test(q.date || "");
// Snaps of contracts that have not expired -> "Snap of Option Charts";
// once the expiry date has passed they move to "Expired Contract Snaps" (/snaps/expired).
app.get("/snaps", (req, res) => view(res, "snaps.njk", { ...commonCtx(), expired: false }));
app.get("/snaps/expired", (req, res) => view(res, "snaps.njk", { ...commonCtx(), expired: true }));
app.get("/api/snaps", (req, res) => {
  const list = fs.readdirSync(SNAP_DIR).filter((f) => /^[A-Z]+_\d{4}-\d{2}-\d{2}_\d{4}-\d{2}-\d{2}\.png$/.test(f)).map((f) => {
    const [index, expiry, date] = f.replace(".png", "").split("_");
    return { file: f, index, expiry, date, kb: Math.round(fs.statSync(path.join(SNAP_DIR, f)).size / 1024) };
  }).sort((a, b) => b.date.localeCompare(a.date) || a.index.localeCompare(b.index) || a.expiry.localeCompare(b.expiry));
  const today = istNow().date;
  const now = istNow();                                      // expired once expiry day's market closes (3:30 PM)
  list.forEach((x) => (x.expired = x.expiry < today || (x.expiry === today && now.minutes >= 15 * 60 + 30)));
  const state = req.query.state;                             // "active" / "expired" / (all)
  res.json(state === "active" ? list.filter((x) => !x.expired) : state === "expired" ? list.filter((x) => x.expired) : list);
});
app.get("/api/snaps/has", (req, res) => {
  if (!snapKeyOk(req.query)) return res.status(400).json({ error: "bad key" });
  const n = snapName(req.query.index, req.query.expiry, req.query.date);
  res.json({ has: fs.existsSync(path.join(SNAP_DIR, n)) || deletedSnaps().has(n) });   // deleted = don't make it again
});
app.post("/api/snaps", express.raw({ type: "image/png", limit: "25mb" }), (req, res) => {
  const q = req.query;
  if (!snapKeyOk(q)) return res.status(400).json({ error: "bad key" });
  // only for a trading day that really is frozen on this server
  if (!fs.existsSync(snapshotPath(q.index, q.expiry, q.date))) return res.status(400).json({ error: "that day is not frozen" });
  const buf = req.body;
  if (!Buffer.isBuffer(buf) || buf.length < 100 || buf.readUInt32BE(0) !== 0x89504e47) return res.status(400).json({ error: "not a PNG" });
  if (deletedSnaps().has(snapName(q.index, q.expiry, q.date))) return res.json({ ok: true, deleted: true });
  const f = path.join(SNAP_DIR, snapName(q.index, q.expiry, q.date));
  try { fs.writeFileSync(f, buf, { flag: "wx" }); try { fs.chmodSync(f, 0o444); } catch {} }
  catch (e) { if (e.code === "EEXIST") return res.json({ ok: true, existed: true }); throw e; }
  res.json({ ok: true });
});
// Delete snaps: one picture ({file}) or every snap of one expiry ({index, expiry}).
app.post("/api/snaps/delete", (req, res) => {
  const b = req.body || {};
  let names = [];
  if (b.file) { if (!SNAP_RE.test(b.file)) return res.status(400).json({ error: "bad file" }); names = [b.file]; }
  else if (INDICES[b.index] && /^\d{4}-\d{2}-\d{2}$/.test(b.expiry || "")) names = fs.readdirSync(SNAP_DIR).filter((f) => SNAP_RE.test(f) && f.startsWith(`${b.index}_${b.expiry}_`));
  else return res.status(400).json({ error: "nothing to delete" });
  const del = deletedSnaps();
  let n = 0;
  for (const f of names) {
    const fp = path.join(SNAP_DIR, f);
    if (fs.existsSync(fp)) { fs.unlinkSync(fp); n++; }
    del.add(f);
  }
  writeJSON(DELETED_FILE, [...del]);
  res.json({ ok: true, deleted: n });
});
app.get("/snaps/file/:name", (req, res) => {
  const n = req.params.name;
  if (!/^[A-Z]+_\d{4}-\d{2}-\d{2}_\d{4}-\d{2}-\d{2}\.png$/.test(n)) return res.status(404).end();
  const f = path.join(SNAP_DIR, n);
  if (!fs.existsSync(f)) return res.status(404).end();
  if (req.query.download) res.setHeader("Content-Disposition", `attachment; filename="${n}"`);
  res.sendFile(f);
});
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = (buf) => { let c = 0xffffffff; for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
/** Tiny ZIP writer (files stored without compression - PNGs are already compressed). */
function makeZip(files) {                                    // files: [{name, data(Buffer)}]
  const parts = [], central = []; let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.name), crc = crc32(f.data), size = f.data.length;
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0, 6); lh.writeUInt16LE(0, 8);
    lh.writeUInt32LE(0, 10); lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(size, 18); lh.writeUInt32LE(size, 22); lh.writeUInt16LE(name.length, 26); lh.writeUInt16LE(0, 28);
    parts.push(lh, name, f.data);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0, 8); ch.writeUInt16LE(0, 10);
    ch.writeUInt32LE(0, 12); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(size, 20); ch.writeUInt32LE(size, 24); ch.writeUInt16LE(name.length, 28);
    ch.writeUInt16LE(0, 30); ch.writeUInt16LE(0, 32); ch.writeUInt16LE(0, 34); ch.writeUInt16LE(0, 36); ch.writeUInt32LE(0, 38); ch.writeUInt32LE(offset, 42);
    central.push(ch, name);
    offset += 30 + name.length + size;
  }
  const cd = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(0, 4); end.writeUInt16LE(0, 6); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16); end.writeUInt16LE(0, 20);
  return Buffer.concat([...parts, cd, end]);
}
app.get("/snaps/zip", (req, res) => {
  const { index, expiry } = req.query;
  if (!INDICES[index] || !/^\d{4}-\d{2}-\d{2}$/.test(expiry || "")) return res.status(400).end();
  const names = fs.readdirSync(SNAP_DIR).filter((f) => f.startsWith(`${index}_${expiry}_`) && f.endsWith(".png")).sort();
  if (!names.length) return res.status(404).send("No snaps for that expiry.");
  const zip = makeZip(names.map((n) => ({ name: n, data: fs.readFileSync(path.join(SNAP_DIR, n)) })));
  res.setHeader("Content-Type", "application/zip");
  res.setHeader("Content-Disposition", `attachment; filename="${index}_expiry_${expiry}_snaps.zip"`);
  res.send(zip);
});
app.get("/vendor/html2canvas.min.js", (req, res) => res.sendFile(require.resolve("html2canvas/dist/html2canvas.min.js")));

// ---- start ----
app.listen(PORT, () => {
  console.log(`\n  Option chain web app running on port ${PORT}  (open http://localhost:${PORT})`);
  console.log(`  Broker: ${BROKERS[BROKER()][0]}` + (isDemo() ? "  (not connected - open Broker settings)" : "  (connected)"));
  console.log(`  Data folder: ${DATA_DIR}\n`);
});
