//! Native Windows WASAPI ultra-low-latency audio output backend:
//! - Default: Windows 10/11 `IAudioClient3::InitializeSharedAudioStream` using the device's
//!   true minimum hardware period (typically 128-192 frames = 2.7-4.0 ms @ 48 kHz) without
//!   blocking other applications.
//! - Optional: WASAPI Exclusive Mode (`AUDCLNT_SHAREMODE_EXCLUSIVE`) bypassing the Windows
//!   system mixer with official `AUDCLNT_E_BUFFER_SIZE_NOT_ALIGNED` retry & multi-format fallback.

#![cfg(target_os = "windows")]

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::ptr;
use std::slice;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use windows::core::{Interface, GUID, PWSTR};
use windows::Win32::Devices::Properties;
use windows::Win32::Foundation::{CloseHandle, HANDLE, WAIT_OBJECT_0};
use windows::Win32::Media::Audio::{
    self, IAudioClient, IAudioClient3, IAudioRenderClient, IMMDevice, IMMDeviceEnumerator,
    MMDeviceEnumerator, AUDCLNT_BUFFERFLAGS_SILENT, AUDCLNT_E_BUFFER_SIZE_NOT_ALIGNED,
    AUDCLNT_SHAREMODE_EXCLUSIVE, AUDCLNT_STREAMFLAGS_EVENTCALLBACK, WAVEFORMATEX,
    WAVEFORMATEXTENSIBLE, WAVEFORMATEXTENSIBLE_0,
};
use windows::Win32::Media::KernelStreaming::{
    KSDATAFORMAT_SUBTYPE_PCM, WAVE_FORMAT_EXTENSIBLE,
};
use windows::Win32::Media::Multimedia::{KSDATAFORMAT_SUBTYPE_IEEE_FLOAT, WAVE_FORMAT_IEEE_FLOAT};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL,
    COINIT_MULTITHREADED, STGM_READ,
};
use windows::Win32::System::Threading::{
    CreateEventW, GetCurrentThread, SetThreadPriority, WaitForSingleObject,
    THREAD_PRIORITY_TIME_CRITICAL,
};
use windows::Win32::System::Variant::VT_LPWSTR;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AudioOutputMode {
    SharedLowLatency,
    Exclusive,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AudioBackendInfo {
    pub mode: AudioOutputMode,
    pub backend_label: String,
    pub device_name: String,
    pub sample_rate: u32,
    pub buffer_frames: u32,
    pub latency_ms: f32,
    pub is_bluetooth: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OutputSampleFormat {
    F32,
    I32,
    I24In32,
    I16,
}

pub struct ComGuard;

impl ComGuard {
    pub fn init() -> Self {
        unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        }
        Self
    }
}

impl Drop for ComGuard {
    fn drop(&mut self) {
        unsafe {
            CoUninitialize();
        }
    }
}

struct CoMemGuard<T>(*mut T);

impl<T> Drop for CoMemGuard<T> {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                CoTaskMemFree(Some(self.0 as *const _));
            }
        }
    }
}

struct HandleGuard(HANDLE);

impl Drop for HandleGuard {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }
}

struct MmcssGuard(isize);

impl MmcssGuard {
    fn boost_pro_audio() -> Self {
        #[link(name = "avrt")]
        extern "system" {
            fn AvSetMmThreadCharacteristicsW(task_name: *const u16, task_index: *mut u32) -> isize;
            fn AvRevertMmThreadCharacteristics(avrt_handle: isize) -> i32;
        }
        const PRO_AUDIO: [u16; 10] = [
            b'P' as u16,
            b'r' as u16,
            b'o' as u16,
            b' ' as u16,
            b'A' as u16,
            b'u' as u16,
            b'd' as u16,
            b'i' as u16,
            b'o' as u16,
            0,
        ];
        let mut task_idx: u32 = 0;
        let handle = unsafe {
            let _ = SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_TIME_CRITICAL);
            AvSetMmThreadCharacteristicsW(PRO_AUDIO.as_ptr(), &mut task_idx)
        };
        let _ = AvRevertMmThreadCharacteristics;
        Self(handle)
    }
}

impl Drop for MmcssGuard {
    fn drop(&mut self) {
        if self.0 != 0 {
            #[link(name = "avrt")]
            extern "system" {
                fn AvRevertMmThreadCharacteristics(avrt_handle: isize) -> i32;
            }
            unsafe {
                let _ = AvRevertMmThreadCharacteristics(self.0);
            }
        }
    }
}

fn guid_eq(a: &GUID, b: &GUID) -> bool {
    (a.data1, a.data2, a.data3, a.data4) == (b.data1, b.data2, b.data3, b.data4)
}

unsafe fn detect_sample_format(fmt: *const WAVEFORMATEX) -> Option<OutputSampleFormat> {
    let wf = &*fmt;
    match (wf.wFormatTag as u32, wf.wBitsPerSample) {
        (WAVE_FORMAT_IEEE_FLOAT, 32) => Some(OutputSampleFormat::F32),
        (Audio::WAVE_FORMAT_PCM, 16) => Some(OutputSampleFormat::I16),
        (Audio::WAVE_FORMAT_PCM, 32) => Some(OutputSampleFormat::I32),
        (WAVE_FORMAT_EXTENSIBLE, bits) => {
            let ext = &*(fmt as *const WAVEFORMATEXTENSIBLE);
            let sub = ext.SubFormat;
            let valid = ext.Samples.wValidBitsPerSample;
            if guid_eq(&sub, &KSDATAFORMAT_SUBTYPE_IEEE_FLOAT) && bits == 32 {
                Some(OutputSampleFormat::F32)
            } else if guid_eq(&sub, &KSDATAFORMAT_SUBTYPE_PCM) {
                match (bits, valid) {
                    (16, _) => Some(OutputSampleFormat::I16),
                    (32, 24) => Some(OutputSampleFormat::I24In32),
                    (32, _) => Some(OutputSampleFormat::I32),
                    _ => None,
                }
            } else {
                None
            }
        }
        _ => None,
    }
}

unsafe fn read_device_metadata(device: &IMMDevice) -> (String, bool) {
    let mut friendly = "Windows 默认音频设备".to_string();
    let mut is_bt = false;

    if let Ok(store) = device.OpenPropertyStore(STGM_READ) {
        let read_str = |key: *const windows::Win32::UI::Shell::PropertiesSystem::PROPERTYKEY| -> Option<String> {
            let val = store.GetValue(key).ok()?;
            let raw = val.as_raw().Anonymous.Anonymous;
            if raw.vt != VT_LPWSTR.0 {
                return None;
            }
            let ptr = *(&raw.Anonymous as *const _ as *const *const u16);
            if ptr.is_null() {
                return None;
            }
            let mut len = 0usize;
            while *ptr.add(len) != 0 {
                len += 1;
            }
            Some(String::from_utf16_lossy(slice::from_raw_parts(ptr, len)))
        };

        if let Some(name) = read_str(&Properties::DEVPKEY_Device_FriendlyName as *const _ as *const _) {
            if !name.trim().is_empty() {
                friendly = name;
            }
        }
        if let Some(enum_name) = read_str(&Properties::DEVPKEY_Device_EnumeratorName as *const _ as *const _) {
            let upper = enum_name.to_ascii_uppercase();
            if upper.contains("BTH") {
                is_bt = true;
            }
        }
        if let Some(id_pwstr) = device.GetId().ok() {
            let id_str = pwstr_to_string(id_pwstr);
            CoTaskMemFree(Some(id_pwstr.0 as *const _));
            if id_str.to_ascii_uppercase().contains("BTHENUM") {
                is_bt = true;
            }
        }
    }

    let lower = friendly.to_lowercase();
    if lower.contains("bluetooth")
        || lower.contains("蓝牙")
        || lower.contains("hands-free")
        || lower.contains("airpods")
        || lower.contains("freebuds")
        || lower.contains("galaxy buds")
        || lower.contains("wh-1000")
        || lower.contains("wf-1000")
        || lower.contains("tws")
    {
        is_bt = true;
    }

    (friendly, is_bt)
}

unsafe fn pwstr_to_string(p: PWSTR) -> String {
    if p.0.is_null() {
        return String::new();
    }
    let mut len = 0usize;
    while *p.0.add(len) != 0 {
        len += 1;
    }
    String::from_utf16_lossy(slice::from_raw_parts(p.0, len))
}

fn make_pcm_extensible(sample_rate: u32, channels: u16, container_bits: u16, valid_bits: u16) -> WAVEFORMATEXTENSIBLE {
    let block_align = channels * (container_bits / 8);
    WAVEFORMATEXTENSIBLE {
        Format: WAVEFORMATEX {
            wFormatTag: WAVE_FORMAT_EXTENSIBLE as u16,
            nChannels: channels,
            nSamplesPerSec: sample_rate,
            nAvgBytesPerSec: sample_rate * (block_align as u32),
            nBlockAlign: block_align,
            wBitsPerSample: container_bits,
            cbSize: 22,
        },
        Samples: WAVEFORMATEXTENSIBLE_0 {
            wValidBitsPerSample: valid_bits,
        },
        dwChannelMask: if channels == 1 { 0x4 } else { 0x3 },
        SubFormat: KSDATAFORMAT_SUBTYPE_PCM,
    }
}

fn make_f32_extensible(sample_rate: u32, channels: u16) -> WAVEFORMATEXTENSIBLE {
    let block_align = channels * 4;
    WAVEFORMATEXTENSIBLE {
        Format: WAVEFORMATEX {
            wFormatTag: WAVE_FORMAT_EXTENSIBLE as u16,
            nChannels: channels,
            nSamplesPerSec: sample_rate,
            nAvgBytesPerSec: sample_rate * (block_align as u32),
            nBlockAlign: block_align,
            wBitsPerSample: 32,
            cbSize: 22,
        },
        Samples: WAVEFORMATEXTENSIBLE_0 {
            wValidBitsPerSample: 32,
        },
        dwChannelMask: if channels == 1 { 0x4 } else { 0x3 },
        SubFormat: KSDATAFORMAT_SUBTYPE_IEEE_FLOAT,
    }
}

fn make_pcm16_simple(sample_rate: u32, channels: u16) -> WAVEFORMATEX {
    let block_align = channels * 2;
    WAVEFORMATEX {
        wFormatTag: Audio::WAVE_FORMAT_PCM as u16,
        nChannels: channels,
        nSamplesPerSec: sample_rate,
        nAvgBytesPerSec: sample_rate * (block_align as u32),
        nBlockAlign: block_align,
        wBitsPerSample: 16,
        cbSize: 0,
    }
}

unsafe fn write_interleaved(
    dst: *mut u8,
    frames: usize,
    channels: usize,
    fmt: OutputSampleFormat,
    src_l: &[f32],
    src_r: &[f32],
) {
    match fmt {
        OutputSampleFormat::F32 => {
            let out = slice::from_raw_parts_mut(dst as *mut f32, frames * channels);
            for (i, frame) in out.chunks_exact_mut(channels).enumerate() {
                let l = src_l[i];
                let r = src_r[i];
                if channels >= 2 {
                    frame[0] = l;
                    frame[1] = r;
                    for ch in &mut frame[2..] {
                        *ch = 0.0;
                    }
                } else if channels == 1 {
                    frame[0] = (l + r) * 0.5;
                }
            }
        }
        OutputSampleFormat::I32 => {
            let out = slice::from_raw_parts_mut(dst as *mut i32, frames * channels);
            const SCALE: f32 = 2_147_483_520.0;
            for (i, frame) in out.chunks_exact_mut(channels).enumerate() {
                let l = (src_l[i].clamp(-1.0, 1.0) * SCALE) as i32;
                let r = (src_r[i].clamp(-1.0, 1.0) * SCALE) as i32;
                if channels >= 2 {
                    frame[0] = l;
                    frame[1] = r;
                    for ch in &mut frame[2..] {
                        *ch = 0;
                    }
                } else if channels == 1 {
                    frame[0] = (((src_l[i] + src_r[i]) * 0.5).clamp(-1.0, 1.0) * SCALE) as i32;
                }
            }
        }
        OutputSampleFormat::I24In32 => {
            let out = slice::from_raw_parts_mut(dst as *mut i32, frames * channels);
            const SCALE: f32 = 8_388_607.0;
            for (i, frame) in out.chunks_exact_mut(channels).enumerate() {
                let l = ((src_l[i].clamp(-1.0, 1.0) * SCALE) as i32) << 8;
                let r = ((src_r[i].clamp(-1.0, 1.0) * SCALE) as i32) << 8;
                if channels >= 2 {
                    frame[0] = l;
                    frame[1] = r;
                    for ch in &mut frame[2..] {
                        *ch = 0;
                    }
                } else if channels == 1 {
                    frame[0] = ((((src_l[i] + src_r[i]) * 0.5).clamp(-1.0, 1.0) * SCALE) as i32) << 8;
                }
            }
        }
        OutputSampleFormat::I16 => {
            let out = slice::from_raw_parts_mut(dst as *mut i16, frames * channels);
            const SCALE: f32 = 32767.0;
            for (i, frame) in out.chunks_exact_mut(channels).enumerate() {
                let l = (src_l[i].clamp(-1.0, 1.0) * SCALE) as i16;
                let r = (src_r[i].clamp(-1.0, 1.0) * SCALE) as i16;
                if channels >= 2 {
                    frame[0] = l;
                    frame[1] = r;
                    for ch in &mut frame[2..] {
                        *ch = 0;
                    }
                } else if channels == 1 {
                    frame[0] = (((src_l[i] + src_r[i]) * 0.5).clamp(-1.0, 1.0) * SCALE) as i16;
                }
            }
        }
    }
}

pub struct PreparedWasapiStream {
    audio_client: IAudioClient,
    render_client: IAudioRenderClient,
    event: HandleGuard,
    exclusive: bool,
    channels: usize,
    sample_format: OutputSampleFormat,
    buffer_frames: u32,
    pub info: AudioBackendInfo,
}

unsafe fn get_default_endpoint() -> Result<IMMDevice> {
    let enumerator: IMMDeviceEnumerator =
        CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)
            .context("无法创建 Windows 音频设备枚举器")?;
    enumerator
        .GetDefaultAudioEndpoint(Audio::eRender, Audio::eConsole)
        .context("未检测到可用的默认音频输出设备")
}

/// Prepare a Windows 10/11 `IAudioClient3` shared low-latency stream using the device's minimum period.
fn prepare_shared_low_latency() -> Result<PreparedWasapiStream> {
    unsafe {
        let device = get_default_endpoint()?;
        let (device_name, is_bluetooth) = read_device_metadata(&device);

        let client3: IAudioClient3 = device
            .Activate(CLSCTX_ALL, None)
            .context("设备不支持 IAudioClient3 低延迟接口")?;

        let mix_ptr = client3
            .GetMixFormat()
            .context("无法获取 WASAPI 混音格式")?;
        let _mix_guard = CoMemGuard(mix_ptr);

        let sample_format =
            detect_sample_format(mix_ptr).context("不支持的 WASAPI 共享采样格式")?;
        let wf = &*mix_ptr;
        let sample_rate = wf.nSamplesPerSec;
        let channels = wf.nChannels as usize;

        let mut default_period: u32 = 0;
        let mut fundamental_period: u32 = 0;
        let mut min_period: u32 = 0;
        let mut max_period: u32 = 0;
        client3
            .GetSharedModeEnginePeriod(
                mix_ptr,
                &mut default_period,
                &mut fundamental_period,
                &mut min_period,
                &mut max_period,
            )
            .context("无法查询共享模式最小音频周期")?;

        // Choose a low-latency yet jitter-resilient engine period aligned to `fundamental_period`:
        // - Bluetooth A2DP has ~120-250ms radio latency; use `default_period` to avoid needless underruns.
        // - Wired/native devices: target >= 192 frames (~4.0ms @ 48kHz), aligned to `fundamental_period`
        //   and clamped to [min_period, max_period], preserving ultra-low latency with scheduling headroom.
        let safe_max = max_period.max(min_period);
        let target_period = if is_bluetooth {
            default_period.clamp(min_period, safe_max)
        } else {
            let desired_min = ((sample_rate as u64 * 4) / 1000).max(192) as u32;
            let mut p = min_period.max(desired_min);
            if fundamental_period > 0 {
                let rem = p % fundamental_period;
                if rem != 0 {
                    p = p.saturating_add(fundamental_period - rem);
                }
            }
            p.clamp(min_period, safe_max)
        };

        let init_res = client3.InitializeSharedAudioStream(
            AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
            target_period,
            mix_ptr,
            None,
        );

        let (audio_client, chosen_period) = if init_res.is_ok() {
            (client3.cast::<IAudioClient>()?, target_period)
        } else {
            // Re-activate fresh IAudioClient3 and retry with default period
            let fresh: IAudioClient3 = device.Activate(CLSCTX_ALL, None)?;
            fresh
                .InitializeSharedAudioStream(
                    AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
                    default_period,
                    mix_ptr,
                    None,
                )
                .context("IAudioClient3 共享低延迟流初始化失败")?;
            (fresh.cast::<IAudioClient>()?, default_period)
        };

        let event = HandleGuard(
            CreateEventW(None, false, false, None).context("创建音频同步事件失败")?,
        );
        audio_client
            .SetEventHandle(event.0)
            .context("绑定 WASAPI 事件句柄失败")?;

        let buffer_frames = audio_client.GetBufferSize().context("获取缓冲大小失败")?;
        let render_client: IAudioRenderClient = audio_client
            .GetService()
            .context("获取 IAudioRenderClient 失败")?;

        let latency_ms = (chosen_period as f32 / sample_rate.max(1) as f32) * 1000.0;
        let info = AudioBackendInfo {
            mode: AudioOutputMode::SharedLowLatency,
            backend_label: "WASAPI3 共享低延迟".to_string(),
            device_name,
            sample_rate,
            buffer_frames: chosen_period,
            latency_ms,
            is_bluetooth,
        };

        Ok(PreparedWasapiStream {
            audio_client,
            render_client,
            event,
            exclusive: false,
            channels,
            sample_format,
            buffer_frames,
            info,
        })
    }
}

/// Prepare a WASAPI Exclusive Mode stream bypassing Windows system mixer, with official alignment retry.
fn prepare_exclusive() -> Result<PreparedWasapiStream> {
    unsafe {
        let device = get_default_endpoint()?;
        let (device_name, is_bluetooth) = read_device_metadata(&device);

        let probe_client: IAudioClient = device
            .Activate(CLSCTX_ALL, None)
            .context("无法激活 IAudioClient")?;

        let mix_ptr = probe_client.GetMixFormat().context("无法获取混音格式")?;
        let _mix_guard = CoMemGuard(mix_ptr);
        let mix_sr = (*mix_ptr).nSamplesPerSec;

        let mut default_period_hns: i64 = 0;
        let mut min_period_hns: i64 = 0;
        probe_client
            .GetDevicePeriod(Some(&mut default_period_hns), Some(&mut min_period_hns))
            .context("无法获取设备独占周期")?;

        // Build candidate exclusive formats in descending fidelity order
        enum FormatCandidate {
            Ext(WAVEFORMATEXTENSIBLE, OutputSampleFormat),
            Simple(WAVEFORMATEX, OutputSampleFormat),
        }
        impl FormatCandidate {
            fn as_ptr(&self) -> *const WAVEFORMATEX {
                match self {
                    Self::Ext(e, _) => &e.Format as *const WAVEFORMATEX,
                    Self::Simple(s, _) => s as *const WAVEFORMATEX,
                }
            }
            fn sample_rate(&self) -> u32 {
                unsafe { (*self.as_ptr()).nSamplesPerSec }
            }
            fn channels(&self) -> usize {
                unsafe { (*self.as_ptr()).nChannels as usize }
            }
            fn fmt(&self) -> OutputSampleFormat {
                match self {
                    Self::Ext(_, f) | Self::Simple(_, f) => *f,
                }
            }
        }

        let mut candidates: Vec<FormatCandidate> = Vec::new();
        let rates = if mix_sr == 48000 {
            vec![48000u32, 44100]
        } else if mix_sr == 44100 {
            vec![44100u32, 48000]
        } else {
            vec![mix_sr, 48000, 44100]
        };
        for sr in rates {
            candidates.push(FormatCandidate::Ext(
                make_f32_extensible(sr, 2),
                OutputSampleFormat::F32,
            ));
            candidates.push(FormatCandidate::Ext(
                make_pcm_extensible(sr, 2, 32, 24),
                OutputSampleFormat::I24In32,
            ));
            candidates.push(FormatCandidate::Ext(
                make_pcm_extensible(sr, 2, 32, 32),
                OutputSampleFormat::I32,
            ));
            candidates.push(FormatCandidate::Ext(
                make_pcm_extensible(sr, 2, 16, 16),
                OutputSampleFormat::I16,
            ));
            candidates.push(FormatCandidate::Simple(
                make_pcm16_simple(sr, 2),
                OutputSampleFormat::I16,
            ));
        }

        let chosen = candidates
            .into_iter()
            .find(|c| {
                probe_client
                    .IsFormatSupported(AUDCLNT_SHAREMODE_EXCLUSIVE, c.as_ptr(), None)
                    .is_ok()
            })
            .context("当前音频设备不支持 WASAPI 独占模式（蓝牙设备通常不支持独占）")?;

        let sample_rate = chosen.sample_rate();
        let channels = chosen.channels();
        let sample_format = chosen.fmt();

        // Target a jitter-resilient hardware-direct period (~5.0ms floor, capped by default_period_hns)
        // so Exclusive Mode stays ultra-low-latency while absorbing Windows DPC/GPU scheduling spikes.
        let safe_max_hns = default_period_hns.max(min_period_hns);
        let target_hns = min_period_hns.max(50_000).min(safe_max_hns);

        let mut audio_client: IAudioClient = device.Activate(CLSCTX_ALL, None)?;
        match audio_client.Initialize(
            AUDCLNT_SHAREMODE_EXCLUSIVE,
            AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
            target_hns,
            target_hns,
            chosen.as_ptr(),
            None,
        ) {
            Ok(()) => {}
            Err(e) if e.code() == AUDCLNT_E_BUFFER_SIZE_NOT_ALIGNED => {
                // Official Microsoft WASAPI alignment retry procedure
                let aligned_frames = audio_client.GetBufferSize()?;
                let aligned_hns =
                    ((10_000_000.0 * (aligned_frames as f64) / (sample_rate as f64)) + 0.5) as i64;
                drop(audio_client);
                audio_client = device.Activate(CLSCTX_ALL, None)?;
                audio_client
                    .Initialize(
                        AUDCLNT_SHAREMODE_EXCLUSIVE,
                        AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
                        aligned_hns,
                        aligned_hns,
                        chosen.as_ptr(),
                        None,
                    )
                    .context("独占模式对齐重试初始化失败（设备可能正被其他程序占用）")?;
            }
            Err(e) => {
                return Err(anyhow::anyhow!(
                    "独占模式打开失败（设备不支持或正被其他程序占用）: {}",
                    e
                ));
            }
        }

        let event = HandleGuard(
            CreateEventW(None, false, false, None).context("创建独占音频事件失败")?,
        );
        audio_client
            .SetEventHandle(event.0)
            .context("绑定独占事件句柄失败")?;

        let buffer_frames = audio_client.GetBufferSize().context("获取独占缓冲大小失败")?;
        let render_client: IAudioRenderClient = audio_client
            .GetService()
            .context("获取独占 IAudioRenderClient 失败")?;

        let latency_ms = (buffer_frames as f32 / sample_rate.max(1) as f32) * 1000.0;
        let info = AudioBackendInfo {
            mode: AudioOutputMode::Exclusive,
            backend_label: "WASAPI 独占极速".to_string(),
            device_name,
            sample_rate,
            buffer_frames,
            latency_ms,
            is_bluetooth,
        };

        Ok(PreparedWasapiStream {
            audio_client,
            render_client,
            event,
            exclusive: true,
            channels,
            sample_format,
            buffer_frames,
            info,
        })
    }
}

pub fn prepare_stream(mode: AudioOutputMode) -> Result<PreparedWasapiStream> {
    match mode {
        AudioOutputMode::SharedLowLatency => prepare_shared_low_latency(),
        AudioOutputMode::Exclusive => prepare_exclusive(),
    }
}

/// Run the prepared WASAPI stream loop on the current thread until `stop_flag` is set or device error occurs.
pub fn run_stream_loop<F>(
    stream: PreparedWasapiStream,
    stop_flag: &Arc<AtomicBool>,
    mut render_fn: F,
) -> Result<()>
where
    F: FnMut(usize, &mut [f32], &mut [f32]),
{
    let _mmcss = MmcssGuard::boost_pro_audio();
    crate::dsp::enable_thread_ftz_daz();

    let buf_frames = stream.buffer_frames as usize;
    let mut tmp_l = vec![0.0f32; buf_frames.max(2048)];
    let mut tmp_r = vec![0.0f32; buf_frames.max(2048)];

    unsafe {
        // Pre-fill initial silent buffer as required by WASAPI before Start()
        if let Ok(buf) = stream.render_client.GetBuffer(stream.buffer_frames) {
            let _ = stream
                .render_client
                .ReleaseBuffer(stream.buffer_frames, AUDCLNT_BUFFERFLAGS_SILENT.0 as u32);
            let _ = buf;
        }
        stream.audio_client.Start().context("启动 WASAPI 音频流失败")?;

        while !stop_flag.load(Ordering::Relaxed) {
            let wait = WaitForSingleObject(stream.event.0, 50);
            if stop_flag.load(Ordering::Relaxed) {
                break;
            }
            if wait != WAIT_OBJECT_0 {
                continue;
            }

            let frames_to_write = if stream.exclusive {
                stream.buffer_frames
            } else {
                let padding = match stream.audio_client.GetCurrentPadding() {
                    Ok(p) => p,
                    Err(_) => break,
                };
                stream.buffer_frames.saturating_sub(padding)
            };

            if frames_to_write == 0 {
                continue;
            }

            let frames = frames_to_write as usize;
            if tmp_l.len() < frames {
                tmp_l.resize(frames, 0.0);
                tmp_r.resize(frames, 0.0);
            }

            // Render audio into local staging buffers BEFORE locking the WASAPI DMA buffer
            // so GetBuffer -> ReleaseBuffer holds the hardware buffer lock for only a few microseconds.
            render_fn(frames, &mut tmp_l[..frames], &mut tmp_r[..frames]);

            let dst = match stream.render_client.GetBuffer(frames_to_write) {
                Ok(ptr) if !ptr.is_null() => ptr,
                _ => break,
            };

            write_interleaved(
                dst,
                frames,
                stream.channels,
                stream.sample_format,
                &tmp_l[..frames],
                &tmp_r[..frames],
            );

            if stream.render_client.ReleaseBuffer(frames_to_write, 0).is_err() {
                break;
            }
        }

        let _ = stream.audio_client.Stop();
        let _ = stream.audio_client.Reset();
    }

    let _ = ptr::null::<u8>();
    Ok(())
}
