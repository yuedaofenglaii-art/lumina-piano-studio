//! Pure-Rust SFZ v1/v2 multi-velocity sampler engine.
//! Designed for acoustic grand pianos (e.g. Salamander Grand Piano) and arbitrary user .sfz banks.
//! Features:
//! - #define & #include preprocessing, <control> default_path, cascading <global>/<master>/<group>/<region>
//! - Symphonia decoding (FLAC, WAV, OGG) with sample deduplication cache
//! - 4-point cubic Hermite interpolation pitch-shifting
//! - Multi-velocity layering, release triggers (with rt_decay), CC64 sustain pedal, and felt-mode attack/tone shaping

use anyhow::{Context, Result};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use symphonia::core::audio::SampleBuffer;
use symphonia::core::codecs::DecoderOptions;
use symphonia::core::errors::Error as SymphoniaError;
use symphonia::core::formats::FormatOptions;
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;

#[derive(Debug, Clone)]
pub struct DecodedSample {
    pub sample_rate: f32,
    pub channels: usize,
    /// Leading-silence trim offset (in frames) preserving ~1.3ms of pre-transient attack
    pub onset_offset: usize,
    /// Interleaved stereo frames `[L, R]` for single-stream cache & TLB locality on the audio thread
    pub frames: Vec<[f32; 2]>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TriggerMode {
    Attack,
    Release,
    ReleaseKey,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LoopMode {
    NoLoop,
    OneShot,
    Continuous,
}

#[derive(Debug, Clone)]
pub struct SfzRegion {
    pub sample_path: PathBuf,
    pub sample_idx: usize,
    pub lokey: u8,
    pub hikey: u8,
    pub disabled_keys: bool,
    pub on_cc64_down: Option<bool>,
    pub pitch_keycenter: u8,
    pub lovel: u8,
    pub hivel: u8,
    pub amp_veltrack: f32,
    pub trigger: TriggerMode,
    pub offset: usize,
    pub tune_cents: f32,
    pub transpose: i32,
    pub volume_db: f32,
    pub db_gain: f32,
    pub is_long_release: bool,
    pub pan: f32,
    pub ampeg_attack: f32,
    pub ampeg_release: f32,
    pub rt_decay: f32,
    pub lorand: f32,
    pub hirand: f32,
    pub loop_mode: LoopMode,
    pub group: i32,
    pub off_by: i32,
    pub sw_last: Option<u8>,
}

impl Default for SfzRegion {
    fn default() -> Self {
        Self {
            sample_path: PathBuf::new(),
            sample_idx: 0,
            lokey: 0,
            hikey: 127,
            disabled_keys: false,
            on_cc64_down: None,
            pitch_keycenter: 60,
            lovel: 0,
            hivel: 127,
            amp_veltrack: 100.0,
            trigger: TriggerMode::Attack,
            offset: 0,
            tune_cents: 0.0,
            transpose: 0,
            volume_db: 0.0,
            db_gain: 1.0,
            is_long_release: false,
            pan: 0.0,
            ampeg_attack: 0.002,
            ampeg_release: 0.42,
            rt_decay: 0.0,
            lorand: 0.0,
            hirand: 1.0,
            loop_mode: LoopMode::NoLoop,
            group: 0,
            off_by: 0,
            sw_last: None,
        }
    }
}

#[derive(Debug, Clone, Default)]
struct SfzLayerProps {
    sample: Option<String>,
    lokey: Option<u8>,
    hikey: Option<u8>,
    disabled_keys: Option<bool>,
    on_cc64_down: Option<bool>,
    pitch_keycenter: Option<u8>,
    lovel: Option<u8>,
    hivel: Option<u8>,
    amp_veltrack: Option<f32>,
    trigger: Option<TriggerMode>,
    offset: Option<usize>,
    tune_cents: Option<f32>,
    transpose: Option<i32>,
    volume_db: Option<f32>,
    pan: Option<f32>,
    ampeg_attack: Option<f32>,
    ampeg_release: Option<f32>,
    rt_decay: Option<f32>,
    lorand: Option<f32>,
    hirand: Option<f32>,
    loop_mode: Option<LoopMode>,
    group: Option<i32>,
    off_by: Option<i32>,
    sw_last: Option<u8>,
}

impl SfzLayerProps {
    fn apply_kv(&mut self, key: &str, val: &str) {
        match key {
            "sample" => self.sample = Some(val.to_string()),
            "key" => {
                if val.trim() == "-1" {
                    self.disabled_keys = Some(true);
                } else if let Some(n) = parse_midi_note(val) {
                    self.lokey = Some(n);
                    self.hikey = Some(n);
                    self.pitch_keycenter = Some(n);
                    self.disabled_keys = Some(false);
                }
            }
            "lokey" => {
                if val.trim() == "-1" {
                    self.disabled_keys = Some(true);
                } else if let Some(n) = parse_midi_note(val) {
                    self.lokey = Some(n);
                    self.disabled_keys = Some(false);
                }
            }
            "hikey" => {
                if val.trim() == "-1" {
                    self.disabled_keys = Some(true);
                } else if let Some(n) = parse_midi_note(val) {
                    self.hikey = Some(n);
                }
            }
            "on_locc64" => {
                if let Ok(v) = val.parse::<u8>() {
                    self.on_cc64_down = Some(v >= 64);
                }
            }
            "sw_last" => {
                if let Some(n) = parse_midi_note(val) {
                    self.sw_last = Some(n);
                }
            }
            "pitch_keycenter" => {
                if let Some(n) = parse_midi_note(val) {
                    self.pitch_keycenter = Some(n);
                }
            }
            "lovel" => {
                if let Ok(v) = val.parse::<u8>() {
                    self.lovel = Some(v.min(127));
                }
            }
            "hivel" => {
                if let Ok(v) = val.parse::<u8>() {
                    self.hivel = Some(v.min(127));
                }
            }
            "amp_veltrack" => {
                if let Ok(v) = val.parse::<f32>() {
                    self.amp_veltrack = Some(v);
                }
            }
            "trigger" => {
                self.trigger = match val {
                    "release" => Some(TriggerMode::Release),
                    "release_key" => Some(TriggerMode::ReleaseKey),
                    _ => Some(TriggerMode::Attack),
                };
            }
            "offset" => {
                if let Ok(v) = val.parse::<usize>() {
                    self.offset = Some(v);
                }
            }
            // Support calibrated per-key onset offsets such as Salamander's `offset_oncc$OFFSET=$OFF01`
            k if k.starts_with("offset_oncc") => {
                if let Ok(v) = val.parse::<usize>() {
                    self.offset = Some(v);
                }
            }
            "tune" => {
                if let Ok(v) = val.parse::<f32>() {
                    self.tune_cents = Some(v);
                }
            }
            "transpose" => {
                if let Ok(v) = val.parse::<i32>() {
                    self.transpose = Some(v);
                }
            }
            "volume" => {
                if let Ok(v) = val.parse::<f32>() {
                    self.volume_db = Some(v);
                }
            }
            "pan" => {
                if let Ok(v) = val.parse::<f32>() {
                    self.pan = Some((v / 100.0).clamp(-1.0, 1.0));
                }
            }
            "ampeg_attack" => {
                if let Ok(v) = val.parse::<f32>() {
                    self.ampeg_attack = Some(v.max(0.001));
                }
            }
            "ampeg_release" => {
                if let Ok(v) = val.parse::<f32>() {
                    self.ampeg_release = Some(v.max(0.02));
                }
            }
            "rt_decay" => {
                if let Ok(v) = val.parse::<f32>() {
                    self.rt_decay = Some(v.max(0.0));
                }
            }
            "lorand" => {
                if let Ok(v) = val.parse::<f32>() {
                    self.lorand = Some(v);
                }
            }
            "hirand" => {
                if let Ok(v) = val.parse::<f32>() {
                    self.hirand = Some(v);
                }
            }
            "loop_mode" => {
                self.loop_mode = match val {
                    "one_shot" => Some(LoopMode::OneShot),
                    "loop_continuous" | "loop_sustain" => Some(LoopMode::Continuous),
                    _ => Some(LoopMode::NoLoop),
                };
            }
            "group" => {
                if let Ok(v) = val.parse::<i32>() {
                    self.group = Some(v);
                }
            }
            "off_by" => {
                if let Ok(v) = val.parse::<i32>() {
                    self.off_by = Some(v);
                }
            }
            _ => {}
        }
    }

    fn merge_into(&self, r: &mut SfzRegion, base_dir: &Path, default_path: &str) {
        if let Some(ref s) = self.sample {
            let cleaned = s.replace('\\', "/");
            let joined = if default_path.is_empty() {
                base_dir.join(&cleaned)
            } else {
                base_dir
                    .join(default_path.replace('\\', "/"))
                    .join(&cleaned)
            };
            r.sample_path = joined;
        }
        if let Some(v) = self.lokey {
            r.lokey = v;
        }
        if let Some(v) = self.hikey {
            r.hikey = v;
        }
        if let Some(v) = self.disabled_keys {
            r.disabled_keys = v;
        }
        if let Some(v) = self.on_cc64_down {
            r.on_cc64_down = Some(v);
        }
        if let Some(v) = self.sw_last {
            r.sw_last = Some(v);
        }
        if let Some(v) = self.pitch_keycenter {
            r.pitch_keycenter = v;
        }
        if let Some(v) = self.lovel {
            r.lovel = v;
        }
        if let Some(v) = self.hivel {
            r.hivel = v;
        }
        if let Some(v) = self.amp_veltrack {
            r.amp_veltrack = v;
        }
        if let Some(v) = self.trigger {
            r.trigger = v;
        }
        if let Some(v) = self.offset {
            r.offset = v;
        }
        if let Some(v) = self.tune_cents {
            r.tune_cents = v;
        }
        if let Some(v) = self.transpose {
            r.transpose = v;
        }
        if let Some(v) = self.volume_db {
            r.volume_db = v;
        }
        if let Some(v) = self.pan {
            r.pan = v;
        }
        if let Some(v) = self.ampeg_attack {
            r.ampeg_attack = v;
        }
        if let Some(v) = self.ampeg_release {
            r.ampeg_release = v;
        }
        if let Some(v) = self.rt_decay {
            r.rt_decay = v;
        }
        if let Some(v) = self.lorand {
            r.lorand = v;
        }
        if let Some(v) = self.hirand {
            r.hirand = v;
        }
        if let Some(v) = self.loop_mode {
            r.loop_mode = v;
        }
        if let Some(v) = self.group {
            r.group = v;
        }
        if let Some(v) = self.off_by {
            r.off_by = v;
        }
    }
}

pub fn parse_midi_note(s: &str) -> Option<u8> {
    let s = s.trim();
    if let Ok(num) = s.parse::<u8>() {
        return Some(num.min(127));
    }
    let lower = s.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    if bytes.is_empty() {
        return None;
    }
    let base = match bytes[0] {
        b'c' => 0i32,
        b'd' => 2,
        b'e' => 4,
        b'f' => 5,
        b'g' => 7,
        b'a' => 9,
        b'b' => 11,
        _ => return None,
    };
    let mut idx = 1;
    let mut accidental = 0i32;
    if idx < bytes.len() {
        if bytes[idx] == b'#' {
            accidental = 1;
            idx += 1;
        } else if bytes[idx] == b'b' {
            accidental = -1;
            idx += 1;
        }
    }
    let oct_str = &lower[idx..];
    let oct: i32 = oct_str.parse().ok()?;
    let midi = (oct + 1) * 12 + base + accidental;
    if (0..=127).contains(&midi) {
        Some(midi as u8)
    } else {
        None
    }
}

fn preprocess_sfz(
    path: &Path,
    sfz_root: &Path,
    defines: &mut HashMap<String, String>,
    stack: &mut Vec<PathBuf>,
) -> Result<String> {
    let canon = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    if stack.contains(&canon) {
        return Ok(String::new());
    }
    stack.push(canon);

    let raw = fs::read_to_string(path)
        .with_context(|| format!("Failed to read SFZ file: {}", path.display()))?;
    let local_dir = path.parent().unwrap_or(sfz_root);
    let mut out = String::with_capacity(raw.len());

    for raw_line in raw.lines() {
        let line = match raw_line.find("//") {
            Some(pos) => &raw_line[..pos],
            None => raw_line,
        }
        .trim();

        if line.is_empty() {
            continue;
        }

        if let Some(rest) = line.strip_prefix("#define") {
            let parts: Vec<&str> = rest.trim().splitn(2, char::is_whitespace).collect();
            if parts.len() == 2 {
                defines.insert(parts[0].trim().to_string(), parts[1].trim().to_string());
            }
            continue;
        }

        // Expand any inline `#include "..."` directives (e.g. `<group> #include "Data/vel_02.txt" ...`)
        let mut cur = line.to_string();
        let expand_defines = |s: &mut String, defs: &HashMap<String, String>| {
            if defs.is_empty() {
                return;
            }
            let mut keys: Vec<&String> = defs.keys().collect();
            keys.sort_by(|a, b| b.len().cmp(&a.len()));
            for k in keys {
                if s.contains(k.as_str()) {
                    *s = s.replace(k.as_str(), defs[k].as_str());
                }
            }
        };
        expand_defines(&mut cur, defines);

        while let Some(inc_pos) = cur.find("#include") {
            let after = &cur[inc_pos + "#include".len()..];
            let trimmed = after.trim_start();
            let ws_skip = after.len() - trimmed.len();
            let (inc_token, consumed) = if let Some(stripped) = trimmed.strip_prefix('"') {
                if let Some(end_q) = stripped.find('"') {
                    (&stripped[..end_q], "#include".len() + ws_skip + end_q + 2)
                } else {
                    break;
                }
            } else if let Some(stripped) = trimmed.strip_prefix('\'') {
                if let Some(end_q) = stripped.find('\'') {
                    (&stripped[..end_q], "#include".len() + ws_skip + end_q + 2)
                } else {
                    break;
                }
            } else {
                let end_w = trimmed.find(char::is_whitespace).unwrap_or(trimmed.len());
                (&trimmed[..end_w], "#include".len() + ws_skip + end_w)
            };

            let mut resolved_name = inc_token.to_string();
            expand_defines(&mut resolved_name, defines);
            let rel = resolved_name.replace('\\', "/");
            let inc_path = if sfz_root.join(&rel).exists() {
                sfz_root.join(&rel)
            } else {
                local_dir.join(&rel)
            };

            let replacement = if inc_path.exists() {
                preprocess_sfz(&inc_path, sfz_root, defines, stack)?
            } else {
                String::new()
            };

            // Re-expand defines after include (included file may have added #define $VEL etc.)
            let before_part = &cur[..inc_pos];
            let mut after_part = cur[inc_pos + consumed..].to_string();
            expand_defines(&mut after_part, defines);
            cur = format!("{before_part} {replacement} {after_part}");
        }

        // Final macro expansion on assembled line
        expand_defines(&mut cur, defines);
        out.push_str(cur.trim());
        out.push('\n');
    }

    stack.pop();
    Ok(out)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Section {
    None,
    Control,
    Global,
    Master,
    Group,
    Region,
}

/// Parse an .sfz file into regions and decode referenced audio samples into memory.
pub struct SfzInstrument {
    pub name: String,
    pub path: PathBuf,
    pub regions: Vec<SfzRegion>,
    pub samples: HashMap<PathBuf, Arc<DecodedSample>>,
    samples_vec: Vec<Arc<DecodedSample>>,
    attack_by_note: Vec<Vec<usize>>,
    release_by_note: Vec<Vec<usize>>,
    pedal_down_regions: Vec<usize>,
    pedal_up_regions: Vec<usize>,
}

impl SfzInstrument {
    pub fn load(sfz_path: &Path) -> Result<Self> {
        let base_dir = sfz_path.parent().unwrap_or_else(|| Path::new("."));
        let mut defines = HashMap::new();
        let mut stack = Vec::new();
        let text = preprocess_sfz(sfz_path, base_dir, &mut defines, &mut stack)?;

        let mut default_path = String::new();
        let mut sw_default: Option<u8> = None;
        let mut global = SfzLayerProps::default();
        let mut master = SfzLayerProps::default();
        let mut group = SfzLayerProps::default();
        let mut current_region: Option<SfzLayerProps> = None;
        let mut regions: Vec<SfzRegion> = Vec::new();
        let mut section = Section::None;

        let finalize_region = |reg_opt: Option<SfzLayerProps>,
                               global: &SfzLayerProps,
                               master: &SfzLayerProps,
                               group: &SfzLayerProps,
                               def_path: &str,
                               sw_def: Option<u8>,
                               out: &mut Vec<SfzRegion>| {
            if let Some(reg) = reg_opt {
                let mut r = SfzRegion::default();
                global.merge_into(&mut r, base_dir, def_path);
                master.merge_into(&mut r, base_dir, def_path);
                group.merge_into(&mut r, base_dir, def_path);
                reg.merge_into(&mut r, base_dir, def_path);
                // Respect keyswitch default if sw_last is set
                if let (Some(last), Some(def)) = (r.sw_last, sw_def) {
                    if last != def {
                        return;
                    }
                }
                if !r.sample_path.as_os_str().is_empty() && r.sample_path.exists() {
                    out.push(r);
                }
            }
        };

        // Tokenize preserving tags like <region> and key=value pairs (with spaces in sample paths!)
        let tokens = tokenize_sfz(&text);
        for token in tokens {
            if token.starts_with('<') && token.ends_with('>') {
                if section == Section::Region {
                    finalize_region(
                        current_region.take(),
                        &global,
                        &master,
                        &group,
                        &default_path,
                        sw_default,
                        &mut regions,
                    );
                }
                match token.as_str() {
                    "<control>" => section = Section::Control,
                    "<global>" => {
                        section = Section::Global;
                        global = SfzLayerProps::default();
                        master = SfzLayerProps::default();
                        group = SfzLayerProps::default();
                    }
                    "<master>" => {
                        section = Section::Master;
                        master = SfzLayerProps::default();
                        group = SfzLayerProps::default();
                    }
                    "<group>" => {
                        section = Section::Group;
                        group = SfzLayerProps::default();
                    }
                    "<region>" => {
                        section = Section::Region;
                        current_region = Some(SfzLayerProps::default());
                    }
                    _ => section = Section::None,
                }
                continue;
            }

            if let Some((k, v)) = token.split_once('=') {
                let key = k.trim();
                let val = v.trim();
                match section {
                    Section::Control => {
                        if key == "default_path" {
                            default_path = val.to_string();
                        }
                    }
                    Section::Global => {
                        if key == "sw_default" {
                            sw_default = parse_midi_note(val);
                        } else {
                            global.apply_kv(key, val);
                        }
                    }
                    Section::Master => master.apply_kv(key, val),
                    Section::Group => group.apply_kv(key, val),
                    Section::Region => {
                        if let Some(ref mut reg) = current_region {
                            reg.apply_kv(key, val);
                        }
                    }
                    Section::None => {}
                }
            }
        }
        if section == Section::Region {
            finalize_region(
                current_region.take(),
                &global,
                &master,
                &group,
                &default_path,
                sw_default,
                &mut regions,
            );
        }

        // Decode unique sample files into memory in parallel across CPU cores
        let mut unique_paths: Vec<PathBuf> = Vec::new();
        for reg in &regions {
            if !unique_paths.contains(&reg.sample_path) {
                unique_paths.push(reg.sample_path.clone());
            }
        }

        let workers = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(4)
            .min(unique_paths.len().max(1));

        let mut samples: HashMap<PathBuf, Arc<DecodedSample>> =
            HashMap::with_capacity(unique_paths.len());

        let chunk_size = (unique_paths.len() + workers - 1) / workers.max(1);
        let decoded_chunks: Vec<Vec<(PathBuf, Arc<DecodedSample>)>> =
            std::thread::scope(|s| {
                let handles: Vec<_> = unique_paths
                    .chunks(chunk_size.max(1))
                    .map(|chunk| {
                        s.spawn(move || {
                            let mut local = Vec::with_capacity(chunk.len());
                            for p in chunk {
                                if let Ok(decoded) = decode_audio_file(p) {
                                    local.push((p.clone(), Arc::new(decoded)));
                                }
                            }
                            local
                        })
                    })
                    .collect();
                handles
                    .into_iter()
                    .filter_map(|h| h.join().ok())
                    .collect()
            });

        for chunk in decoded_chunks {
            for (p, s) in chunk {
                samples.insert(p, s);
            }
        }

        // Retain only regions whose samples decoded cleanly
        regions.retain(|r| samples.contains_key(&r.sample_path));

        // Build direct sample index & per-note O(1) region lookup tables (zero PathBuf hashing on audio thread)
        let mut path_to_idx: HashMap<PathBuf, usize> = HashMap::with_capacity(samples.len());
        let mut samples_vec: Vec<Arc<DecodedSample>> = Vec::with_capacity(samples.len());
        for (p, s) in &samples {
            let idx = samples_vec.len();
            samples_vec.push(s.clone());
            path_to_idx.insert(p.clone(), idx);
        }

        let mut attack_by_note: Vec<Vec<usize>> = vec![Vec::new(); 128];
        let mut release_by_note: Vec<Vec<usize>> = vec![Vec::new(); 128];
        let mut pedal_down_regions: Vec<usize> = Vec::new();
        let mut pedal_up_regions: Vec<usize> = Vec::new();

        for (reg_idx, reg) in regions.iter_mut().enumerate() {
            reg.db_gain = 10.0f32.powf(reg.volume_db / 20.0);
            if let Some(&s_idx) = path_to_idx.get(&reg.sample_path) {
                reg.sample_idx = s_idx;
                if let Some(sample) = samples_vec.get(s_idx) {
                    reg.is_long_release =
                        sample.frames.len() > (0.65 * sample.sample_rate) as usize;
                }
            }
            if let Some(down) = reg.on_cc64_down {
                if down {
                    pedal_down_regions.push(reg_idx);
                } else {
                    pedal_up_regions.push(reg_idx);
                }
                continue;
            }
            if reg.disabled_keys {
                continue;
            }
            let lo = reg.lokey.min(127) as usize;
            let hi = reg.hikey.min(127) as usize;
            if lo > hi {
                continue;
            }
            match reg.trigger {
                TriggerMode::Attack => {
                    for note in lo..=hi {
                        attack_by_note[note].push(reg_idx);
                    }
                }
                TriggerMode::Release | TriggerMode::ReleaseKey => {
                    for note in lo..=hi {
                        release_by_note[note].push(reg_idx);
                    }
                }
            }
        }

        let name = sfz_path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("SFZ Instrument")
            .to_string();

        Ok(Self {
            name,
            path: sfz_path.to_path_buf(),
            regions,
            samples,
            samples_vec,
            attack_by_note,
            release_by_note,
            pedal_down_regions,
            pedal_up_regions,
        })
    }
}

/// Tokenize SFZ text handling spaces inside `sample=some file name.flac` opcodes.
fn tokenize_sfz(text: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut i = 0;
    let bytes = text.as_bytes();
    let len = bytes.len();

    while i < len {
        while i < len && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= len {
            break;
        }
        if bytes[i] == b'<' {
            if let Some(end) = text[i..].find('>') {
                tokens.push(text[i..=i + end].to_string());
                i += end + 1;
                continue;
            }
        }
        // Read key=value; note that values can contain spaces up to the next opcode (` word=`) or `<tag>` or newline
        let start = i;
        while i < len {
            if bytes[i] == b'\n' || bytes[i] == b'\r' || bytes[i] == b'<' {
                break;
            }
            if bytes[i].is_ascii_whitespace() {
                // Look ahead to see if next non-space token contains '=' or starts with '<'
                let mut j = i;
                while j < len && (bytes[j] == b' ' || bytes[j] == b'\t') {
                    j += 1;
                }
                if j >= len || bytes[j] == b'<' || bytes[j] == b'\n' || bytes[j] == b'\r' {
                    break;
                }
                let mut k = j;
                let mut has_eq = false;
                while k < len && !bytes[k].is_ascii_whitespace() && bytes[k] != b'<' {
                    if bytes[k] == b'=' {
                        has_eq = true;
                        break;
                    }
                    k += 1;
                }
                if has_eq {
                    break;
                }
            }
            i += 1;
        }
        let tok = text[start..i].trim();
        if !tok.is_empty() {
            tokens.push(tok.to_string());
        }
    }

    tokens
}

fn decode_audio_file(path: &Path) -> Result<DecodedSample> {
    let file = fs::File::open(path)?;
    let mss = MediaSourceStream::new(Box::new(file), Default::default());

    let mut hint = Hint::new();
    if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
        hint.with_extension(ext);
    }

    let probed = symphonia::default::get_probe().format(
        &hint,
        mss,
        &FormatOptions::default(),
        &MetadataOptions::default(),
    )?;

    let mut format = probed.format;
    let track = format
        .default_track()
        .context("No default audio track in sample")?;
    let track_id = track.id;
    let sample_rate = track.codec_params.sample_rate.unwrap_or(44100) as f32;
    let channels = track
        .codec_params
        .channels
        .map(|c| c.count())
        .unwrap_or(2)
        .max(1);

    let mut decoder =
        symphonia::default::get_codecs().make(&track.codec_params, &DecoderOptions::default())?;

    let mut frames = Vec::new();

    loop {
        let packet = match format.next_packet() {
            Ok(p) => p,
            Err(SymphoniaError::IoError(ref e))
                if e.kind() == std::io::ErrorKind::UnexpectedEof =>
            {
                break;
            }
            Err(SymphoniaError::ResetRequired) => break,
            Err(e) => return Err(e.into()),
        };

        if packet.track_id() != track_id {
            continue;
        }

        let decoded = match decoder.decode(&packet) {
            Ok(d) => d,
            Err(SymphoniaError::DecodeError(_)) => continue,
            Err(e) => return Err(e.into()),
        };

        let spec = *decoded.spec();
        let ch = spec.channels.count().max(1);
        let mut sbuf = SampleBuffer::<f32>::new(decoded.capacity() as u64, spec);
        sbuf.copy_interleaved_ref(decoded);
        let samples = sbuf.samples();

        frames.reserve(samples.len() / ch);
        for frame in samples.chunks_exact(ch) {
            let l = frame[0];
            let r = if ch > 1 { frame[1] } else { frame[0] };
            frames.push([l, r]);
        }
    }

    // Trim dead leading silence (common in acoustic piano libraries: 12-60ms) while backing off ~1.3ms
    // so the natural hammer strike transient is completely preserved without latency penalty.
    let max_trim = (frames.len() / 4).min((sample_rate * 0.12) as usize);
    let mut first_audible = 0usize;
    for (i, &[l, r]) in frames[..max_trim].iter().enumerate() {
        if l.abs().max(r.abs()) >= 0.0018 {
            first_audible = i;
            break;
        }
    }
    let onset_offset = first_audible.saturating_sub(64);

    Ok(DecodedSample {
        sample_rate,
        channels,
        onset_offset,
        frames,
    })
}

const MAX_VOICES: usize = 192;
const MAX_RELEASE_VOICES: usize = 48;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum VoiceStage {
    Attack,
    Hold,
    Sustained,
    Release,
    Finished,
}

#[derive(Clone)]
struct Voice {
    active: bool,
    note: u8,
    velocity: u8,
    stage: VoiceStage,
    sample: Arc<DecodedSample>,
    pos: f64,
    base_rate: f64,
    rate: f64,
    gain_l: f32,
    gain_r: f32,
    env: f32,
    attack_inc: f32,
    release_mul: f32,
    hold_seconds: f32,
    loop_mode: LoopMode,
    is_release_voice: bool,
    group: i32,
    age: u64,
    lp_l: f32,
    lp_r: f32,
    felt_cutoff: f32,
    peak_level: f32,
    rendered_frames: u32,
    silent_frames: u32,
    last_out_l: f32,
    last_out_r: f32,
}

impl Voice {
    fn empty() -> Self {
        static EMPTY: std::sync::OnceLock<Arc<DecodedSample>> = std::sync::OnceLock::new();
        let empty = EMPTY
            .get_or_init(|| {
                Arc::new(DecodedSample {
                    sample_rate: 48000.0,
                    channels: 2,
                    onset_offset: 0,
                    frames: vec![[0.0, 0.0]; 4],
                })
            })
            .clone();

        Self {
            active: false,
            note: 0,
            velocity: 0,
            stage: VoiceStage::Finished,
            sample: empty,
            pos: 0.0,
            base_rate: 1.0,
            rate: 1.0,
            gain_l: 0.0,
            gain_r: 0.0,
            env: 0.0,
            attack_inc: 1.0,
            release_mul: 0.999,
            hold_seconds: 0.0,
            loop_mode: LoopMode::NoLoop,
            is_release_voice: false,
            group: 0,
            age: 0,
            lp_l: 0.0,
            lp_r: 0.0,
            felt_cutoff: 1.0,
            peak_level: 0.0,
            rendered_frames: 0,
            silent_frames: 0,
            last_out_l: 0.0,
            last_out_r: 0.0,
        }
    }
}

#[inline]
fn voice_steal_rank(v: &Voice) -> (u8, u32, u64) {
    // Lower rank gets stolen FIRST:
    // Tier 0: secondary release-noise voices (harmL/harmV3/rel)
    // Tier 1: already-released piano notes
    // Tier 2: sustain-pedal held notes
    // Tier 3: actively held notes
    // Tier 4: freshly triggered Attack notes (never cannibalized by same-chord notes!)
    if v.is_release_voice {
        let level_bucket = if v.stage == VoiceStage::Attack {
            u32::MAX
        } else {
            (v.peak_level.clamp(0.0, 2.0) * 5000.0) as u32
        };
        return (0, level_bucket, v.age);
    }
    let tier: u8 = match v.stage {
        VoiceStage::Finished => 0,
        VoiceStage::Release => 1,
        VoiceStage::Sustained => 2,
        VoiceStage::Hold => 3,
        VoiceStage::Attack => 4,
    };
    let level_bucket: u32 = if tier == 4 {
        0
    } else {
        (v.peak_level.clamp(0.0, 2.0) * 5000.0) as u32
    };
    (tier, level_bucket, v.age)
}

pub struct SfzSampler {
    instrument: Option<Arc<SfzInstrument>>,
    voices: Vec<Voice>,
    active_slots: [u16; MAX_VOICES],
    active_len: usize,
    sustain_pedal: bool,
    soft_pedal: bool,
    pitch_bend_semitones: f32,
    device_sample_rate: f32,
    age_counter: u64,
    rng_state: u32,
    /// 0.0 = Concert Grand natural attack, 1.0 = Warm Felt Piano soft hammer
    pub felt_amount: f32,
    /// Active key press start timestamps & velocity for accurate rt_decay and release region matching
    key_hold_info: [Option<(u64, u8)>; 128],
    /// Sustained note timestamps & velocity kept while pedal is down
    sustained_info: [Option<(u64, u8)>; 128],
    sample_clock: u64,
    /// Click-free exponential tail accumulator when stealing a non-silent voice
    declick_l: f32,
    declick_r: f32,
    declick_mul: f32,
    /// Precomputed damping multipliers (zero hot-path `powf()` on note_on/note_off)
    attack_damp_mul: f32,
    rel_damp_mul: f32,
    prev_rel_damp_mul: f32,
    fast_release_mul: f32,
}

impl SfzSampler {
    pub fn new(device_sample_rate: f32) -> Self {
        let sr = device_sample_rate.max(8000.0);
        let mut voices = Vec::with_capacity(MAX_VOICES);
        for _ in 0..MAX_VOICES {
            voices.push(Voice::empty());
        }
        Self {
            instrument: None,
            voices,
            active_slots: [0; MAX_VOICES],
            active_len: 0,
            sustain_pedal: false,
            soft_pedal: false,
            pitch_bend_semitones: 0.0,
            device_sample_rate: sr,
            age_counter: 0,
            rng_state: 0x1234_5678,
            felt_amount: 0.0,
            key_hold_info: [None; 128],
            sustained_info: [None; 128],
            sample_clock: 0,
            declick_l: 0.0,
            declick_r: 0.0,
            declick_mul: (0.001f32).powf(1.0 / (0.003 * sr).max(16.0)),
            attack_damp_mul: (0.001f32).powf(1.0 / (0.11 * sr).max(64.0)),
            rel_damp_mul: (0.001f32).powf(1.0 / (0.018 * sr).max(32.0)),
            prev_rel_damp_mul: (0.001f32).powf(1.0 / (0.020 * sr).max(32.0)),
            fast_release_mul: (0.0005f32).powf(1.0 / (0.012 * sr).max(32.0)),
        }
    }

    pub fn set_sample_rate(&mut self, sr: f32) {
        let sr = sr.max(8000.0);
        self.device_sample_rate = sr;
        self.declick_mul = (0.001f32).powf(1.0 / (0.003 * sr).max(16.0));
        self.attack_damp_mul = (0.001f32).powf(1.0 / (0.11 * sr).max(64.0));
        self.rel_damp_mul = (0.001f32).powf(1.0 / (0.018 * sr).max(32.0));
        self.prev_rel_damp_mul = (0.001f32).powf(1.0 / (0.020 * sr).max(32.0));
        self.fast_release_mul = (0.0005f32).powf(1.0 / (0.012 * sr).max(32.0));
    }

    pub fn active_voice_count(&self) -> usize {
        self.active_len
    }

    pub fn set_instrument(&mut self, inst: Arc<SfzInstrument>) -> Option<Arc<SfzInstrument>> {
        self.all_notes_off();
        self.instrument.replace(inst)
    }

    pub fn instrument_name(&self) -> Option<String> {
        self.instrument.as_ref().map(|i| i.name.clone())
    }

    fn next_rand(&mut self) -> f32 {
        // Fast xorshift32
        let mut x = self.rng_state;
        x ^= x << 13;
        x ^= x >> 17;
        x ^= x << 5;
        self.rng_state = x;
        (x as f32) / (u32::MAX as f32)
    }

    pub fn note_on(&mut self, note: u8, velocity: u8) {
        if (note as usize) >= 128 {
            return;
        }
        if velocity == 0 {
            self.note_off(note);
            return;
        }
        let Some(inst) = self.instrument.clone() else {
            return;
        };

        // Una Corda (CC67 soft pedal): shifts hammer onto softer felt & 2 strings (~22% quieter dynamic)
        let effective_vel = if self.soft_pedal {
            ((velocity as f32) * 0.78).round().clamp(1.0, 127.0) as u8
        } else {
            velocity
        };

        self.key_hold_info[note as usize] = Some((self.sample_clock, effective_vel));
        self.sustained_info[note as usize] = None;
        let r = self.next_rand();

        // Repeated-note string re-strike: smoothly damp older voices & release noise on the same pitch
        let attack_damp_mul = self.attack_damp_mul;
        let rel_damp_mul = self.rel_damp_mul;
        for i in 0..self.active_len {
            let slot = self.active_slots[i] as usize;
            let v = &mut self.voices[slot];
            if v.active && v.note == note {
                v.stage = VoiceStage::Release;
                if v.is_release_voice {
                    v.release_mul = v.release_mul.min(rel_damp_mul);
                } else {
                    v.release_mul = v.release_mul.min(attack_damp_mul);
                }
            }
        }

        // O(1) per-note region lookup without heap allocation on the real-time audio thread
        let mut matched_indices = [0usize; 16];
        let mut matched_count = 0usize;
        for &idx in &inst.attack_by_note[note as usize] {
            let reg = &inst.regions[idx];
            if effective_vel >= reg.lovel
                && effective_vel <= reg.hivel
                && r >= reg.lorand
                && r <= reg.hirand
            {
                if matched_count < matched_indices.len() {
                    matched_indices[matched_count] = idx;
                    matched_count += 1;
                }
            }
        }

        if matched_count == 0 {
            return;
        }

        for &idx in &matched_indices[..matched_count] {
            let reg = &inst.regions[idx];
            // Handle off_by choking
            if reg.off_by > 0 {
                for i in 0..self.active_len {
                    let slot = self.active_slots[i] as usize;
                    let v = &mut self.voices[slot];
                    if v.active && v.group == reg.off_by {
                        v.stage = VoiceStage::Release;
                    }
                }
            }
            self.spawn_voice(&inst, reg, note, effective_vel, false, 0.0);
        }
    }

    pub fn note_off(&mut self, note: u8) {
        if (note as usize) >= 128 {
            return;
        }
        let hold_info = self.key_hold_info[note as usize].take();

        for i in 0..self.active_len {
            let slot = self.active_slots[i] as usize;
            let v = &mut self.voices[slot];
            if v.active && !v.is_release_voice && v.note == note {
                if self.sustain_pedal {
                    if v.stage == VoiceStage::Attack || v.stage == VoiceStage::Hold {
                        v.stage = VoiceStage::Sustained;
                    }
                } else if v.stage != VoiceStage::Release {
                    v.stage = VoiceStage::Release;
                }
            }
        }

        if let Some((start, orig_vel)) = hold_info {
            if self.sustain_pedal {
                self.sustained_info[note as usize] = Some((start, orig_vel));
            } else {
                let hold_sec =
                    (self.sample_clock.saturating_sub(start)) as f32 / self.device_sample_rate;
                self.trigger_release_samples(note, orig_vel, hold_sec);
            }
        }
    }

    pub fn set_sustain(&mut self, down: bool) {
        let was_down = self.sustain_pedal;
        self.sustain_pedal = down;
        if was_down != down {
            self.trigger_pedal_samples(down);
        }
        if was_down && !down {
            let mut released_notes = [false; 128];
            for i in 0..self.active_len {
                let slot = self.active_slots[i] as usize;
                let v = &mut self.voices[slot];
                if v.active && !v.is_release_voice && v.stage == VoiceStage::Sustained {
                    v.stage = VoiceStage::Release;
                    if (v.note as usize) < 128 {
                        released_notes[v.note as usize] = true;
                    }
                }
            }
            for (note_idx, &was_sustained) in released_notes.iter().enumerate() {
                let info = self.sustained_info[note_idx].take();
                if was_sustained {
                    let (orig_vel, hold_sec) = if let Some((start, vel)) = info {
                        (
                            vel,
                            (self.sample_clock.saturating_sub(start)) as f32
                                / self.device_sample_rate,
                        )
                    } else {
                        (64, 0.8)
                    };
                    self.trigger_release_samples(note_idx as u8, orig_vel, hold_sec);
                }
            }
        }
    }

    fn trigger_pedal_samples(&mut self, down: bool) {
        let Some(inst) = self.instrument.clone() else {
            return;
        };
        let r = self.next_rand();
        let list = if down {
            &inst.pedal_down_regions
        } else {
            &inst.pedal_up_regions
        };
        for &idx in list {
            let reg = &inst.regions[idx];
            if r >= reg.lorand && r <= reg.hirand {
                self.spawn_voice(&inst, reg, 60, 80, true, 0.0);
                break;
            }
        }
    }

    pub fn set_soft_pedal(&mut self, down: bool) {
        self.soft_pedal = down;
    }

    pub fn set_pitch_bend(&mut self, semitones: f32) {
        let clamped = semitones.clamp(-12.0, 12.0);
        self.pitch_bend_semitones = clamped;
        let bend_mul = 2.0f64.powf((clamped as f64) / 12.0);
        for i in 0..self.active_len {
            let slot = self.active_slots[i] as usize;
            let v = &mut self.voices[slot];
            if v.active && !v.is_release_voice {
                v.rate = v.base_rate * bend_mul;
            }
        }
    }

    /// Click-free rapid fadeout (~12ms) for Pause / Stop / Seek / Loop wrap.
    /// Preserves live CC67 soft pedal & pitch bend so playing over a loop boundary stays continuous.
    pub fn fast_release_all(&mut self) {
        self.sustain_pedal = false;
        self.key_hold_info = [None; 128];
        self.sustained_info = [None; 128];
        let fast_mul = self.fast_release_mul;
        for i in 0..self.active_len {
            let slot = self.active_slots[i] as usize;
            let v = &mut self.voices[slot];
            if v.active {
                v.stage = VoiceStage::Release;
                v.release_mul = v.release_mul.min(fast_mul);
            }
        }
    }

    /// Natural release for reaching the end of a piece without abrupt cutoff.
    pub fn release_all_naturally(&mut self) {
        self.set_sustain(false);
        for note_idx in 0..128u8 {
            if self.key_hold_info[note_idx as usize].is_some() {
                self.note_off(note_idx);
            }
        }
    }

    pub fn all_notes_off(&mut self) {
        self.sustain_pedal = false;
        self.soft_pedal = false;
        self.pitch_bend_semitones = 0.0;
        self.key_hold_info = [None; 128];
        self.sustained_info = [None; 128];
        for i in 0..self.active_len {
            let slot = self.active_slots[i] as usize;
            self.voices[slot].active = false;
            self.voices[slot].stage = VoiceStage::Finished;
        }
        self.active_len = 0;
        self.declick_l = 0.0;
        self.declick_r = 0.0;
    }

    fn trigger_release_samples(&mut self, note: u8, orig_vel: u8, hold_sec: f32) {
        let Some(inst) = self.instrument.clone() else {
            return;
        };
        // Smoothly damp any previous release-noise voices on this same pitch to prevent pile-up
        let prev_rel_damp = self.prev_rel_damp_mul;
        for i in 0..self.active_len {
            let slot = self.active_slots[i] as usize;
            let v = &mut self.voices[slot];
            if v.active && v.is_release_voice && v.note == note {
                v.stage = VoiceStage::Release;
                v.release_mul = v.release_mul.min(prev_rel_damp);
            }
        }

        // For ultra-short staccato notes (<80ms), skip long sympathetic string-resonance release layers
        // (harmL/harmV3) and keep only crisp damper/hammer release to avoid 3x voice churn & muddiness.
        let short_staccato = hold_sec < 0.08;

        let r = self.next_rand();
        let mut matched_indices = [0usize; 8];
        let mut matched_count = 0usize;
        for &idx in &inst.release_by_note[note as usize] {
            let reg = &inst.regions[idx];
            if short_staccato && reg.is_long_release {
                continue;
            }
            if orig_vel >= reg.lovel
                && orig_vel <= reg.hivel
                && r >= reg.lorand
                && r <= reg.hirand
            {
                if matched_count < matched_indices.len() {
                    matched_indices[matched_count] = idx;
                    matched_count += 1;
                }
            }
        }
        for &idx in &matched_indices[..matched_count] {
            let reg = &inst.regions[idx];
            self.spawn_voice(&inst, reg, note, orig_vel, true, hold_sec);
        }
    }

    fn spawn_voice(
        &mut self,
        inst: &SfzInstrument,
        reg: &SfzRegion,
        note: u8,
        velocity: u8,
        is_release: bool,
        hold_sec: f32,
    ) {
        let Some(sample) = inst.samples_vec.get(reg.sample_idx) else {
            return;
        };
        if sample.frames.len() < 4 {
            return;
        }

        // Enforce a dedicated budget for secondary release-noise voices so they NEVER crowd out
        // or steal real musical notes during rapid chord switching.
        let slot_idx = if is_release {
            let mut active_rel_count = 0usize;
            let mut best_rel_slot: Option<usize> = None;
            let mut best_rel_rank = (u8::MAX, u32::MAX, u64::MAX);
            for i in 0..self.active_len {
                let s = self.active_slots[i] as usize;
                let v = &self.voices[s];
                if v.active && v.is_release_voice {
                    active_rel_count += 1;
                    let rank = voice_steal_rank(v);
                    if rank < best_rel_rank {
                        best_rel_rank = rank;
                        best_rel_slot = Some(s);
                    }
                }
            }
            if active_rel_count >= MAX_RELEASE_VOICES {
                match best_rel_slot {
                    Some(s) => s,
                    None => return,
                }
            } else if let Some(idx) = self.voices.iter().position(|v| !v.active) {
                idx
            } else {
                // Pool full: release noise may only steal another release noise, never an active piano note
                match best_rel_slot {
                    Some(s) => s,
                    None => return,
                }
            }
        } else if let Some(idx) = self.voices.iter().position(|v| !v.active) {
            idx
        } else {
            // Tiered voice stealing: release noise -> releasing -> sustained -> held -> oldest Attack
            let mut best_idx = 0usize;
            let mut best_rank = (u8::MAX, u32::MAX, u64::MAX);
            for (i, v) in self.voices.iter().enumerate() {
                let rank = voice_steal_rank(v);
                if rank < best_rank {
                    best_rank = rank;
                    best_idx = i;
                }
            }
            best_idx
        };

        self.age_counter += 1;

        let semitones = (note as f64) - (reg.pitch_keycenter as f64)
            + (reg.transpose as f64)
            + (reg.tune_cents as f64) / 100.0;
        let pitch_ratio = 2.0f64.powf(semitones / 12.0);
        let sr_ratio = (sample.sample_rate as f64) / (self.device_sample_rate as f64);
        let base_rate = pitch_ratio * sr_ratio;
        let rate = if is_release || self.pitch_bend_semitones.abs() < 1e-5 {
            base_rate
        } else {
            base_rate * 2.0f64.powf((self.pitch_bend_semitones as f64) / 12.0)
        };

        // Velocity scaling (musical logarithmic curve)
        let vel_norm = (velocity as f32 / 127.0).clamp(0.02, 1.0);
        let vel_curve = vel_norm.powf(1.45);
        let veltrack = (reg.amp_veltrack / 100.0).clamp(0.0, 1.0);
        let vel_gain = (1.0 - veltrack) + veltrack * vel_curve;

        let db_gain = reg.db_gain;
        let rt_atten = if is_release && reg.rt_decay > 0.0 {
            10.0f32.powf((-reg.rt_decay * hold_sec) / 20.0)
        } else {
            1.0
        };

        let base_amp = vel_gain * db_gain * rt_atten * if is_release { 0.42 } else { 0.72 };

        // Subtle player-perspective stereo image: A0 slightly left (-0.28), C8 slightly right (+0.28)
        let key_pan = (((note as f32 - 60.0) / 48.0) * 0.26).clamp(-0.35, 0.35);
        let pan = (reg.pan + key_pan).clamp(-1.0, 1.0);
        let angle = (pan + 1.0) * 0.25 * std::f32::consts::PI;
        let gain_l = base_amp * angle.cos() * 1.414;
        let gain_r = base_amp * angle.sin() * 1.414;

        // Ultra-crisp 0.5ms de-click attack when felt=0, smoothly softening in Felt mode or CC67 Una Corda
        let effective_felt = if !is_release && self.soft_pedal {
            (self.felt_amount + 0.34).min(1.0)
        } else {
            self.felt_amount
        };
        let base_attack = if effective_felt <= 0.02 {
            reg.ampeg_attack.min(0.0005)
        } else {
            reg.ampeg_attack + effective_felt * 0.016
        };
        let attack_sec = base_attack.max(0.0004);
        let attack_inc = 1.0 / (attack_sec * self.device_sample_rate);

        let release_sec = reg.ampeg_release.max(0.08);
        let release_samples = (release_sec * self.device_sample_rate).max(64.0);
        let release_mul = (0.001f32).powf(1.0 / release_samples);

        // Continuous velocity-to-brightness filter + Felt / Una Corda softening
        // Eliminates tonal steps between velocity layers across 1..127
        let vel_fc = 4200.0 + vel_norm.powf(0.85) * 14500.0;
        let felt_fc = 12000.0 - effective_felt * 9200.0;
        let combined_fc = if effective_felt > 0.05 {
            vel_fc.min(felt_fc)
        } else {
            vel_fc
        };
        let felt_cutoff = if combined_fc < 17500.0 || effective_felt > 0.05 {
            let w = 2.0 * std::f32::consts::PI * combined_fc / self.device_sample_rate;
            (w / (1.0 + w)).clamp(0.04, 0.96)
        } else {
            1.0
        };

        // Apply hand-calibrated SFZ offset (backing off 24 frames ≈ 0.5ms to keep the full transient)
        // or fall back to auto-detected waveform onset offset.
        let start_offset = if reg.offset > 0 {
            reg.offset.saturating_sub(24)
        } else {
            sample.onset_offset
        };

        let v = &mut self.voices[slot_idx];
        let was_active = v.active;
        if was_active {
            // Smooth 3ms de-pop tail so voice stealing never causes an audible step/click
            if v.last_out_l.abs().max(v.last_out_r.abs()) > 1e-5 {
                self.declick_l += v.last_out_l;
                self.declick_r += v.last_out_r;
            }
        }
        v.active = true;
        v.note = note;
        v.velocity = velocity;
        v.stage = VoiceStage::Attack;
        v.sample = sample.clone();
        v.pos = (start_offset as f64).min((sample.frames.len().saturating_sub(2)) as f64);
        v.base_rate = base_rate;
        v.rate = rate;
        v.gain_l = gain_l;
        v.gain_r = gain_r;
        v.env = 0.0;
        v.attack_inc = attack_inc;
        v.release_mul = release_mul;
        v.hold_seconds = 0.0;
        v.loop_mode = reg.loop_mode;
        v.is_release_voice = is_release;
        v.group = reg.group;
        v.age = self.age_counter;
        v.lp_l = 0.0;
        v.lp_r = 0.0;
        v.felt_cutoff = felt_cutoff;
        v.peak_level = base_amp.max(0.01);
        v.rendered_frames = 0;
        v.silent_frames = 0;
        v.last_out_l = 0.0;
        v.last_out_r = 0.0;

        if !was_active && self.active_len < self.active_slots.len() {
            self.active_slots[self.active_len] = slot_idx as u16;
            self.active_len += 1;
        }
    }

    /// Cache-friendly block rendering: O(active_voices * frames), zero work when idle.
    #[inline]
    pub fn render_block(
        &mut self,
        frames: usize,
        out_l: &mut [f32],
        out_r: &mut [f32],
        pan_l_base: f32,
        pan_r_base: f32,
        target_vol: f32,
        smoothed_gain: &mut f32,
    ) {
        self.sample_clock = self.sample_clock.wrapping_add(frames as u64);
        let has_declick = self.declick_l.abs().max(self.declick_r.abs()) > 1e-6;
        if self.active_len == 0 && !has_declick {
            *smoothed_gain = target_vol;
            return;
        }

        // Accumulate active voices into stack block buffers (frames <= 64)
        let mut mix_l = [0.0f32; 64];
        let mut mix_r = [0.0f32; 64];

        if has_declick {
            let mut dl = self.declick_l;
            let mut dr = self.declick_r;
            let mul = self.declick_mul;
            for f in 0..frames {
                dl *= mul;
                dr *= mul;
                mix_l[f] += dl;
                mix_r[f] += dr;
            }
            self.declick_l = if dl.abs() < 1e-7 { 0.0 } else { dl };
            self.declick_r = if dr.abs() < 1e-7 { 0.0 } else { dr };
        }

        let rel_fade_start_frames = (0.85 * self.device_sample_rate) as u32;
        let rel_silence_grace_frames = (0.06 * self.device_sample_rate) as u32;
        let rel_silence_limit_frames = (0.04 * self.device_sample_rate) as u32;
        let atk_silence_grace_frames = (0.25 * self.device_sample_rate) as u32;
        let atk_silence_limit_frames = (0.12 * self.device_sample_rate) as u32;

        let mut i = 0;
        while i < self.active_len {
            let slot = self.active_slots[i] as usize;
            let v = &mut self.voices[slot];
            if !v.active {
                self.active_len -= 1;
                self.active_slots[i] = self.active_slots[self.active_len];
                continue;
            }

            let sample_frames = &v.sample.frames;
            let len = sample_frames.len();
            let last_idx = len.saturating_sub(1);
            let mut pos = v.pos;
            let rate = v.rate;
            let gain_l = v.gain_l;
            let gain_r = v.gain_r;
            let mut env = v.env;
            let attack_inc = v.attack_inc;
            let release_mul = v.release_mul;
            let mut stage = v.stage;
            let loop_mode = v.loop_mode;
            let is_release_voice = v.is_release_voice;
            let felt_cutoff = v.felt_cutoff;
            let use_lp = felt_cutoff < 0.99;
            let mut lp_l = v.lp_l;
            let mut lp_r = v.lp_r;
            let mut still_active = true;
            let mut block_peak = 0.0f32;
            let mut last_l = 0.0f32;
            let mut last_r = 0.0f32;

            // Smoothly fade long release-resonance samples after ~0.85s instead of holding slots for ~2.8s
            if is_release_voice
                && stage == VoiceStage::Hold
                && v.rendered_frames >= rel_fade_start_frames
            {
                stage = VoiceStage::Release;
            }

            for f in 0..frames {
                let mut idx = pos as usize;
                if idx + 1 >= len {
                    if loop_mode == LoopMode::Continuous && len > 8 {
                        pos = 0.0;
                        idx = 0;
                    } else {
                        still_active = false;
                        stage = VoiceStage::Finished;
                        break;
                    }
                }

                match stage {
                    VoiceStage::Attack => {
                        env += attack_inc;
                        if env >= 1.0 {
                            env = 1.0;
                            stage = VoiceStage::Hold;
                        }
                    }
                    VoiceStage::Hold | VoiceStage::Sustained => {}
                    VoiceStage::Release => {
                        env *= release_mul;
                        if env < 0.0002 {
                            still_active = false;
                            stage = VoiceStage::Finished;
                            break;
                        }
                    }
                    VoiceStage::Finished => {
                        still_active = false;
                        break;
                    }
                }

                let frac = (pos - (idx as f64)) as f32;
                let i0 = idx.saturating_sub(1);
                let i1 = idx;
                let i2 = if idx + 1 <= last_idx { idx + 1 } else { last_idx };
                let i3 = if idx + 2 <= last_idx { idx + 2 } else { last_idx };

                let s0 = sample_frames[i0];
                let s1 = sample_frames[i1];
                let s2 = sample_frames[i2];
                let s3 = sample_frames[i3];
                let mut sl = hermite4(s0[0], s1[0], s2[0], s3[0], frac);
                let mut sr = hermite4(s0[1], s1[1], s2[1], s3[1], frac);

                if use_lp {
                    lp_l += felt_cutoff * (sl - lp_l);
                    lp_r += felt_cutoff * (sr - lp_r);
                    sl = lp_l;
                    sr = lp_r;
                }

                let out_s_l = sl * env * gain_l;
                let out_s_r = sr * env * gain_r;
                mix_l[f] += out_s_l;
                mix_r[f] += out_s_r;
                last_l = out_s_l;
                last_r = out_s_r;
                let abs_s = out_s_l.abs().max(out_s_r.abs());
                if abs_s > block_peak {
                    block_peak = abs_s;
                }

                pos += rate;
            }

            // Prevent subnormal float accumulation in 1-pole LP filter
            if lp_l.abs() < 1e-20 {
                lp_l = 0.0;
            }
            if lp_r.abs() < 1e-20 {
                lp_r = 0.0;
            }

            v.rendered_frames = v.rendered_frames.saturating_add(frames as u32);
            v.peak_level = (v.peak_level * 0.94).max(block_peak);
            v.last_out_l = last_l;
            v.last_out_r = last_r;

            // Early silent-tail reclamation so inaudible tails don't waste polyphony & CPU
            if still_active && loop_mode != LoopMode::Continuous {
                let threshold = if is_release_voice { 0.00025 } else { 0.00012 };
                if block_peak < threshold {
                    v.silent_frames = v.silent_frames.saturating_add(frames as u32);
                    let (grace, limit) = if is_release_voice {
                        (rel_silence_grace_frames, rel_silence_limit_frames)
                    } else {
                        (atk_silence_grace_frames, atk_silence_limit_frames)
                    };
                    if v.rendered_frames >= grace && v.silent_frames >= limit {
                        still_active = false;
                        stage = VoiceStage::Finished;
                    }
                } else {
                    v.silent_frames = 0;
                }
            }

            v.pos = pos;
            v.env = env;
            v.stage = stage;
            v.lp_l = lp_l;
            v.lp_r = lp_r;
            v.active = still_active;

            if !still_active {
                self.active_len -= 1;
                self.active_slots[i] = self.active_slots[self.active_len];
            } else {
                i += 1;
            }
        }

        // Apply smoothed per-track volume & stereo pan
        let mut g = *smoothed_gain;
        for f in 0..frames {
            g += (target_vol - g) * 0.005;
            out_l[f] += mix_l[f] * pan_l_base * g;
            out_r[f] += mix_r[f] * pan_r_base * g;
        }
        *smoothed_gain = g;
    }

    pub fn is_sustain_active(&self) -> bool {
        self.sustain_pedal
    }
}

#[inline]
fn hermite4(y0: f32, y1: f32, y2: f32, y3: f32, t: f32) -> f32 {
    let c0 = y1;
    let c1 = 0.5 * (y2 - y0);
    let c2 = y0 - 2.5 * y1 + 2.0 * y2 - 0.5 * y3;
    let c3 = 0.5 * (y3 - y0) + 1.5 * (y1 - y2);
    ((c3 * t + c2) * t + c1) * t + c0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_note_name_parsing() {
        assert_eq!(parse_midi_note("c4"), Some(60));
        assert_eq!(parse_midi_note("A0"), Some(21));
        assert_eq!(parse_midi_note("c#0"), Some(13));
        assert_eq!(parse_midi_note("88"), Some(88));
    }

    #[test]
    fn test_load_salamander_retuned_8vel() {
        let sfz_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("resources/salamander/Salamander_Retuned_8Vel.sfz");
        if sfz_path.exists() {
            let inst = SfzInstrument::load(&sfz_path).expect("Salamander SFZ should load");
            let attack_regions = inst
                .regions
                .iter()
                .filter(|r| !r.disabled_keys && r.on_cc64_down.is_none() && r.trigger == TriggerMode::Attack)
                .count();
            let release_regions = inst
                .regions
                .iter()
                .filter(|r| !r.disabled_keys && r.trigger == TriggerMode::Release)
                .count();
            let pedal_regions = inst
                .regions
                .iter()
                .filter(|r| r.on_cc64_down.is_some())
                .count();

            assert_eq!(attack_regions, 240, "Expected 30 keys x 8 velocity layers = 240 regions");
            assert!(release_regions >= 100, "Expected hammer + harmonic release regions");
            assert_eq!(pedal_regions, 4, "Expected 2 pedal down + 2 pedal up regions");
        }
    }

    #[test]
    fn test_rapid_chord_switching_preserves_all_notes_and_bounds_polyphony() {
        let sfz_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("resources/salamander/Salamander_Retuned_8Vel.sfz");
        if !sfz_path.exists() {
            return;
        }
        let inst = Arc::new(SfzInstrument::load(&sfz_path).expect("Salamander SFZ should load"));
        let sr = 48_000.0f32;

        let dft_mag_at_midi = |buf: &[f32], midi: u8| -> f32 {
            let freq = 440.0 * 2.0f32.powf((midi as f32 - 69.0) / 12.0);
            let mut re = 0.0f32;
            let mut im = 0.0f32;
            for (i, &x) in buf.iter().enumerate() {
                let phase = std::f32::consts::TAU * freq * (i as f32) / sr;
                re += x * phase.cos();
                im -= x * phase.sin();
            }
            (re * re + im * im).sqrt() / (buf.len() as f32)
        };

        let chords: [[u8; 5]; 6] = [
            [48, 55, 60, 64, 67],
            [43, 50, 55, 59, 62],
            [45, 52, 57, 60, 64],
            [52, 59, 64, 67, 71],
            [53, 60, 65, 69, 72],
            [50, 57, 62, 65, 69],
        ];
        let test_chord: [u8; 5] = [42, 49, 54, 58, 61];
        let eval_len = (0.15 * sr) as usize;

        let mut clean = SfzSampler::new(sr);
        clean.set_instrument(inst.clone());
        for (i, &p) in test_chord.iter().enumerate() {
            clean.note_on(p, 80 + (i as u8) * 3);
        }
        let mut clean_l = vec![0.0f32; eval_len];
        let mut clean_r = vec![0.0f32; eval_len];
        let mut gc = 1.0f32;
        for off in (0..eval_len).step_by(64) {
            let chunk = (eval_len - off).min(64);
            clean.render_block(
                chunk,
                &mut clean_l[off..off + chunk],
                &mut clean_r[off..off + chunk],
                1.0,
                1.0,
                1.0,
                &mut gc,
            );
        }

        // Stress-test rapid chord switching (25 switches every 60ms) followed by 2ms gap and a 5-note chord
        let mut busy = SfzSampler::new(sr);
        busy.set_instrument(inst);
        let mut tmp_l = [0.0f32; 64];
        let mut tmp_r = [0.0f32; 64];
        let mut gb = 1.0f32;
        let step_samples = (0.06 * sr) as usize;
        let mut active_chord: Option<[u8; 5]> = None;
        let mut max_delta = 0.0f32;
        let mut prev_l = 0.0f32;

        for step in 0..25 {
            if let Some(prev) = active_chord {
                for &p in &prev {
                    busy.note_off(p);
                }
            }
            let cur = chords[(step + 1) % chords.len()];
            for (i, &p) in cur.iter().enumerate() {
                busy.note_on(p, 80 + (i as u8) * 3);
            }
            active_chord = Some(cur);
            for _ in (0..step_samples).step_by(64) {
                tmp_l.fill(0.0);
                tmp_r.fill(0.0);
                busy.render_block(64, &mut tmp_l, &mut tmp_r, 1.0, 1.0, 1.0, &mut gb);
                for &x in &tmp_l {
                    max_delta = max_delta.max((x - prev_l).abs());
                    prev_l = x;
                }
            }
        }
        assert!(
            busy.active_voice_count() <= MAX_VOICES,
            "Active voice count must stay within MAX_VOICES"
        );

        if let Some(prev) = active_chord {
            for &p in &prev {
                busy.note_off(p);
            }
        }
        // 2ms transit gap so prior release voices leave Attack stage
        for _ in (0..(0.002 * sr) as usize).step_by(64) {
            tmp_l.fill(0.0);
            tmp_r.fill(0.0);
            busy.render_block(64, &mut tmp_l, &mut tmp_r, 1.0, 1.0, 1.0, &mut gb);
        }
        for (i, &p) in test_chord.iter().enumerate() {
            busy.note_on(p, 80 + (i as u8) * 3);
        }

        let mut busy_l = vec![0.0f32; eval_len];
        let mut busy_r = vec![0.0f32; eval_len];
        for off in (0..eval_len).step_by(64) {
            let chunk = (eval_len - off).min(64);
            busy.render_block(
                chunk,
                &mut busy_l[off..off + chunk],
                &mut busy_r[off..off + chunk],
                1.0,
                1.0,
                1.0,
                &mut gb,
            );
        }

        for &p in &test_chord {
            let mc = dft_mag_at_midi(&clean_l, p);
            let mb = dft_mag_at_midi(&busy_l, p);
            assert!(
                mb >= mc * 0.75,
                "Note {} was cannibalized/dropped during rapid chord switch (clean={:.5}, busy={:.5})",
                p,
                mc,
                mb
            );
        }
        assert!(
            max_delta < 0.25,
            "Unexpected click/discontinuity during rapid chord switching (max_delta={:.4})",
            max_delta
        );
    }
}
