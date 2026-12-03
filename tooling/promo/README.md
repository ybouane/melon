# Promo banners

Eight 2560×1440 / 2560×1280 banners made from **real screenshots** of Melon (glass style) over a wallpaper, with a headline
in the site's typography (Instrument Serif and Inter, from `assets/fonts`).

```
tooling/promo/render.sh          # captures/*.jpg + promo.html  ->  assets/promo/melon-<n>-<name>-2560x<h>.png
tooling/promo/promo.html#<n>,<h> # the template (n = 1..8, h = 1440 or 1280)
tooling/promo/capture/           # how the screenshots are taken (macOS, needs Screen Recording permission)
```

`captures/`, the wallpapers (`thumb-*.png`) and the rendered `assets/promo/*.png` are not committed: the wallpapers are
other people's artwork and the images are large.

## App Store images (iPhone)

`appstore.html#<1-6>` + `appstore.sh` render the six App Store screenshots (1320×2868, the 6.9" iPhone size) to
`assets/promo/appstore-<n>.png`, in the banners' style: our own pixel-art wallpaper (`wall-*.png`, generated with fal.ai
gpt-image-2.6 from the reference wallpapers' palette, style and layout, every shape redrawn; not committed, large), the serif headline, a real iPhone capture in a
phone frame. The captures go in `captures/phone/<n>.png`: the iPhone 18 Pro Max simulator in demo mode
(`MELON_DEMO=1`, Glass Spaces), driven by `ios/MelonMobileUITests/ScriptedTour.swift` with a step file, status bar set with
`xcrun simctl status_bar <udid> override --time 9:41 --batteryState charged --batteryLevel 100`.

## Taking the screenshots

`capture/run_all.sh` drives an isolated Melon (own profile, `MELON_HOME`, mock Keychain) over a full-display wallpaper and
captures only that instance's windows plus the wallpaper with ScreenCaptureKit (`fullshot.swift`), so none of your other
apps can appear. The Spaces, tabs and tools come from dev-only environment variables:

| Variable | Does |
|---|---|
| `MELON_WINDOW_FRAME=x,y,w,h` | places and sizes an isolated run's window |
| `MELON_PROMO_TABS` | opens real pages as tabs (a leading `*` pins one) |
| `MELON_PROMO_TOOLS` | opens tools side by side, e.g. `editor?path=a.ts;terminal?command=git status;git` |
| `MELON_PROMO_AGENT=<session id>` | imports a Claude session (`CLAUDE_CONFIG_DIR`) and opens it in the Agents tool |
| `MELON_UI_background="glass dark see=0.9"` | the glass look for this run |

The scripts use paths under `/tmp/promo` (sample projects, wallpapers, a fake `ssh` for the remote-server shot); adjust them
for your machine. Keep the Core and the app on an internal disk: macOS asks for permission on every external volume the app
reads.

## Demo video (~30 s)

`video/` builds `assets/promo/melon-demo-30s-1080p.mp4` from the same captures: `video.html#<scene>,<bg|fg>` renders each
scene's screenshot layer (4K, for the push-in) and headline layer (transparent); `build.py` times the scenes to the
voice-over lines (`lines.txt`), crossfades them and mixes the voice over a ducked music bed. The voice and music were
generated with fal.ai (ElevenLabs TTS "Brian", CassetteAI music); put your own key in `.falkey` next to the files, never
in the repo.

## Animated demo (v2, ~29 s, 1080p60)

`video2/` is a frame-by-frame animation, not a slideshow: `anim.html` draws the whole film at any time `t` (Melon window
mock with real backdrop-filter glass, real favicons, real site screenshots from `sites.mjs`, and the tool panes, server
popover and phone cropped from real Melon/iOS captures). `render.mjs` drives headless Chrome over the DevTools protocol
(`cdp.mjs`, no dependencies) to write 60 fps frames; `mix.py` lays the voice lines (`lines.txt`, ElevenLabs "Jessica" via
fal.ai) on their cues, ducks a CassetteAI music bed under them, adds whoosh/pop/riser effects and normalizes to −14 LUFS.
Assets (captures, screenshots, audio) live outside the repo under `/tmp/promo/v2/a`.

### v3 (4K60, motion-blurred)

`anim3.html` adds a keyframed 3D camera (perspective + rotateX/Y + scale around a focus point), float-only
`translate3d` animation on composited layers, Melon's real sidebar icons and split rows, and glass that stays frosted
under 3D (a pre-blurred wallpaper mapped through the inverse camera, since Chrome drops `backdrop-filter` inside 3D
transforms). `render4k.mjs <worker> <workers>` renders each 4K60 frame from 8 temporal samples across a 180° shutter,
each captured at 8K (2× supersampling), blended and Lanczos-downscaled; run 6 workers in parallel (~30 min).

### v4

One continuous voice take (ElevenLabs v3 "Brian" via fal.ai, with word timestamps). Long pauses are trimmed and the
scene cues (`vo3/cues.json`) come from the word times, so the animation follows the read. Tool panes and the
connection popover are rebuilt as vector HTML (`panes.js`, matched to real captures with `compare.mjs`) and site
screenshots are taken at 4× (`sites.mjs`), so nothing is a bitmap that gets upscaled by the camera. The audio is the
voice plus a licensed music track at a low level, with no sound effects.

### v5

Chrome rasterizes an element under a `perspective()` 3D transform at roughly 1× its layout size and then scales that
bitmap, so device-scale supersampling never reaches it and zoomed shots go pixelated. `anim5.html` lays the window and
phone out at `zoom: 5` inside an unzoomed camera wrapper and folds `1/5` into the camera scale: same framing, 5× the
raster detail. `render4k.mjs` also checks each frame that the tab is still on the film page (one worker once drifted
to another page and captured it).
