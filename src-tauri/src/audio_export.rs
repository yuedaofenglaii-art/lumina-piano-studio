use anyhow::{anyhow, Result};
use flacenc::bitsink::ByteSink;
use flacenc::component::BitRepr;
use flacenc::error::{SourceError, Verify};
use flacenc::source::{Fill, Source};
use mp3lame_encoder::{Bitrate, Builder as LameBuilder, DualPcm, FlushGap, Mode, Quality, VbrMode};
use serde::{Deserialize, Serialize};
use std::fs::File;
use std::io::{BufWriter, Write};
use std::num::NonZeroU32;
use std::path::Path;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum AudioExportFormat {
    #[serde(rename = "wav24")]
    Wav24,
    #[serde(rename = "flac24")]
    Flac24,
    #[serde(rename = "mp3_320")]
    Mp3320,
    #[serde(rename = "mp3_v0")]
    Mp3V0,
}

/// Resolves the optimal offline synthesis sample rate for the target format.
/// MPEG-1 Layer III (standard MP3) supports 32 / 44.1 / 48 kHz; higher engine rates
/// (e.g. 96 kHz / 192 kHz WASAPI Exclusive) synthesize directly at 48 kHz without resampling loss.
pub fn resolve_export_sample_rate(engine_sr: u32, format: AudioExportFormat) -> u32 {
    match format {
        AudioExportFormat::Wav24 | AudioExportFormat::Flac24 => engine_sr.max(8000),
        AudioExportFormat::Mp3320 | AudioExportFormat::Mp3V0 => match engine_sr {
            32_000 | 44_100 | 48_000 => engine_sr,
            _ => 48_000,
        },
    }
}

/// Transparent C1-continuous soft-knee true-peak limiter for lossy MP3 export.
/// Unity gain below 0.85 (~-1.4 dBFS), smoothly asymptoting to 0.94 (-0.54 dBFS)
/// to prevent inter-sample peak clipping during MP3 decoding without dulling dynamics.
#[inline]
pub fn soft_true_peak_limit(x: f32) -> f32 {
    const KNEE: f32 = 0.85;
    const HEADROOM: f32 = 0.09; // ceiling = 0.94 (-0.54 dBFS)
    let abs = x.abs();
    if abs <= KNEE {
        x
    } else {
        let excess = abs - KNEE;
        let shaped = KNEE + HEADROOM * (excess / HEADROOM).tanh();
        x.signum() * shaped
    }
}

fn ensure_parent_dir(out_path: &Path) -> Result<()> {
    if let Some(parent) = out_path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)?;
        }
    }
    Ok(())
}

/// Encode 24-bit stereo WAV directly from a planar stereo f32 renderer.
pub fn encode_wav_24<F>(
    out_path: &Path,
    sample_rate: u32,
    total_frames: usize,
    mut render: F,
) -> Result<()>
where
    F: FnMut(&mut [f32], &mut [f32]),
{
    ensure_parent_dir(out_path)?;
    let spec = hound::WavSpec {
        channels: 2,
        sample_rate,
        bits_per_sample: 24,
        sample_format: hound::SampleFormat::Int,
    };
    let mut writer = hound::WavWriter::create(out_path, spec)?;

    let block = 1024usize;
    let mut l = vec![0.0f32; block];
    let mut r = vec![0.0f32; block];
    let mut written = 0usize;
    let scale = 8_388_607.0f32;

    while written < total_frames {
        let n = (total_frames - written).min(block);
        render(&mut l[..n], &mut r[..n]);
        for i in 0..n {
            let sl = (l[i].clamp(-1.0, 1.0) * scale).round() as i32;
            let sr_v = (r[i].clamp(-1.0, 1.0) * scale).round() as i32;
            writer.write_sample(sl)?;
            writer.write_sample(sr_v)?;
        }
        written += n;
    }
    writer.finalize()?;
    Ok(())
}

struct StreamingFlacSource<F> {
    sample_rate: usize,
    total_frames: usize,
    produced_frames: usize,
    render: F,
    left_buf: Vec<f32>,
    right_buf: Vec<f32>,
    interleaved_i32: Vec<i32>,
}

impl<F> Source for StreamingFlacSource<F>
where
    F: FnMut(&mut [f32], &mut [f32]),
{
    fn channels(&self) -> usize {
        2
    }

    fn bits_per_sample(&self) -> usize {
        24
    }

    fn sample_rate(&self) -> usize {
        self.sample_rate
    }

    fn read_samples<D: Fill>(
        &mut self,
        block_size: usize,
        dest: &mut D,
    ) -> std::result::Result<usize, SourceError> {
        let remaining = self.total_frames.saturating_sub(self.produced_frames);
        if remaining == 0 {
            return Ok(0);
        }
        let n = remaining.min(block_size);
        if self.left_buf.len() < n {
            self.left_buf.resize(n, 0.0);
            self.right_buf.resize(n, 0.0);
        }
        self.interleaved_i32.clear();
        self.interleaved_i32.reserve(n * 2);

        (self.render)(&mut self.left_buf[..n], &mut self.right_buf[..n]);

        const SCALE_24: f32 = 8_388_607.0;
        for i in 0..n {
            let sl = (self.left_buf[i].clamp(-1.0, 1.0) * SCALE_24)
                .round()
                .clamp(-8_388_608.0, 8_388_607.0) as i32;
            let sr = (self.right_buf[i].clamp(-1.0, 1.0) * SCALE_24)
                .round()
                .clamp(-8_388_608.0, 8_388_607.0) as i32;
            self.interleaved_i32.push(sl);
            self.interleaved_i32.push(sr);
        }

        dest.fill_interleaved(&self.interleaved_i32)?;
        self.produced_frames += n;
        Ok(n)
    }

    fn len_hint(&self) -> Option<usize> {
        Some(self.total_frames)
    }
}

/// Encode 24-bit stereo lossless FLAC directly from a planar stereo f32 renderer.
pub fn encode_flac_24<F>(
    out_path: &Path,
    sample_rate: u32,
    total_frames: usize,
    render: F,
) -> Result<()>
where
    F: FnMut(&mut [f32], &mut [f32]),
{
    ensure_parent_dir(out_path)?;
    let config = flacenc::config::Encoder::default()
        .into_verified()
        .map_err(|(_, e)| anyhow!("FLAC 编码器配置校验失败: {e:?}"))?;

    let source = StreamingFlacSource {
        sample_rate: sample_rate as usize,
        total_frames,
        produced_frames: 0,
        render,
        left_buf: Vec::with_capacity(config.block_size),
        right_buf: Vec::with_capacity(config.block_size),
        interleaved_i32: Vec::with_capacity(config.block_size * 2),
    };

    let mut flac_stream = flacenc::encode_with_fixed_block_size(&config, source, config.block_size)
        .map_err(|e| anyhow!("FLAC 编码失败: {e:?}"))?;

    // Per FLAC RFC 9639, fixed-blocksize streams must report min_block_size == max_block_size
    // (the final trailing block may be shorter without lowering min_block_size).
    flac_stream
        .stream_info_mut()
        .set_block_sizes(config.block_size, config.block_size)
        .map_err(|e| anyhow!("设置 FLAC 固定块大小失败: {e:?}"))?;

    let mut sink = ByteSink::with_capacity(flac_stream.count_bits());
    flac_stream
        .write(&mut sink)
        .map_err(|e| anyhow!("FLAC 码流序列化失败: {e:?}"))?;

    let file = File::create(out_path)?;
    let mut writer = BufWriter::new(file);
    writer.write_all(sink.as_slice())?;
    writer.flush()?;
    Ok(())
}

/// Build an ID3v2.3 header with UTF-16LE frames (full Unicode/Chinese support across Windows,
/// macOS, mobile players, and Symphonia).
pub fn build_id3v23_header(title: &str) -> Vec<u8> {
    fn push_utf16_frame(frames: &mut Vec<u8>, frame_id: &[u8; 4], text: &str) {
        if text.is_empty() {
            return;
        }
        // Payload: 0x01 (UTF-16 with BOM) + 0xFF 0xFE (LE BOM) + UTF-16LE code units
        let utf16: Vec<u16> = text.encode_utf16().collect();
        let payload_len = 1 + 2 + utf16.len() * 2;
        frames.extend_from_slice(frame_id);
        frames.extend_from_slice(&(payload_len as u32).to_be_bytes());
        frames.extend_from_slice(&[0x00, 0x00]); // frame flags
        frames.push(0x01); // UTF-16 with BOM
        frames.extend_from_slice(&[0xFF, 0xFE]); // Little-Endian BOM
        for unit in utf16 {
            frames.extend_from_slice(&unit.to_le_bytes());
        }
    }

    let mut frames = Vec::new();
    let trimmed = title.trim();
    if !trimmed.is_empty() {
        push_utf16_frame(&mut frames, b"TIT2", trimmed);
    }
    push_utf16_frame(&mut frames, b"TSSE", "Lumina Piano Studio");

    if frames.is_empty() {
        return Vec::new();
    }

    let size = frames.len() as u32;
    let synchsafe = [
        ((size >> 21) & 0x7F) as u8,
        ((size >> 14) & 0x7F) as u8,
        ((size >> 7) & 0x7F) as u8,
        (size & 0x7F) as u8,
    ];

    let mut tag = Vec::with_capacity(10 + frames.len());
    tag.extend_from_slice(b"ID3");
    tag.extend_from_slice(&[0x03, 0x00]); // ID3v2.3.0
    tag.push(0x00); // header flags
    tag.extend_from_slice(&synchsafe);
    tag.extend_from_slice(&frames);
    tag
}

/// Encode high-fidelity stereo MP3 via statically linked libmp3lame.
/// - `vbr_v0 = false`: 320 kbps CBR, Joint Stereo, Quality::Best (-q 0)
/// - `vbr_v0 = true`:  V0 VBR (MTRH, ~245 kbps avg), Joint Stereo, Quality::Best
pub fn encode_mp3<F>(
    out_path: &Path,
    sample_rate: u32,
    total_frames: usize,
    title: &str,
    vbr_v0: bool,
    mut render: F,
) -> Result<()>
where
    F: FnMut(&mut [f32], &mut [f32]),
{
    ensure_parent_dir(out_path)?;

    let mut builder = LameBuilder::new()
        .ok_or_else(|| anyhow!("无法初始化 LAME MP3 编码器"))?
        .with_num_channels(2)
        .map_err(|e| anyhow!("设置 MP3 声道失败: {e}"))?
        .with_sample_rate(sample_rate)
        .map_err(|e| anyhow!("设置 MP3 采样率失败: {e}"))?
        .with_output_sample_rate(NonZeroU32::new(sample_rate))
        .map_err(|e| anyhow!("设置 MP3 输出采样率失败: {e}"))?
        .with_mode(Mode::JointStereo)
        .map_err(|e| anyhow!("设置 MP3 Joint Stereo 模式失败: {e}"))?
        .with_quality(Quality::Best)
        .map_err(|e| anyhow!("设置 MP3 心理声学质量档位失败: {e}"))?
        .with_to_write_vbr_tag(true)
        .map_err(|e| anyhow!("启用 LAME Info/VBR 标签失败: {e}"))?;

    if vbr_v0 {
        builder = builder
            .with_vbr_mode(VbrMode::Mtrh)
            .map_err(|e| anyhow!("设置 MP3 VBR 模式失败: {e}"))?
            .with_vbr_quality(Quality::Best)
            .map_err(|e| anyhow!("设置 MP3 V0 质量失败: {e}"))?;
    } else {
        builder = builder
            .with_vbr_mode(VbrMode::Off)
            .map_err(|e| anyhow!("设置 MP3 CBR 模式失败: {e}"))?
            .with_brate(Bitrate::Kbps320)
            .map_err(|e| anyhow!("设置 MP3 320 kbps 码率失败: {e}"))?;
    }

    let mut encoder = builder
        .build()
        .map_err(|e| anyhow!("构建 LAME MP3 编码器失败: {e}"))?;

    let block = 1152usize; // Native MPEG-1 Layer III frame granularity
    let mut l = vec![0.0f32; block];
    let mut r = vec![0.0f32; block];
    let mut mp3_frames = Vec::with_capacity((total_frames / 4).max(16_384));
    let mut written = 0usize;

    while written < total_frames {
        let n = (total_frames - written).min(block);
        render(&mut l[..n], &mut r[..n]);
        for i in 0..n {
            l[i] = soft_true_peak_limit(l[i]);
            r[i] = soft_true_peak_limit(r[i]);
        }

        let input = DualPcm {
            left: &l[..n],
            right: &r[..n],
        };
        mp3_frames.reserve(mp3lame_encoder::max_required_buffer_size(n));
        let encoded_len = encoder
            .encode(input, mp3_frames.spare_capacity_mut())
            .map_err(|e| anyhow!("MP3 编码帧失败: {e}"))?;
        unsafe {
            mp3_frames.set_len(mp3_frames.len() + encoded_len);
        }
        written += n;
    }

    mp3_frames.reserve(mp3lame_encoder::max_required_buffer_size(0));
    let flushed_len = encoder
        .flush::<FlushGap>(mp3_frames.spare_capacity_mut())
        .map_err(|e| anyhow!("MP3 刷新尾部帧失败: {e}"))?;
    unsafe {
        mp3_frames.set_len(mp3_frames.len() + flushed_len);
    }

    let id3_header = build_id3v23_header(title);
    let mut lame_tag = Vec::new();
    if encoder.lame_tag_size() > 0 {
        encoder.lame_tag_encode_to_vec(&mut lame_tag);
    }

    let file = File::create(out_path)?;
    let mut writer = BufWriter::new(file);
    if !id3_header.is_empty() {
        writer.write_all(&id3_header)?;
    }
    if !lame_tag.is_empty() {
        writer.write_all(&lame_tag)?;
    }
    writer.write_all(&mp3_frames)?;
    writer.flush()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::f32::consts::TAU;
    use symphonia::core::audio::SampleBuffer;
    use symphonia::core::codecs::DecoderOptions;
    use symphonia::core::formats::FormatOptions;
    use symphonia::core::io::MediaSourceStream;
    use symphonia::core::meta::MetadataOptions;
    use symphonia::core::probe::Hint;

    fn decode_and_measure_rms(path: &Path, ext: &str) -> (u32, usize, f32) {
        let file = File::open(path).expect("open encoded audio");
        let mss = MediaSourceStream::new(Box::new(file), Default::default());
        let mut hint = Hint::new();
        hint.with_extension(ext);
        let probed = symphonia::default::get_probe()
            .format(
                &hint,
                mss,
                &FormatOptions::default(),
                &MetadataOptions::default(),
            )
            .unwrap_or_else(|e| panic!("probe encoded audio ({:?}, ext={ext}): {e:?}", path));
        let mut format = probed.format;
        let track = format.default_track().expect("default audio track");
        let sr = track.codec_params.sample_rate.expect("sample rate");
        let track_id = track.id;
        let mut decoder = symphonia::default::get_codecs()
            .make(&track.codec_params, &DecoderOptions::default())
            .expect("create decoder");

        let mut sum_sq = 0.0f64;
        let mut count = 0usize;
        while let Ok(packet) = format.next_packet() {
            if packet.track_id() != track_id {
                continue;
            }
            if let Ok(decoded) = decoder.decode(&packet) {
                let spec = *decoded.spec();
                let mut sb = SampleBuffer::<f32>::new(decoded.capacity() as u64, spec);
                sb.copy_interleaved_ref(decoded);
                for &s in sb.samples() {
                    sum_sq += (s as f64) * (s as f64);
                    count += 1;
                }
            }
        }
        let rms = (sum_sq / count.max(1) as f64).sqrt() as f32;
        (sr, count / 2, rms)
    }

    #[test]
    fn test_export_wav_flac_mp3_320_and_v0() {
        let dir = std::env::temp_dir().join(format!("lumina_audio_export_{}", std::process::id()));
        let sr = 48_000u32;
        let total_frames = sr as usize * 2; // 2 seconds stereo Cmaj7 chord

        let make_renderer = || {
            let mut phase = 0usize;
            move |l: &mut [f32], r: &mut [f32]| {
                for i in 0..l.len() {
                    let t = (phase + i) as f32 / sr as f32;
                    let env = (-1.1 * t).exp() * (1.0 - (-80.0 * t).exp());
                    let s = 0.22 * (TAU * 261.63 * t).sin()
                        + 0.18 * (TAU * 329.63 * t).sin()
                        + 0.16 * (TAU * 392.00 * t).sin()
                        + 0.12 * (TAU * 493.88 * t).sin();
                    l[i] = s * env * 0.9;
                    r[i] = s * env * 0.85;
                }
                phase += l.len();
            }
        };

        let wav_path = dir.join("test.wav");
        let flac_path = dir.join("test.flac");
        let mp3_320_path = dir.join("test_320.mp3");
        let mp3_v0_path = dir.join("test_v0.mp3");

        encode_wav_24(&wav_path, sr, total_frames, make_renderer()).expect("encode wav");
        encode_flac_24(&flac_path, sr, total_frames, make_renderer()).expect("encode flac");
        encode_mp3(&mp3_320_path, sr, total_frames, "星空夜曲", false, make_renderer())
            .expect("encode mp3 320");
        encode_mp3(&mp3_v0_path, sr, total_frames, "星空夜曲", true, make_renderer())
            .expect("encode mp3 v0");

        let wav_size = std::fs::metadata(&wav_path).unwrap().len();
        let flac_size = std::fs::metadata(&flac_path).unwrap().len();
        let mp3_320_size = std::fs::metadata(&mp3_320_path).unwrap().len();
        let mp3_v0_size = std::fs::metadata(&mp3_v0_path).unwrap().len();

        assert!(
            flac_size < wav_size,
            "FLAC ({flac_size}) should be smaller than WAV ({wav_size})"
        );
        assert!(
            mp3_320_size < flac_size,
            "MP3 320k ({mp3_320_size}) should be smaller than FLAC ({flac_size})"
        );
        assert!(
            mp3_v0_size < mp3_320_size,
            "MP3 V0 ({mp3_v0_size}) should be smaller than MP3 320k ({mp3_320_size})"
        );

        let (wav_sr, wav_frames, wav_rms) = decode_and_measure_rms(&wav_path, "wav");
        let (flac_sr, flac_frames, flac_rms) = decode_and_measure_rms(&flac_path, "flac");
        let (m320_sr, m320_frames, m320_rms) = decode_and_measure_rms(&mp3_320_path, "mp3");
        let (mv0_sr, mv0_frames, mv0_rms) = decode_and_measure_rms(&mp3_v0_path, "mp3");

        assert_eq!(wav_sr, sr);
        assert_eq!(flac_sr, sr);
        assert_eq!(m320_sr, sr);
        assert_eq!(mv0_sr, sr);
        assert_eq!(wav_frames, total_frames);
        assert_eq!(flac_frames, total_frames);
        assert!(m320_frames >= total_frames - 2048);
        assert!(mv0_frames >= total_frames - 2048);

        assert!(
            (flac_rms - wav_rms).abs() < 1e-5,
            "FLAC RMS ({flac_rms}) must match WAV RMS ({wav_rms}) losslessly"
        );
        assert!(
            (m320_rms - wav_rms).abs() < 0.02,
            "MP3 320k RMS ({m320_rms}) should closely match WAV RMS ({wav_rms})"
        );
        assert!(
            (mv0_rms - wav_rms).abs() < 0.02,
            "MP3 V0 RMS ({mv0_rms}) should closely match WAV RMS ({wav_rms})"
        );

        assert_eq!(
            resolve_export_sample_rate(96_000, AudioExportFormat::Mp3320),
            48_000
        );
        assert_eq!(
            resolve_export_sample_rate(96_000, AudioExportFormat::Flac24),
            96_000
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}
