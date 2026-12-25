# Midway design canvas

This folder is a saved copy of the approved design canvas ("Midway website & admin UI"):

- claude.ai artifact: https://claude.ai/artifact/H9DMsESGpFTxNxbcRPiLH8
- artifact slug: `82b7c923-22c8-4cd5-8264-256d0ece38db`

The live site (`src/midway.jsx` + `styles.css`) matches these boards 1:1 at 1280px and 390px, as of 2026-12-20 (canvas version `1797757234-3896`).

## Files

| File | Board | Size |
|---|---|---|
| `Home.dc.html` | Home, desktop | 1280 wide |
| `Home-Mobile.dc.html` | Home, phone | 390 wide, same content as desktop |
| `RV-Park.dc.html` | `/rv-park` page | 1280 wide |
| `Tent-Camping.dc.html` | `/tent-camping` page | 1280 wide |
| `canvas.json` | Board positions and frame sizes (`h` is the frame height shown on the canvas) | |

`Home.dc.html` and `Home-Mobile.dc.html` must stay identical except for the `data-props` preview size. Images are written as `/_blob/<hash>` and are hosted by the artifact; `scripts/canvas-preview.py` maps them to the site's own images.

## One section per screen

The home page shows one section per screen:
- the page follows the scroll, and when you stop between two sections it glides to the one you were heading for;
- one swipe, Arrow, Page Up/Down or Space moves at most one section;
- a section taller than the screen scrolls freely until its end, so nothing is ever out of reach.

The code:
- `useSectionPager` in `src/midway.jsx` does the scrolling on desktop, with the stopping rules in `src/lib/section-scroll.js`;
- on phone it is the browser's own scroll snapping;
- the CSS is in `styles.css` under `html.snap-home`.

On the boards, a screen is a fixed 900px (desktop) or 844px (phone), and the CSS for that lives in the boards' `#root > section` rules. When you add a section:
- keep it to one screen;
- on desktop, check it at 1280x900;
- on phone, booking and Find us are allowed to run taller, and they scroll freely inside.

## Editing the UI next time

1. Make the change in the canvas, or in the site, and then bring the other one into line.
2. If the canvas changed, download the boards again (claude-artifacts `read_file` with `paths`) and copy them over this folder.
3. Preview a board next to the site with the dev server running (`npm run dev`, port 3000):

   ```bash
   mkdir -p public/_canvascheck && python3 scripts/canvas-preview.py design/canvas/Home.dc.html public/_canvascheck/home.html
   ```

   Then open http://localhost:3000/_canvascheck/home.html and compare it with http://localhost:3000/ at 1280 and at 390.
4. Delete `public/_canvascheck/` when you're done. It's in `.gitignore`, so it won't be committed.
5. To change the frame height on the canvas, edit `h` in `canvas.json`, not the `data-props` in the board. Set it to where the footer ends.

Mock-only bits on the boards, which aren't on the site: the payment form says "This is the design mock: nothing is charged", and the dates are fixed. The site fills those from live data.
