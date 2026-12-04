# RIFTSONG

A vaporwave side-scroller where your upgrades are the soundtrack. Three
stacks — weapon, armor, and skill — level up from XP shards and each one plays
a layer of the live generative score. The run is endless: each sector gets
harder and the arrangement gets more layered.

## Run it

ES modules need a local server; opening `index.html` directly with `file://`
will not load the game.

```bash
# from this folder
python -m http.server 5173
```

Then open <http://localhost:5173>.

Any static file server works. `npm start` is also provided as a shortcut for
`python -m http.server 5173`.

## Controls

| Key | Action |
| --- | --- |
| A / D or ← / → | Move |
| W / Space / ↑ | Jump; press again midair to double jump |
| K | Use skill |
| H | Toggle help overlay (controls, skill, HP recovery) |
| P / Esc | Pause |
| M | Mute |
| R | Restart after a run ends |

## How the music works

Genre: **EDM / dubstep / rave**. Minimal dark harmony over long phrase
structure, parallel "rave" stabs, pedal tones, gameplay-driven tension and
release.

- On a **16th-note grid**.
- **Per-run key + dark mode.** Every new game rolls a fresh 32-bit music seed
  (independent of the monster/level seed) and picks a **key from D / E / F /
  F#** (weighted toward D/E/F so the sub sits in the **35–45 Hz** pocket) and a
  mode: **natural minor (Aeolian)** or **Phrygian** (b2 tension). Re-rolls
  integer **112–152 BPM** (tempo stays fixed per run), per-stack
  scales/instruments/motifs, swing, delay, reverb, saturation, and other
  per-run production. The HUD shows key + mode + BPM.
- **Per-sector style rotation:** each sector rotates **RAVE → DUBSTEP →
  TRANCE** (seeded start), sharing the run key + tempo. Style changes harmony,
  drum feel, bass, and drop character.
- **16-bar progressions** built from minimal **4-bar harmonic cells** (one
  chord per bar), two seeded variants per style. Cells are **pedal-root** /
  **parallel minor** moves, not classical voice leading. The HUD shows the
  style, current cell, and `bar n/16`.
- **Beat mixing:** rave = four-on-the-floor + clap 2&4 + offbeat open hats;
  dubstep = **half-time** kick-1/snare-3 with space around the snare + growl
  bass; trance = four-on-floor + rolling bass + denser hats. **Pedal-tone
  sub** anchored to `tonic - 24` with a mid-bass octave on drops; parallel
  minor stabs; b7/b9 on pads. Dirty rave production: saturated saw-based
  synths, filter-swept transients, sub-bass reinforcement, kick clicks, and
  saturated chord stabs.

**Instrumentation = frequency roles + synthesis** (not acoustic instruments).
Every element occupies a distinct band; synthesis picks the patch. The voice
palette is intentionally limited to **`saw`, `sub`, `arp`, `reese`, `growl`,
`hoover`, `supersaw`, `acid`, and `stab`**; the old bell/glass/pluck/vox/pulse/
square voices have been removed.
- **Sub-bass 20–60 Hz:** clean dry mono `subOut` (sine/triangle, no
  filter/drive/delay/reverb) anchored to `tonic - 24`.
- **Mid-bass 60–250 Hz:** separate **Reese** (3 detuned sawtooths + slow
  movement) and **FM/wavetable growl** (`fm`/`fmRatio` + `wobble` filter LFO +
  `drive`, dubstep); mid octave on small speakers. `role:'sub'/'bass'`
  reduces FX on low voices.
- **Rave / lead / chord:** **Hoover** (pitch-swept, detuned, `q`, `fm`),
  **Supersaw** (7 detuned saws, trance), **Acid 303** (high `q`, `cutoff`,
  `slide`, `accent`, `drive`), **rave stab** (`stab`, short `sustain≈0`,
  detuned; parallel minor `[0,3,7]`).
- **Drums:** **TR-808** vs **TR-909** kicks (`_kickStyle`); TR-909 snare;
  **layered dubstep snare** (~200 Hz compressed noise + pitch-dropped tom);
  808 cowbell; `_snareRoll`, `_riser`, `_crash`, `_shimmer`. Per-style kit:
  rave = 909, dubstep = 808 + heavy 200 Hz snare, trance = 909.
- **Ear candy / functional layering:** filtered white-noise risers + sweeps
  gluing transitions, pitch-drop tom before snare, `_callResponse`, shimmer.
- **Gameplay-driven tension/release:** as resonance climbs (60→100) a **build**
  low-passes the low end, thins hats, adds a snare roll + rising riser; at
  **100 resonance** a bar-quantized **DROP** fires (style-specific) for the
  **CHORUS** (9s); afterward a 2-bar **breakdown**, then groove.
- **Call & response** in drops: gritty call on even bars answered by a high
  laser on odd bars; growl on 1 answered by laser on 4.
- **CHORUS** utility: shimmer + **+20% move speed, 20% damage reduction, 2x
  skill recovery** (not damage). Drop is separate from the gameplay buffs.
- **Per-run BPM is normalized:** weapon damage scaled by `128 / BPM`.
- **Weapon** = lead motif
- **Armor** = bass + pad
- **Skill** = arpeggio
- Each stack is generated from its own seeded stream, so its musical identity
  stays stable for the run.
- Stack levels gradually raise note density, harmonic colour, and FX/production
  polish; tiers change every 3 levels. The HUD shows each stack's level, XP
  bar, and current combat signature.
- Killing monsters drops **W / A / S shards**; there are no free ground items.
  Shards magnetise to the player; no inventory management, just momentum.
  Normal kills have a **75% drop chance**; tough enemies always drop 3 shards.
- Level-ups rewrite that stack's arrangement immediately, so the song grows
  with the build, one layer at a time.
- **Rhythm-only beat:** attacks landed on the beat do **no extra damage**.
  The beat drives visuals, a combo streak, and resonance; every 4th beat is a
  **DOWNBEAT** flourish. Combo does not multiply damage.
- At 100 resonance the track enters a **CHORUS**: a shimmer layer plays, plus
  **+20% move speed, 20% damage reduction, and 2x skill recovery** for 9s. It
  is not a damage boost.
- **Per-run BPM is normalized:** weapon damage is scaled by `128 / BPM` so a
  faster tempo does not make combat trivially easier.

## Audio engine robustness

The engine keeps up with deep sectors and huge hordes without crackling,
dropouts, or collapsing:

- **Voice budget:** every live voice is counted. Under load the synths use
  fewer unison oscillators, then the decorative layers (counter-line, shimmer)
  drop out. SFX are refused when their budget is full; core music never is.
- **Per-effect rate limits:** each sound effect has a minimum gap and a cap
  on how many can ring at once, so a horde clear plays as a dense burst
  instead of dozens of stacked copies.
- **Fault isolation:** each music layer and SFX is wrapped so one bad note is
  logged and skipped instead of wedging the sequencer; non-finite values are
  dropped before they reach an AudioParam.
- **Scheduler:** steps already in the past are skipped (bar-level arrangement
  state still advances) rather than fired all at once; lookahead stretches up
  to 0.6 s when frames stall and shrinks back afterward.
- **Watchdog:** a closed or frozen AudioContext is rebuilt automatically.
- **Mix safety:** SFX run on their own bus below the music, and a soft clipper
  after the limiter keeps the output under 0 dBFS. Mute fades instead of
  clicking.
- **Efficiency:** shared kick saturators, a cached riser buffer, and finished
  voices disconnect their nodes right away.
- Per-run delay feedback is now actually applied.
- `game.audio.stats` in the console shows dropped SFX, skipped steps,
  recoveries, errors, and peak load.

## Endless sectors

- Clearing the Rift Warden opens a rift portal. Step into it to descend to the
  next sector.
- Each sector rerolls the platform layout and enemy mix while keeping your
  stacks and their levels.
- Enemy HP scales `1.16^(sector-1)`, damage `1 + 0.16(sector-1)` (cap 3.2),
  speed `1 + 0.035(sector-1)` (cap 1.5); the boss gains wider bullet spreads
  and extra adds.
- The audio arrangement opens up slowly with depth; full intensity at sector
  13: offbeat stabs join first, then a high counter-line and busier percussion.
- **Moderate Risk of Rain 1-style pacing:** roughly one stack level per sector
  early, XP cost `round(8 + 5(L-1) + 0.5(L-1)^2)`, then horde size outpaces
  power in deep endless sectors.
- **Survivors-style escalation:** every sector multiplies enemy count by
  **1.5**, rounded up, with no horde-size cap.
- The run ends only when you do. The summary records sector reached and your
  best depth.

## Aesthetic

Vaporwave sunset palette: purple-to-pink sky, striped chrome sun, neon horizon
grid, magenta/cyan platform edges, chrome title treatment, and CRT scanlines.
The renderer uses **16-bit-style pixel art**: pixel-perfect scaling, richer
color shading, dark outlines, separate highlight/shadow bands, and layered
terrain, without changing collision boxes or sprite gameplay sizes.

## Vertical slice

- One scrolling world per sector with randomized one-way platforms and a
  double jump for high routes.
- Eight enemy archetypes: crawler, flyer, brute, spitter, charger, orbiter,
  turret, and the Rift Warden boss.
  - Flyers now chase vertically but hold a flat hover on your shot line with a
    tiny bob; basic shots have gentle aim-assist toward airborne enemies.
  - Chargers wind up, telegraph, and dash across the ground.
  - Orbiters circle the player and fire while repositioning; they hold fire
    while nearly directly overhead.
  - Turrets lock on and fire three-shot fans.
  - The Rift Warden hovers on a stable band and pauses drift during a
    telegraphed aim window before each volley.
- Three persistent stacks replace discrete loot. Only killed monsters drop
  **W / A / S** XP shards that magnetise to the player; no free ground caches.
- **Weapon stack** grows a hybrid kit:
  - Every swing is a melee arc with reach scaling by level, and also fires a
    forward bolt.
  - Levels add more projectiles (second shot at L3, up to four), fanning the
    volley diagonally.
  - Higher levels add homing (L9), piercing (L11), and straight-up/straight-
    down vertical shots (L13).
  - Level 7+ throws a cutting wave; damage scales slowly with level.
  - Strikes are automatic: once every beat at the current per-run BPM, with no
  player trigger; damage is normalized by `128 / BPM`.
  - The melee arc reaches slightly above you, and forward shots get a gentle
    vertical aim-assist toward nearby airborne enemies.
- **Armor stack** raises max HP and flat defense, then adds health regen
  (L3+, `+X/s`, restores out of combat), contact thorns (L7+), and a visible
  ward aura.
- **Skill stack** builds a toolkit: nova at level 1, then heal (L2), dash
  (L3), shield (L5), radial bolt bursts (L7), and brief invulnerability (L8).
  Power and radius climb while cooldown falls. **Press K** when `K READY`
  shows; the HUD lists active effects and cooldown, and **H** opens a help
  overlay explaining the skill and HP recovery. Skill heal restores **40%** of
  power.
- **HP recovery is visible:** armor regen shows `+X/s` and emits green ticks,
  armor level-ups grant the new HP immediately, sectors grant +20% max HP, and
  thorns reflects damage at armor L7+.
- Boss kills surge XP into all three stacks (`12 + floor(sector/2)` each),
  then open the next sector.
- **Moderate progression:** `xpToNext(L) = round(8 + 5(L-1) + 0.5(L-1)^2)`;
  tiers change every 3 levels; roughly one stack level per sector early.
- Level-ups rewrite the corresponding music layer live, gradually thicken the
  rhythm, and change the player's visual tier.
- Canvas 2D **16-bit-style pixel rendering** at 640x360, scaled in CSS with
  `image-rendering: pixelated`, no smoothing, and no collision-size changes.

## Structure

```text
index.html          page shell
css/style.css       CRT frame, scaling, scanlines
js/main.js          bootstrap
js/game.js          loop, input, level, combat, HUD, screens
js/audio.js         Web Audio generative sequencer and synth
js/items.js         stack progression, stats, and musical-identity generation
js/entities.js      player, enemies, pickups, projectiles, particles
js/theory.js        scales, chords, beat helpers
js/rng.js           seeded RNG utilities
```
