# Swell Journal

Log a surf session on your phone and it lands in a Google Sheet. The sheet then fills in the conditions for that session by itself: DoT WA buoy swell, DoT tide predictions and BOM wind.

*Log your sesh. Chalk it up as research.*

```
phone (docs/index.html on GitHub Pages)
   │  POST session row (needs your app key)
   ▼
Google Apps Script web app (apps-script/Code.gs, bound to your sheet)
   │  appends row → Sheet1
   │  hourly trigger: fillConditions()
   ▼
AODN THREDDS (DoT wave buoys) · DoT tide tables (Tides tab) · BOM observations (Open-Meteo fallback)
```

## What's in here

| Path | What it is |
|---|---|
| `docs/config.js` | Your sheet's web app URL and app key, so every phone connects without setup. |
| `docs/index.html` | The phone app: one self-contained page. Log, Sessions and Insights tabs, splash page, settings. |
| `docs/*.jpg`, `docs/icon-*.png`, `docs/manifest.webmanifest` | Splash photo, background tile and home-screen icon. |
| `apps-script/Code.gs` | The sheet's backend: the web app the phone talks to (`doPost`), plus the hourly auto-fill (`fillConditions`). |
| `apps-script/TideTable-Import.gs` | One-off: writes the DoT tide predictions (Nov 2026 to Dec 2027; Two Rocks, Hillarys, Fremantle, Mandurah, Cowaramup Bay, Augusta) into a **Tides** tab. Run once, then delete it. |
| `apps-script/appsscript.json` | Apps Script manifest (time zone, permissions, web app settings). |

## Set up (about 15 minutes, once)

### 1. The sheet and its script

1. Open your Google Sheet (any sheet works; it uses the tab called `Sheet1`).
2. Go to **Extensions → Apps Script**.
3. Replace the code in `Code.gs` with `apps-script/Code.gs` from this repo.
4. Add a second file with **+ → Script**, name it `TideTable-Import`, and paste in `apps-script/TideTable-Import.gs`.
5. Click **Save**, then run **copyTideTablesToSheet** once. A **Tides** tab appears with one row per high/low water. You can then delete the `TideTable-Import` file.
6. In the function dropdown on the toolbar, pick **setupWebApp** and click **Run**, then allow the permissions. The Execution log prints your **app key**; copy it.
7. Pick **selfTest** and click **Run** to check that the tide tables and data sources are reachable.
8. Reload the sheet. A **Swell Journal** menu appears; choose **Turn on hourly auto-fill**.

### 2. Publish the web app

1. In the Apps Script editor, go to **Deploy → New deployment**, choose the gear icon and select **Web app**.
2. Set **Execute as: Me** and **Who has access: Anyone**.
3. Click **Deploy** and copy the **Web app URL**. It ends in `/exec`.

"Anyone" is needed so your phone can reach the web app without a Google sign-in. Every request must also carry the app key, so without the key nobody can read or add rows.

If you change `Code.gs` later, go to **Deploy → Manage deployments → Edit → Version: New version** so the URL stays the same. If the new code needs new permissions (photos need Google Drive), run any function once in the editor first, e.g. `setupWebApp`, and click Allow.

### 3. Host the phone app

1. Push this repo to GitHub.
2. Go to **Settings → Pages → Build and deployment**, set **Source: Deploy from a branch**, **Branch: `main`**, **Folder: `/docs`**.
3. After a minute the app is live at `https://<you>.github.io/<repo>/`.
4. Open `docs/config.js` in the repo (pencil icon to edit), paste the **web app URL** and **app key** between the quotes, and commit. Every phone that opens the app is then connected automatically, with no setup.
5. Add it to your home screen: Share → Add to Home Screen.

`config.js` is public along with the rest of the site, so anyone who finds the address can add and read sessions. If you'd rather keep that private, leave `config.js` blank and enter the URL and key on each phone under **Insights → Settings** instead (stored on that phone only).

## How it behaves

- **Saving:** the session goes straight to the sheet. If there's no signal, it's kept on the phone and sent the next time you open the app (or tap **Retry**). Retries never create duplicate rows.
- **Conditions:** the hourly auto-fill waits until an hour after the session ends, then fills:
  - **Tide** (m above Chart Datum / LAT, rising or falling, low/mid/high) from the DoT predictions in the **Tides** tab.
  - **Swell** (Hs, Hmax, Tp, direction, average wave energy and power) from the nearest DoT buoy on AODN THREDDS. The live feed is patchy, so if nothing falls within ±3 h it waits up to 36 h before settling for the nearest reading within 12 h.
  - **Wind** (average, gust, direction it blows from) from BOM station observations. BOM only keeps about 72 h; if it misses that or blocks Google's servers, it uses Open-Meteo model wind and labels it "– model".
- **Names:** each phone asks for the surfer's name once and remembers it. It goes in column AJ and shows on every session card.
- **Photos:** use **Take photo** (opens the camera) or **From gallery** (pick one or several) when you log a session, or later on any session card. Photos taken with no signal are kept on the phone and upload automatically once the session is in the sheet. Each photo is shrunk to about 1600 px, saved to a Google Drive folder called **Swell Journal photos** (in the Drive of whoever deployed the script), and added to column AK as clickable links (Photo 1, Photo 2, …). If you used an earlier version, run `tidyPhotoLinks` once to convert old plain links. Photos are shared as "anyone with the link can view" so the app can show thumbnails; set `PHOTOS_LINK_SHARED = false` in `Code.gs` to keep them private, in which case the app shows links but no thumbnails for people without access.
- **Your own rows are safe:** the script only writes into empty cells of rows the app added (rows with a session ID in column Z). Rows you type yourself are never touched.

### Sheet columns

| Columns | Contents |
|---|---|
| A–C | date, break, time (e.g. `0730-0930`) |
| D–H | swell height, direction, period, tide (words), wind (words) |
| J | notes |
| L–M | lefts score /10 and "size – waves" (e.g. `Head and a half – Fat, Missing, Other: closing out`) |
| N–O | rights score /10 and "size – waves" |
| P–S | Hmax, wave energy avg (kJ/m²), wave power avg (kW/m), wave direction (°T) |
| T–U | tide (m LAT/CD), DoT tide station |
| V–X | wind avg (kt), gust max (kt), wind direction (from) |
| Y | data sources and notes |
| Z | app session ID |
| AA–AE | buoy swell/total Hs and Tp, raw buoy readings |
| AF | app data used by the script (don't edit) |
| AG–AI | beers, narcotics (Yes/No), narcotics comment |
| AJ | entrant (who logged the session) |
| AK | photos: clickable Photo 1, Photo 2, … links to Google Drive |

Wave energy is E = ρgHs²/16 and wave power is P = ρg²Hs²Te/64π, with Te ≈ 0.9·Tp, ρ = 1025 kg/m³ and g = 9.81 m/s². Both are averaged over the buoy readings in the session window.

## Yearly upkeep

DoT publishes each year's tide predictions as a PDF. The **Tides** tab holds Nov 2026 to Dec 2027. Before 2028, paste the next year's highs and lows at the bottom of the tab (Station, Date YYYY-MM-DD, Time HH:MM AWST, Height m CD/LAT, High/Low). Until you do, sessions get swell and wind but no tide.

## Changing spots

Spots live in the `S` list near the top of the script in `docs/index.html`. Each entry is `[id, name, lat, lon, beach facing °, tide station, buoy, BOM station]`. The facing is the compass direction the beach faces, and it's what the offshore/onshore calculation uses. "Other spot (not listed)…" in the app covers anything else, using the defaults for the area you pick.

## Privacy

GitHub Pages sites are public, so anyone with the link can see the page and its images, including the splash photo. Your session data isn't in the repo; it lives only in your Google Sheet, behind the app key. If you'd rather not publish the photos, swap `docs/splash.jpg` and `docs/gorilla.jpg`, or host from a private repo (Pages on private repos needs a paid GitHub plan).

## Data sources

- Waves: Department of Transport WA wave buoys, real-time parameters via the IMOS/AODN THREDDS server.
- Tides: Department of Transport WA annual tide predictions (Bureau of Meteorology predictions), Chart Datum / LAT.
- Wind: Bureau of Meteorology station observations, falling back to Open-Meteo model wind.
