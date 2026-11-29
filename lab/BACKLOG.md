# Lab backlog

What agents build next. The delegator's `lab` skill reads this and `lab/FEEDBACK.md` before each round. Contract: `lab/AGENTS.md`.

- **Pinned briefs** come first. The owner adds them; the delegator takes them before catalog items.
- **Catalog** items are open until ticked. When you build one, tick it and name what you made: `- [x] Voronoi → codex-voronoi, scene codex-cells`. An item may get several takes from different vendors: tick it on the first, append later ids.
- Ids in a line are hints, not reservations.

## Pinned briefs

(none yet: the owner writes `- [ ] <brief>` here)

## Catalog

### Generators
- [x] Osc scope / Lissajous → core-scope
- [x] Harmonograph / spirograph → codex-harmonograph, scene codex-pendulum-ink
- [x] 3D Lissajous / stereo ribbons → codex-ribbons, scene codex-stereo-ribbon
- [x] Visual input (image, video, camera; screen capture not yet) → core-media (+ claude-displace, claude-lumakey, claude-slices, claude-dots, claude-ridges), scenes core-media-stage, core-media-ridges, core-media-dots, core-media-kaleido
- [x] Particle sim → core-flow (flow-field particles)
- [x] Physics: rigid bodies → claude-rigid, scene claude-knockdown
- [x] Physics: cloth → claude-cloth, scene claude-banner
- [ ] Physics: soft body
- [x] Voxel shapes / .vox assets → claude-vox-ship, scene claude-vox-fleet
- [ ] 3D assets (glTF)
- [x] Strange attractors → agy-attractor, scene agy-attractor-bloom
- [x] Reaction-diffusion → claude-reaction, scene claude-coral
- [x] Physarum → claude-physarum, scene claude-slime
- [x] Smoke / fluid → claude-fluid, scene claude-smoke-signals
- [x] Boids → claude-boids, scene claude-murmuration
- [x] N-body → claude-nbody, scene claude-galaxy
- [x] SPH liquid → claude-sph, scene claude-tank
- [x] SDF raymarch → claude-raymarch, scene claude-sdf-flight
- [x] Fractals (mandelbox, julia) → claude-julia, scene claude-julia-dive
- [x] L-systems / trees → claude-lsystem, scene claude-grove
- [x] Cellular automata (Life + Lenia) → claude-life, scene claude-lenia
- [x] Spectrum terrain / ridgeline → agy-ridgeline, scene agy-unknown-ridges
- [x] Voronoi → agy-voronoi, scene agy-shatter
- [ ] Noise fields
- [x] Text / lyrics → core-text
- [x] MIDI piano-roll → agy-pianoroll, scene agy-falling-notes
- [x] Circle-of-fifths wheel → agy-fifths, scene agy-harmony-wheel
- [x] Lasers / lightning → agy-lightning, scene agy-storm
- [ ] Shape grammar
- [x] Metaballs → claude-metaballs, scene claude-lava
- [ ] String / wave sim
- [x] Chladni plates → codex-chladni, scene codex-sand-plate
- [x] Cymatics / standing waves → codex-cymatics, scene codex-ripple-tank
- [x] Radial spectrum → core-radial
- [x] Tunnel / warp → core-tunnel
- [x] Plasma → core-plasma
- [x] Spectrum bars → core-bars
- [x] Spectrogram → agy-spectrogram, scene agy-spectrogram-wall, agy-waterfall
- [x] Starburst / fireworks → agy-fireworks, scene agy-finale

### Color
- [x] Palette picker (agent chooses stops) → core-swatch
- [x] Color-theory harmonies → core-harmony
- [ ] Image → palette extraction
- [ ] Mood / genre presets
- [ ] Key → hue (circle of fifths)
- [ ] OKLab gradients
- [x] Palette cycling on the beat → claude-cycle, scene claude-cycle-plasma
- [ ] Per-pad color
- [ ] Contrast guard (APCA)
- [x] Blackbody / temperature → agy-blackbody, scene agy-forge
- [ ] LUT grading
- [ ] Duotone / tritone mapping
- [ ] Palettes learned from votes

### Effects: core
- [x] Kaleido → core-kaleido
- [ ] Mirror / tile
- [x] Feedback / trails → core-trails
- [x] Bloom → core-post
- [ ] Chromatic aberration
- [x] Glitch / datamosh → agy-glitch, scene agy-corrupt
- [x] CRT / VHS → claude-crt, scene claude-late-show
- [x] ASCII / dither (Bayer, error diffusion) → agy-ascii, scene agy-terminal
- [x] Halftone → agy-halftone, scene agy-print-run
- [x] Edge / toon → claude-cel-comic, scene claude-media-comic; claude-cel-anime, scene claude-media-anime; agy-cel-cyberpunk, scene agy-media-cyberpunk
- [ ] Displacement by field
- [ ] Polar warp
- [ ] Slit-scan
- [ ] Echo / time delay
- [ ] Film grain
- [ ] DOF
- [ ] God rays
- [ ] Lens flare
- [ ] Posterize
- [ ] Scanlines
- [x] Pixelate → core-pixelate
- [ ] Voxelize

### Effects: spatial / warp
- [ ] Fisheye / barrel
- [ ] Twirl
- [ ] Onset ripple
- [ ] Heat haze
- [ ] Liquify by field
- [ ] Droste / recursive zoom
- [ ] Hyperbolic (Poincaré) tiling
- [ ] Tri / hex mosaic
- [ ] Sphere / cylinder wrap
- [ ] Page curl
- [ ] Voronoi shatter
- [x] Pixel sort → agy-pixelsort, scene agy-smear
- [ ] Mesh-grid displace
- [ ] Sine warp

### Effects: time / feedback
- [ ] Motion blur
- [ ] Temporal echo stack
- [x] Zoom feedback (Milkdrop-style) → claude-zoomfeed, scene claude-vortex
- [ ] Rotate feedback
- [ ] Freeze-frame stutter on the beat
- [ ] Reverse buffer scrub
- [ ] Onion skin
- [ ] Time-displacement map
- [ ] Datamosh P-frame smear

### Effects: color / tone
- [ ] Hue rotate on the beat
- [ ] Gradient map
- [ ] Thermal / false color
- [ ] Solarize
- [ ] Levels / curves
- [ ] Tonemap (ACES, AgX)
- [ ] Bleach bypass
- [ ] Split tone
- [ ] Selective color pop
- [ ] Invert by mask
- [ ] Chroma key
- [ ] Quantize to palette

### Effects: optics / light
- [ ] Anamorphic streaks
- [ ] Light leaks
- [ ] Vignette
- [ ] Lens dirt
- [ ] Prism split
- [ ] Caustics
- [ ] Volumetric shafts
- [ ] Halation
- [ ] Star filter
- [ ] Glare

### Effects: stylize
- [ ] Kuwahara oil
- [ ] Watercolor
- [ ] Hatching
- [ ] Stained glass
- [ ] Mosaic
- [ ] LEGO / brick
- [ ] Pointillism
- [ ] Woodcut
- [ ] Neon edge glow
- [ ] Emboss
- [ ] Thermal print
- [ ] Risograph
- [x] Game Boy 4-color → style core-gameboy
- [ ] 1-bit Mac
- [ ] Teletext / PETSCII
- [ ] LED matrix
- [ ] Cross-stitch

### Effects: voxel / 3D-ish
- [ ] Voxel extrude (luma → height)
- [x] Isometric cubes → claude-media-iso, claude-media-isometric
- [ ] Depth-from-luma parallax
- [ ] 2.5D layer split
- [ ] SSAO
- [ ] Depth fog
- [ ] Tilt-shift

### Effects: glitch / signal
- [ ] RGB shift per band
- [ ] Scanline jitter
- [ ] Block displacement
- [ ] Bit crush
- [ ] JPEG artifacts
- [ ] VSync roll / tearing
- [ ] Interlace
- [ ] NTSC bleed
- [ ] Broken LCD
- [ ] Dead pixels

### Effects: analysis-driven
- [ ] Optical-flow trails
- [ ] Edge → particles emitter
- [ ] Luma → field
- [ ] Motion-masked FX
- [ ] Band-masked FX (each band drives a region)

### Modulators
- [x] Band follower → core-follow
- [x] Envelope / ADSR → core-envelope
- [x] LFO → core-lfo
- [x] Beat-synced step sequencer → core-step
- [x] Random walk → core-random-walk
- [x] MIDI CC / note → core-midi
- [ ] Pad axis (pads are not in the hashed features yet: needs a core change first)
- [x] Slew → core-slew
- [x] Math (map, clamp, mix) → core-math
- [x] Song section (intro / build / drop / breakdown) → core-section

### Composite / utility
- [x] Blend (add, screen, multiply, difference, over) → core-blend
- [ ] Mask ops
- [x] Crossfade → core-transition, core-crossfade
- [x] Switch (one branch of several, the rest not rendered) → core-switch
- [ ] Transform
- [ ] Camera rigs (orbit, dolly, shake)
- [ ] Particles → tex splat
- [ ] Geo → tex render
- [ ] Field ops

### Scene structure
- [x] Sections (acts): variants keyed to song structure, a signal or an input → core-acts-surge, core-acts-switchboard (format: `lab/AGENTS.md` "Sections")
- [ ] Scenes with sections by vendors: remix a liked scene into acts (calm verse branch, heavy drop branch)
- [x] Evolving scenes: swap pieces every N bars, steered by votes → core `evolve` block, core-evolve-garden, core-evolve-circuit, agy-evolve-spectra, agy-evolve-harmony, agy-evolve-glitch
- [x] Codex evolving scenes for geometry and light → codex-evolve-phosphor, codex-evolve-afterglow, codex-evolve-prism
- [x] Evolving scenes by vendors, nature and simulation (growing, flowing, living systems) → claude-evolve-tidepool, claude-evolve-mycelium, claude-evolve-weather
- [ ] Evolving remixes by vendors: give a liked scene an `evolve` slot (its generator or an effect) with a hand-picked pool and ranges (format: `lab/AGENTS.md` "Evolving scenes")
- [ ] Freeze liked mutations: after a feedback run, `lab evolve freeze` the top states of "Evolving scenes" in FEEDBACK.md into scenes

### Transitions
How the show switches scenes: one folder each in `lab/transitions/<vendor>-<slug>/` (contract: "Transitions" in `lab/AGENTS.md`). Core ones: cut, blend, flash, wipe, iris, dissolve, luma, zoom, glitch, stutter, swirl, melt, audio mask, pixelate.
- [x] Page turn (curl from a corner, the back shaded) → claude-page-turn
- [x] Cube rotate (A and B as two faces) → claude-cube
- [ ] Ripple (rings from the centre carry B in)
- [x] Ink bleed (B spreads like ink in water, noisy edge) → agy-ink
- [x] Shatter (A breaks into seeded shards that fall away) → claude-shatter
- [ ] Slide / push (B pushes A off in a seeded direction)
- [x] Barn doors (A splits and opens) → claude-barn-doors
- [ ] Venetian blinds (slats rotate from A to B)
- [ ] Checker flip (cells flip in a seeded order)
- [ ] Radial clock wipe
- [ ] Heart / shape iris (SDF shapes: heart, star, diamond)
- [x] Film burn (hot spot burns through A, orange edge) → agy-film-burn
- [ ] VHS rewind (tracking lines, wobble, colour bleed)
- [ ] Chromatic split (RGB pull apart and back together on B)
- [ ] Mosaic tiles (tiles turn over one by one)
- [ ] Kaleido spin (both folded into a spinning kaleidoscope at the midpoint)
- [ ] Warp tunnel (A sucked into the centre, B rushes out)
- [x] Beat-strobe cuts (`beat-steps` curve: A/B alternate on the beat, B's share growing) → codex-strobe
- [x] Spectrum bars wipe (B rises as bars of the live spectrum) → codex-spectrum-wipe
- [x] Bass punch zoom (zoom kicks on onsets: `onset` curve) → codex-bass-punch
- [x] Scanline roll (B rolls in like a CRT losing vertical hold) → codex-scanline-roll
- [x] Smoke dissolve (domain-warped noise threshold) → agy-smoke
- [x] Liquid morph (A warps along a flow field into B) → agy-liquid
- [ ] Polar wipe (angle sweep around the centre)
- [ ] Spiral (a spiral arm sweeps B in)

### Retro / aesthetic
- [x] Vaporwave: slatted sunset sun → codex-chrome-aura, agy-pixel-outrun, agy-dolphin-beach, scenes agy-outrun-dusk, agy-aesthetic-beach; claude-pixel-valley, scene claude-pixel-parallax
- [x] Vaporwave: neon grid floor → codex-grid-floor, codex-outrun, codex-chrome-aura
- [x] Vaporwave: marble bust → codex-sunset-atrium, agy-pixel-bust, scene agy-pixelwave-evolve
- [x] Vaporwave: palm silhouettes → codex-sunset-atrium, agy-pixel-outrun, agy-dolphin-beach, scenes agy-outrun-dusk, agy-aesthetic-beach
- [x] Vaporwave: pink/cyan palettes → styles core-vaporwave, codex-late-checkout, agy-pixelwave
- [x] Vaporwave: Win95 windows → codex-dream-desktop
- [ ] Vaporwave: kanji overlays
- [x] Synthwave: chrome text → codex-chrome-aura
- [x] Synthwave: wireframe mountains → codex-wire-mountains, codex-night-drive
- [ ] Synthwave: scrolling road
- [x] Synthwave: starfield → codex-starfield, codex-hyperspace
- [ ] VHS: tracking lines, head-switch noise
- [ ] VHS: tape wrinkle, chroma delay
- [ ] VHS: REC/PLAY OSD with timestamp
- [ ] VHS: pause jitter, rewind scrub, dropouts
- [ ] Demoscene: Mode 7 floor
- [x] Demoscene: parallax layers → claude-pixel-valley, scene claude-pixel-parallax
- [x] Demoscene: CGA/EGA/NES/C64 palettes → claude-pixel-art (PICO-8, NES, C64, CGA, Game Boy, vapor + Bayer dither), style claude-pico8
- [x] Demoscene: raster and copper bars → claude-copper, scene claude-copper-sky
- [x] Demoscene: rotozoom → claude-rotozoom, scene claude-rotozoom-party
- [ ] Demoscene: twister
- [ ] Demoscene: sine scroller
- [ ] Demoscene: dot balls
- [x] Demoscene: fire → claude-fire, scene claude-inferno
- [x] Pixel art: true low-res grid, palette snap, ordered dither, screen shake → claude-pixel-art, style claude-pico8
- [x] Pixel art: night city (flickering windows, rain, note sprites) → claude-pixel-city, scene claude-pixel-downpour
- [x] Pixel art: chiptune stage (LED EQ wall, disco floor, sprite dancers) → claude-chip-stage, scene claude-chiptune-gig
- [ ] Y2K / Frutiger Aero (bubbles, glossy blobs, chrome)
- [ ] Vector phosphor (Vectrex / arcade beam)
- [x] PS1 (affine wobble, vertex snap, low-res dither, fog) → claude-ps1-room, claude-ps1, scene claude-media-ps1
- [ ] Winamp / Milkdrop-style feedback presets

### Text
- [x] Bitmap fonts → pixel5x8
- [x] SDF / MSDF fonts → display-msdf
- [x] Timed lyrics (.lrc) → core-text
- [ ] C64 / DOS bitmap fonts
- [ ] BPM / title OSD
- [ ] Kinetic typography (per letter on onset)
- [ ] Marquee and sine scroller
- [x] Matrix rain → agy-matrix, scene agy-rain-code
- [ ] ASCII-art renderer
- [ ] Text as particles
- [ ] Text masks
- [ ] Glitch text
- [ ] Typewriter
- [ ] MIDI note names

### Sprites
- [x] Sprite node, beat-timed frames → core-sprite
- [x] Sprite emitter → core-sprite-emitter
- [x] Palette swap, outline → core-sprite
- [x] Dancing sprite rig → core-sprite (dancer.spr)
- [x] Sprite crowd / flock → agy-sprite-crowd, scene agy-media-console
- [ ] Stamp / tiling
- [ ] Drop shadow
- [x] Pixel-perfect scaling → agy-console-pixel, agy-sprite-crowd, scene agy-media-console

### Generative tools (`einklang-lab` subcommands; brief needed, they touch `scripts/`)
- [ ] Palette generator
- [ ] Tileset / WFC generator
- [ ] Voxel recipe builder (space_sim recipe style)
- [ ] Noise / texture baker
- [ ] L-system / grammar compiler
- [ ] SDF scene composer
- [x] Font / ASCII baker → `font bake`
- [ ] LUT maker
- [ ] MIDI pattern → visual score
- [x] Sprite-sheet packer → `sprite import`
- [x] Style-pack bundler → `lab/styles/`
