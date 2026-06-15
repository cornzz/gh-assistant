# GitHub: Load All PR Comments

A tiny Firefox extension. Click its toolbar button on a GitHub pull request and
it keeps clicking the **Load more…** button (`.ajax-pagination-btn`) once per
second until every comment in the timeline is loaded.

## Load it in Firefox (temporary)

1. Go to `about:debugging#/runtime/this-firefox`
2. Click **Load Temporary Add-on…**
3. Select the `manifest.json` file in this folder.

The button appears in the toolbar. Open a PR, click it, done. Temporary add-ons
are removed when Firefox restarts — reload the same way next time.

## Load it in Chrome (unpacked)

1. Go to `chrome://extensions`
2. Toggle **Developer mode** on (top-right).
3. Click **Load unpacked** and select this whole folder (not a single file).

Pin the icon from the puzzle-piece menu if you want it always visible. Unpacked
extensions persist across restarts but show a "Developer mode extensions"
warning on startup — that's normal.

Chrome will print two harmless warnings when loading: one about the
`background.scripts` key and one about `browser_specific_settings`. Both exist
so the same folder also works in Firefox; Chrome ignores them and uses
`service_worker` instead. The extension works fine.

> Same folder works in both browsers — Firefox uses `background.scripts`,
> Chrome uses `background.service_worker`, and the code uses the `chrome.*` API
> namespace (supported by both).

## Make it permanent (optional)

Temporary loading is fine for personal use. To install it persistently you'd
need to package and sign it via [AMO](https://addons.mozilla.org/developers/)
(`web-ext sign`), since Firefox release builds require signed extensions.

## Files

- `manifest.json` — extension manifest (MV3, works in Firefox + Chrome)
- `background.js` — toolbar click → spins the icon, injects the loader, restores the icon when done
- `icon-48.png`, `icon-96.png` — default toolbar icon (Chrome needs raster, not SVG)
- `spin-0.png` … `spin-7.png` — spinner frames shown while comments load
- `icon.svg` — icon source
