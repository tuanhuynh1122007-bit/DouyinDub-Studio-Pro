export function resolveSingleVoiceParams(mix = {}, presets = []) {
  const presetId =
    mix?.single_preset ||
    (mix?.dub_mode === 'single' ? mix?.default_male_preset : null) ||
    'male_natural'
  const activePreset = presets.find((x) => x.id === presetId) || presets[0] || null
  const pitchHz = mix?.single_pitch_hz ?? activePreset?.pitch_hz ?? 0
  const ratePct = mix?.single_rate_pct ?? activePreset?.rate_pct ?? 0
  return { presetId, activePreset, pitchHz, ratePct }
}

export function buildManualSubtitlePositionPatch(patch) {
  return { ...patch, lock_to_blur: false }
}
