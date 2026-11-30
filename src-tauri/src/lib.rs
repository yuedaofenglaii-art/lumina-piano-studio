#[cfg(all(not(debug_assertions), not(test), dev))]
compile_error!(
    "禁止直接运行 `cargo build --release`（缺少 Tauri custom-protocol 会导致离线 exe 去连 localhost:1420）。请改用 `npm.cmd run app:build` 或 `npm.cmd run app:portable`！"
);

pub mod audio_export;
pub mod dsp;
pub mod engine;
pub mod midi_in;
pub mod sequencer;
pub mod sf2;
pub mod sfz;
#[cfg(target_os = "windows")]
pub mod wasapi_out;

use audio_export::AudioExportFormat;
use dsp::DspParams;
use engine::{AudioBackendInfo, AudioEngine, AudioOutputMode, BankInfo, EngineCmd, EngineStatus};
use midi_in::{MidiInputConfig, MidiInputManager, MidiInputStatus};
use sequencer::{export_midi_file, import_midi_file, ProjectData, TrackInstrument};
use std::path::PathBuf;
use std::sync::Arc;
use tauri::{Manager, State};

struct AppState {
    engine: Arc<AudioEngine>,
    midi_in: Arc<MidiInputManager>,
}

#[tauri::command]
fn get_engine_status(state: State<AppState>) -> EngineStatus {
    state.engine.status()
}

#[tauri::command]
async fn set_audio_mode(
    state: State<'_, AppState>,
    mode: AudioOutputMode,
) -> Result<AudioBackendInfo, String> {
    let engine = state.engine.clone();
    tauri::async_runtime::spawn_blocking(move || engine.set_audio_mode(mode))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
fn get_banks(state: State<AppState>) -> Vec<BankInfo> {
    state.engine.get_banks()
}

#[tauri::command]
fn note_on(state: State<AppState>, track_idx: usize, pitch: u8, velocity: u8) {
    state.engine.send(EngineCmd::NoteOn {
        track_idx,
        pitch,
        velocity,
    });
}

#[tauri::command]
fn note_off(state: State<AppState>, track_idx: usize, pitch: u8) {
    state
        .engine
        .send(EngineCmd::NoteOff { track_idx, pitch });
}

#[tauri::command]
fn trigger_chord(
    state: State<AppState>,
    track_idx: usize,
    pitches: Vec<u8>,
    velocities: Vec<u8>,
    arp_step_ms: f32,
) {
    let mut notes = [(0u8, 0u8); 12];
    let count = pitches.len().min(velocities.len()).min(12);
    for i in 0..count {
        notes[i] = (pitches[i], velocities[i]);
    }
    state.engine.send(EngineCmd::TriggerChord {
        track_idx,
        notes,
        count: count as u8,
        arp_step_ms: arp_step_ms.max(0.0),
    });
}

#[tauri::command]
fn release_chord(state: State<AppState>, track_idx: usize) {
    state
        .engine
        .send(EngineCmd::ReleaseChord { track_idx });
}

#[tauri::command]
fn set_sustain(state: State<AppState>, track_idx: usize, down: bool) {
    state
        .engine
        .send(EngineCmd::SetSustain { track_idx, down });
}

#[tauri::command]
fn all_notes_off(state: State<AppState>) {
    state.midi_in.release_all_held();
    state.engine.send(EngineCmd::AllNotesOff);
}

#[tauri::command]
fn get_midi_input_status(state: State<AppState>) -> MidiInputStatus {
    state.midi_in.status()
}

#[tauri::command]
async fn refresh_midi_devices(state: State<'_, AppState>) -> Result<MidiInputStatus, String> {
    let mgr = state.midi_in.clone();
    tauri::async_runtime::spawn_blocking(move || mgr.refresh_devices())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn set_midi_input_config(
    state: State<'_, AppState>,
    config: MidiInputConfig,
) -> Result<MidiInputStatus, String> {
    let mgr = state.midi_in.clone();
    tauri::async_runtime::spawn_blocking(move || mgr.set_config(config))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn set_midi_active_track(state: State<AppState>, track_idx: usize) {
    state.midi_in.set_active_track(track_idx);
}

#[tauri::command]
fn set_track_instrument(state: State<AppState>, track_idx: usize, instrument: TrackInstrument) {
    state.engine.send(EngineCmd::SetTrackInstrument {
        track_idx,
        instrument,
    });
}

#[tauri::command]
fn set_master_dsp(
    state: State<AppState>,
    tone: f32,
    reverb_mix: f32,
    reverb_size: f32,
    resonance: f32,
    master_gain: f32,
) {
    state.engine.send(EngineCmd::SetDsp(DspParams {
        tone,
        reverb_mix,
        reverb_size,
        resonance,
        master_gain,
    }));
}

#[tauri::command]
async fn sync_project(state: State<'_, AppState>, project: ProjectData) -> Result<(), String> {
    let engine = state.engine.clone();
    tauri::async_runtime::spawn_blocking(move || {
        engine.sync_project(project);
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
fn transport_control(state: State<AppState>, action: String, beat: Option<f64>) {
    match action.as_str() {
        "play" => state.engine.send(EngineCmd::Play),
        "pause" => state.engine.send(EngineCmd::Pause),
        "stop" => state.engine.send(EngineCmd::Stop),
        "seek" => {
            if let Some(b) = beat {
                state.engine.send(EngineCmd::Seek(b));
            }
        }
        _ => {}
    }
}

#[tauri::command]
async fn import_soundfont(state: State<'_, AppState>, path: String) -> Result<BankInfo, String> {
    let engine = state.engine.clone();
    tauri::async_runtime::spawn_blocking(move || {
        engine
            .import_soundfont(&PathBuf::from(path))
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn import_midi(path: String) -> Result<ProjectData, String> {
    tauri::async_runtime::spawn_blocking(move || {
        import_midi_file(&PathBuf::from(path)).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn export_midi(path: String, project: ProjectData) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        export_midi_file(&PathBuf::from(path), &project).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn export_wav(
    state: State<'_, AppState>,
    path: String,
    project: ProjectData,
) -> Result<(), String> {
    let engine = state.engine.clone();
    tauri::async_runtime::spawn_blocking(move || {
        engine
            .export_wav(&PathBuf::from(path), &project)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn export_audio(
    state: State<'_, AppState>,
    path: String,
    project: ProjectData,
    format: AudioExportFormat,
) -> Result<(), String> {
    let engine = state.engine.clone();
    tauri::async_runtime::spawn_blocking(move || {
        engine
            .export_audio(&PathBuf::from(path), &project, format)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn get_default_project() -> ProjectData {
    ProjectData::default()
}

const WORKSPACE_AUTOSAVE_FILE: &str = if cfg!(dev) {
    "workspace_autosave.dev.json"
} else {
    "workspace_autosave.json"
};

#[tauri::command]
async fn save_workspace_autosave(app: tauri::AppHandle, json_data: String) -> Result<(), String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let tmp_path = dir.join(format!("{WORKSPACE_AUTOSAVE_FILE}.tmp"));
        let target_path = dir.join(WORKSPACE_AUTOSAVE_FILE);
        std::fs::write(&tmp_path, json_data).map_err(|e| e.to_string())?;
        std::fs::rename(&tmp_path, &target_path).map_err(|e| e.to_string())?;
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn load_workspace_autosave(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || -> Result<Option<String>, String> {
        let target_path = dir.join(WORKSPACE_AUTOSAVE_FILE);
        if !target_path.exists() {
            return Ok(None);
        }
        let content = std::fs::read_to_string(&target_path).map_err(|e| e.to_string())?;
        Ok(Some(content))
    })
    .await
    .map_err(|e| e.to_string())?
}

fn write_lumina_project_atomic(path: &std::path::Path, project: &ProjectData) -> Result<(), String> {
    let text = serde_json::to_string_pretty(project).map_err(|e| e.to_string())?;
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
    }
    let tmp_name = format!(
        ".{}.{}.tmp",
        path.file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("lumina"),
        std::process::id()
    );
    let tmp_path = path.with_file_name(tmp_name);
    std::fs::write(&tmp_path, text).map_err(|e| {
        let _ = std::fs::remove_file(&tmp_path);
        e.to_string()
    })?;
    if let Err(e) = std::fs::rename(&tmp_path, path) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(e.to_string());
    }
    Ok(())
}

#[tauri::command]
async fn save_lumina_project(path: String, project: ProjectData) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        write_lumina_project_atomic(&PathBuf::from(&path), &project)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn load_lumina_project(path: String) -> Result<ProjectData, String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<ProjectData, String> {
        let text = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
        serde_json::from_str::<ProjectData>(&text).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let exe_res = std::env::current_exe()
                .ok()
                .and_then(|p| p.parent().map(|d| d.join("resources")));
            let manifest_res = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("resources");

            let resource_dir = [
                app.path().resource_dir().ok(),
                exe_res,
                Some(manifest_res),
                Some(PathBuf::from("resources")),
            ]
            .into_iter()
            .flatten()
            .find(|p| p.join("salamander").exists() || p.join("resources/salamander").exists())
            .unwrap_or_else(|| PathBuf::from("resources"));

            let engine = Arc::new(
                AudioEngine::start(resource_dir)
                    .expect("Failed to start Lumina Audio Engine"),
            );
            let midi_in = Arc::new(MidiInputManager::start(
                engine.clone(),
                app.handle().clone(),
            ));
            app.manage(AppState { engine, midi_in });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_engine_status,
            set_audio_mode,
            get_banks,
            note_on,
            note_off,
            trigger_chord,
            release_chord,
            set_sustain,
            all_notes_off,
            get_midi_input_status,
            refresh_midi_devices,
            set_midi_input_config,
            set_midi_active_track,
            set_track_instrument,
            set_master_dsp,
            sync_project,
            transport_control,
            import_soundfont,
            import_midi,
            export_midi,
            export_wav,
            export_audio,
            get_default_project,
            save_workspace_autosave,
            load_workspace_autosave,
            save_lumina_project,
            load_lumina_project,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_lumina_atomic_save_and_dsp_roundtrip() {
        let dir = std::env::temp_dir().join(format!("lumina_save_test_{}", std::process::id()));
        let path = dir.join("夜曲.lumina");

        let mut proj = ProjectData::default();
        proj.title = "夜曲".to_string();
        proj.dsp = Some(DspParams {
            tone: -0.25,
            reverb_mix: 0.42,
            reverb_size: 0.75,
            resonance: 0.5,
            master_gain: 0.88,
        });

        write_lumina_project_atomic(&path, &proj).expect("initial save");
        // Overwrite existing file atomically
        proj.title = "夜曲_改".to_string();
        write_lumina_project_atomic(&path, &proj).expect("overwrite save");

        let text = std::fs::read_to_string(&path).expect("read saved");
        let loaded: ProjectData = serde_json::from_str(&text).expect("deserialize");
        assert_eq!(loaded.title, "夜曲_改");
        assert_eq!(loaded.dsp, proj.dsp);

        // Verify legacy JSON without `dsp` field still deserializes cleanly
        let mut legacy = proj.clone();
        legacy.dsp = None;
        let legacy_json = serde_json::to_string(&legacy).expect("serialize legacy");
        assert!(!legacy_json.contains("\"dsp\""));
        let loaded_legacy: ProjectData = serde_json::from_str(&legacy_json).expect("deserialize legacy");
        assert!(loaded_legacy.dsp.is_none());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
