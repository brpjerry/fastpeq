<script lang="ts">
  // The Settings panel, extracted from App. Reads its prefs/targets/theme stores
  // directly; App passes the bits only it owns (status, presets dir, busy, the
  // shared new-preset band count) and the file/folder actions as callbacks.
  import { onMount } from "svelte";
  import type { ApoStatus } from "./types";
  import * as api from "./api";
  import { ACCENTS, currentAccentId, setAccent } from "./theme";
  import { BAND_COUNTS } from "./starter";
  import {
    setDefaultBandCount,
    getFilterSet,
    setFilterSet,
    getFilterShapes,
    setFilterShapes,
    getSpecialtyIcons,
    setSpecialtyIcons,
    getBluetoothIcons,
    setBluetoothIcons,
    getToneVolumeCap,
    setToneVolumeCap,
    getToneStep,
    setToneStep,
    getToneHeadroom,
    setToneHeadroom,
    getGainLimit,
    setGainLimit,
    getSubPresets,
    setSubPresets,
  } from "./prefs.svelte";
  import { GAIN_LIMIT_MAX, GAIN_LIMIT_MIN } from "./eq";

  const TONE_STEPS = [0.25, 0.5, 1];
  import { getTargets, removeTarget, FLAT_TARGET } from "./targets.svelte";
  import Switch from "./Switch.svelte";
  import HardwarePanel from "./HardwarePanel.svelte";

  let {
    status,
    presetsDirPath,
    busy,
    bandCount = $bindable(),
    onAddTarget,
    onImportFiles,
    onImportPeace,
    onOpenPresets,
    onChangePresetsDir,
    onResetPresetsDir,
    onHardwareChanged,
  }: {
    status: ApoStatus | null;
    presetsDirPath: string;
    busy: boolean;
    bandCount: number;
    onAddTarget: () => void;
    onImportFiles: () => void;
    onImportPeace: () => void;
    onOpenPresets: () => void;
    onChangePresetsDir: () => void;
    onResetPresetsDir: () => void;
    onHardwareChanged: () => void;
  } = $props();

  let accentId = $state(currentAccentId());
  let volumeCap = $derived(getToneVolumeCap()); // what the slider shows while dragged

  // "Start with Windows". The registry is the source of truth (the user can flip
  // the same entry from Task Manager), so the state is read on mount rather than
  // cached in prefs — and re-read after a failed write so the switch never shows
  // a state the system doesn't have. `null` = not read yet.
  let autostart = $state<boolean | null>(null);
  let autostartError = $state("");

  onMount(() => {
    api
      .autostartEnabled()
      .then((v) => (autostart = v))
      .catch((e) => (autostartError = String(e)));
  });

  async function toggleAutostart(enabled: boolean) {
    autostart = enabled; // optimistic: the switch tracks the click
    try {
      await api.setAutostart(enabled);
      autostartError = "";
    } catch (e) {
      autostartError = String(e);
      autostart = await api.autostartEnabled().catch(() => !enabled);
    }
  }
</script>

<section class="panel settings-page">
  <div class="panel-head">
    <h2>Settings</h2>
  </div>
  <div class="settings-body">
    <section class="settings-section">
      <h3>Accent color</h3>
      <p class="hint">Recolor the highlights throughout the app.</p>
      <div class="swatches">
        {#each ACCENTS as a}
          <button
            class="swatch"
            class:sel={accentId === a.id}
            style="--sw: {a.accent}"
            onclick={() => {
              accentId = a.id;
              setAccent(a.id);
            }}
            title={a.name}
            aria-label={a.name}
          ></button>
        {/each}
      </div>
    </section>
    <section class="settings-section">
      <h3>New presets</h3>
      <p class="hint">Bands a new preset starts with — 0 gain, log-spaced frequencies.</p>
      <div class="seg">
        {#each BAND_COUNTS as n}
          <button
            class="seg-btn"
            class:sel={bandCount === n}
            onclick={() => {
              bandCount = n;
              setDefaultBandCount(n);
            }}>{n}</button
          >
        {/each}
      </div>
    </section>
    <section class="settings-section">
      <h3>Filter types</h3>
      <p class="hint">Which filter types the editor's type dropdown offers.</p>
      <div class="seg">
        <button class="seg-btn" class:sel={getFilterSet() === "basic"} onclick={() => setFilterSet("basic")}>
          Basic · PK, LSC, HSC
        </button>
        <button class="seg-btn" class:sel={getFilterSet() === "full"} onclick={() => setFilterSet("full")}>
          All filters
        </button>
      </div>
    </section>
    <section class="settings-section">
      <h3>Filter gain limit</h3>
      <p class="hint">
        How far a single band's gain can be taken, either way. Presets you already have keep
        whatever gain they were saved with — the limit applies when you edit a band's gain, so
        editing one that sits above it brings it back to the limit.
      </p>
      <div class="settings-actions">
        <label class="num-input">
          <small>±</small>
          <input
            type="number"
            min={GAIN_LIMIT_MIN}
            max={GAIN_LIMIT_MAX}
            step="1"
            value={getGainLimit()}
            onchange={(e) => {
              setGainLimit(Number(e.currentTarget.value));
              e.currentTarget.value = String(getGainLimit()); // show what was stored
            }}
          />
          <small>dB</small>
        </label>
      </div>
    </section>
    <section class="settings-section">
      <h3>Curve editor</h3>
      <p class="hint">How band handles are drawn on the expanded graph.</p>
      <div class="cat-switches">
        <Switch label="Show filter shape" checked={getFilterShapes()} onChange={(v) => setFilterShapes(v)} />
      </div>
    </section>
    <section class="settings-section">
      <h3>Auto Preamp Headroom</h3>
      <p class="hint">Extra space reserved for dynamic tone controls so they can be boosted without the Auto Preamp dynamically plunging to avoid clipping.</p>
      <div class="settings-actions">
        <label class="num-input">
          <input
            type="number"
            min="0"
            max="30"
            step="0.5"
            value={getToneHeadroom()}
            onchange={(e) => setToneHeadroom(Number(e.currentTarget.value))}
          />
          <small>dB</small>
        </label>
      </div>
    </section>
    <section class="settings-section">
      <h3>Target curves</h3>
      <p class="hint">
        Reference responses to aim for in the curve editor (REW/CSV text). Flat is always
        available; the editor's compensate toggle measures against the selected one.
      </p>
      <ul class="target-list">
        {#each getTargets() as t (t.id)}
          <li>
            <span class="target-name">{t.name}</span>
            {#if t.id === FLAT_TARGET.id}
              <span class="target-builtin">built-in</span>
            {:else}
              <button class="danger icon" onclick={() => removeTarget(t.id)} title="Remove target">
                &#10005;
              </button>
            {/if}
          </li>
        {/each}
      </ul>
      <div class="settings-actions">
        <button class="primary" onclick={onAddTarget} disabled={busy}>Add target curve…</button>
      </div>
    </section>
    <section class="settings-section">
      <h3>Preset categories</h3>
      <p class="hint">
        Extra device types you can assign by clicking a preset's icon (beyond speaker, headphone,
        IEM). Presets already using one always display its icon, even with its group off.
      </p>
      <div class="cat-switches">
        <Switch
          label="Specialty (electrostatic, earbud)"
          checked={getSpecialtyIcons()}
          onChange={(v) => setSpecialtyIcons(v)}
        />
        <Switch
          label="Bluetooth (headphone, IEM, earbud)"
          checked={getBluetoothIcons()}
          onChange={(v) => setBluetoothIcons(v)}
        />
      </div>
    </section>
    <section class="settings-section">
      <h3>Sub-presets</h3>
      <p class="hint">
        Pad / tip variants inside one preset. The + New Pads / + New Tips button copies the
        selected preset's settings into a new variant, and the preset's list entry gains a caret
        that expands its variants. Off hides both; each preset keeps loading whichever variant it
        has selected.
      </p>
      <div class="cat-switches">
        <Switch label="Enable sub-presets" checked={getSubPresets()} onChange={(v) => setSubPresets(v)} />
      </div>
    </section>
    <section class="settings-section">
      <h3>Tone control step</h3>
      <p class="hint">
        How much each bass / mid / treble adjustment moves — by keyboard (arrow keys or
        scroll on a knob) and by a tone-bound global hotkey.
      </p>
      <div class="seg">
        {#each TONE_STEPS as s}
          <button class="seg-btn" class:sel={getToneStep() === s} onclick={() => setToneStep(s)}>
            {s} dB
          </button>
        {/each}
      </div>
    </section>
    <section class="settings-section">
      <h3>Tone generator</h3>
      <p class="hint">Maximum volume the curve editor's sine generator can reach.</p>
      <div class="cap-row">
        <input
          type="range"
          min="0.05"
          max="1"
          step="0.05"
          bind:value={volumeCap}
          onchange={() => setToneVolumeCap(volumeCap)}
        />
        <span class="cap-val">{Math.round(volumeCap * 100)}%</span>
      </div>
    </section>
    <section class="settings-section">
      <h3>Import PEACE presets</h3>
      <p class="hint">
        PEACE saves presets as <code>.peace</code> files in the Equalizer APO config folder.
      </p>
      <div class="settings-actions">
        <button class="primary" onclick={onImportFiles} disabled={busy || !status}>
          Choose .peace file(s)…
        </button>
        <!-- Scanning the config folder needs an actual APO install (PEACE lives there). -->
        <button onclick={onImportPeace} disabled={busy || !status?.installed}>
          Import all from config folder
        </button>
      </div>
    </section>
    <section class="settings-section">
      <h3>Preset storage</h3>
      <p class="hint">Folder where your preset files (and their metadata) are kept.</p>
      <p class="path-line"><code>{presetsDirPath}</code></p>
      <div class="settings-actions">
        <button onclick={onOpenPresets} disabled={busy}>Open folder</button>
        <button class="primary" onclick={onChangePresetsDir} disabled={busy}>Change folder…</button>
        <button onclick={onResetPresetsDir} disabled={busy}>Use default</button>
      </div>
    </section>
    <section class="settings-section">
      <h3>Startup</h3>
      <p class="hint">
        Add fastpeq to Windows' startup apps, so your preset is in place from the moment you log
        in. It starts minimized to the tray — click the tray icon to open the window. The entry
        appears in Task Manager's <em>Startup apps</em> tab, where it can also be turned off.
      </p>
      <div class="cat-switches">
        <Switch
          label="Start with Windows"
          checked={autostart === true}
          disabled={autostart === null}
          onChange={toggleAutostart}
        />
      </div>
      {#if autostartError}
        <p class="hint error-line">Couldn't change the startup entry: {autostartError}</p>
      {/if}
    </section>
    <HardwarePanel apoInstalled={status?.installed ?? true} onChanged={onHardwareChanged} />
    <section class="settings-section">
      <h3>Equalizer APO</h3>
      {#if status?.installed}
        <p class="hint">Config file: <code>{status.config_path}</code></p>
      {:else}
        <p class="hint">
          Not detected — software EQ is off; presets still run on a supported hardware device
          in Hardware Only mode. Install Equalizer APO and restart fastpeq for software EQ.
        </p>
      {/if}
    </section>
  </div>
</section>

<style>
  .settings-page {
    flex: 1;
  }
  .settings-body {
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 22px;
    padding-top: 4px;
  }
  .settings-section h3 {
    margin: 0 0 6px;
    font-size: 14px;
    font-weight: 600;
  }
  .settings-section .hint {
    margin: 0 0 12px;
    color: var(--muted);
    font-size: 13px;
  }
  .settings-section code {
    background: var(--panel-2);
    padding: 1px 6px;
    border-radius: 5px;
    font-size: 12px;
  }
  .path-line {
    margin: 0 0 12px;
  }
  .path-line code {
    word-break: break-all;
  }
  .settings-actions {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
  }
  .target-list {
    list-style: none;
    margin: 0 0 10px;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .target-list li {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 4px 8px;
    border: 1px solid var(--border);
    border-radius: 6px;
  }
  .target-name {
    font-size: 13px;
  }
  .target-builtin {
    font-size: 11px;
    color: var(--muted);
  }
  .swatches {
    display: flex;
    gap: 10px;
    flex-wrap: wrap;
    /* Room for the selected swatch's 4px ring so the first one isn't clipped. */
    padding: 4px;
  }
  .swatch {
    width: 28px;
    height: 28px;
    padding: 0;
    border-radius: 50%;
    background: var(--sw);
    border: 2px solid transparent;
  }
  .swatch:hover {
    background: var(--sw);
  }
  .swatch.sel {
    box-shadow:
      0 0 0 2px var(--panel),
      0 0 0 4px var(--sw);
  }
  .seg {
    display: flex;
    gap: 6px;
  }
  .seg-btn {
    min-width: 46px;
  }
  .seg-btn.sel {
    background: var(--accent);
    border-color: var(--accent);
    color: #fff;
  }
  .seg-btn.sel:hover:not(:disabled) {
    background: var(--accent-2);
    border-color: var(--accent-2);
  }
  .cap-row {
    display: flex;
    align-items: center;
    gap: 12px;
    max-width: 320px;
  }
  .cap-row input[type="range"] {
    flex: 1;
  }
  .cap-val {
    width: 44px;
    text-align: right;
    font-variant-numeric: tabular-nums;
  }
  .cat-switches {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .error-line {
    margin: 10px 0 0;
    color: var(--danger);
  }
</style>
