use bytes::Bytes;
use serde_json::json;
use zlib_rs::{Deflate, DeflateConfig, DeflateFlush};

use std::{io, time::Duration};

// ═══════════════════════════════════════════════════════════════════════════
// NEGOTIATED TERMINAL LINK
// ═══════════════════════════════════════════════════════════════════════════

pub const OUTPUT_PREFIX: u8 = b'0';
pub const CONTROL_PREFIX: u8 = b'4';
pub const DEFLATE_OUTPUT_PREFIX: u8 = b'5';
pub const INIT_MESSAGE_TIMEOUT: Duration = Duration::from_secs(20);
pub const PING_INTERVAL: Duration = Duration::from_secs(30);
pub const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(5);
pub const CLIENT_IDLE_TIMEOUT: Duration = Duration::from_secs(600);
pub const CLOSE_DRAIN_TIMEOUT: Duration = Duration::from_secs(2);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LinkMode {
    Pty,
    Herdr,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Features {
    pub heartbeat: bool,
    pub attach_cache: bool,
    pub deflate: bool,

    /// Echo client `ping` controls as `pong` so the client can measure the
    /// round trip of the terminal link itself, including output queueing.
    pub rtt: bool,
}

pub fn negotiate(requested: &[String], mode: LinkMode) -> Features {
    let has = |name| requested.iter().any(|feature| feature == name);
    Features {
        attach_cache: mode == LinkMode::Herdr && has("attach-cache"),
        heartbeat: mode == LinkMode::Herdr && has("heartbeat"),
        deflate: has("deflate"),

        rtt: has("rtt"),
    }
}

fn control_frame(value: serde_json::Value) -> Bytes {
    let mut frame = vec![CONTROL_PREFIX];
    frame.extend_from_slice(value.to_string().as_bytes());
    frame.into()
}

pub fn hello_frame(features: &Features, resume: Option<&str>) -> Option<Bytes> {
    let accepted: Vec<_> = [
        ("heartbeat", features.heartbeat),
        ("attach-cache", features.attach_cache),
        ("deflate", features.deflate),

        ("rtt", features.rtt),
    ]
    .into_iter()
    .filter_map(|(name, enabled)| enabled.then_some(name))
    .collect();
    (!accepted.is_empty()).then(|| {
        let mut hello = json!({"type": "hello", "features": accepted});
        if let Some(token) = resume { hello["resume"] = token.into() }
        control_frame(hello)
    })
}

pub fn terminal_gone_frame(reason: &str) -> Bytes {
    control_frame(json!({"type":"closed","reason":reason,"retry":false}))
}

pub fn heartbeat_frame() -> Bytes {
    control_frame(json!({"type": "heartbeat"}))
}

/// Parses a client `{"type":"ping","id":N}` control payload (without prefix).
pub fn parse_ping(payload: &[u8]) -> Option<u64> {
    let value: serde_json::Value = serde_json::from_slice(payload).ok()?;
    (value.get("type")?.as_str()? == "ping")
        .then(|| value.get("id")?.as_u64())
        .flatten()
}

pub fn pong_frame(id: u64) -> Bytes {
    control_frame(json!({"type": "pong", "id": id}))
}

// ─── Streaming output encoder ──────────────────────────────────────────────

pub struct OutputEncoder {
    compressor: Option<Deflate>,
}

impl OutputEncoder {
    pub fn new(deflate: bool) -> Self {
        Self {
            compressor: deflate.then(|| {
                Deflate::new_with_config(DeflateConfig {
                    // Raw deflate with the full 32 KiB history and smaller per-link buffers.
                    window_bits: -15,
                    mem_level: 6,
                    ..DeflateConfig::default()
                })
            }),
        }
    }

    // A bulk sender can have both its input queue and socket ready for many
    // consecutive frames. Let other tasks run before the next large deflate.
    pub async fn yield_before_compression(&self, len: usize) {
        if self.compressor.is_some() && len >= 16 * 1024 {
            tokio::task::yield_now().await;
        }
    }

    pub fn encode(&mut self, payload: &[u8]) -> std::io::Result<Bytes> {
        self.encode_frame(payload, OUTPUT_PREFIX, DEFLATE_OUTPUT_PREFIX)
    }

    pub fn encode_frame(
        &mut self,
        payload: &[u8],
        raw: u8,
        deflated: u8,
    ) -> std::io::Result<Bytes> {
        // A sync flush alone costs more than a single keystroke echo. Bypass
        // the stream for tiny frames so both dictionaries remain in sync.
        if payload.len() > 4 {
            if let Some(compressor) = &mut self.compressor {
                return deflate_frame(compressor, payload, deflated).map(Bytes::from);
            }
        }
        let mut frame = Vec::with_capacity(payload.len() + 1);
        frame.push(raw);
        frame.extend_from_slice(payload);
        Ok(frame.into())
    }
}

fn deflate_frame(stream: &mut Deflate, mut input: &[u8], prefix: u8) -> io::Result<Vec<u8>> {
    // SyncFlush needs spare output space even after it consumes the last input
    // byte. Repeat it when the buffer fills so every frame decodes on arrival.
    let mut chunk_len = (input.len().min(8192) + 64).max(128);
    let mut frame = vec![prefix];
    loop {
        let offset = frame.len();
        frame.resize(offset + chunk_len, 0);
        let before_in = stream.total_in();
        let before_out = stream.total_out();
        stream
            .compress(input, &mut frame[offset..], DeflateFlush::SyncFlush)
            .map_err(|error| io::Error::other(error.as_str()))?;
        let consumed = (stream.total_in() - before_in) as usize;
        let written = (stream.total_out() - before_out) as usize;
        frame.truncate(offset + written);
        input = &input[consumed..];
        if input.is_empty() && written < chunk_len {
            return Ok(frame);
        }
        if consumed == 0 && written == 0 {
            return Err(io::Error::other("terminal compression made no progress"));
        }
        chunk_len = (chunk_len * 2).min(64 * 1024);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn negotiates_only_features_supported_by_the_mode() {
        let requested = ["heartbeat", "deflate", "flow", "unknown"].map(str::to_owned);
        assert_eq!(
            negotiate(&requested, LinkMode::Pty),
            Features {
                deflate: true,
                ..Features::default()
            }
        );
        assert_eq!(
            negotiate(&requested, LinkMode::Herdr),
            Features {
                heartbeat: true,
                deflate: true,

                rtt: false,
                attach_cache: false,
            }
        );
        for mode in [LinkMode::Pty, LinkMode::Herdr] {
            assert!(negotiate(&["rtt".into()], mode).rtt);
        }
        assert_eq!(negotiate(&[], LinkMode::Herdr), Features::default());
        assert_eq!(
            negotiate(&["unknown".into()], LinkMode::Herdr),
            Features::default()
        );
    }

    #[test]
    fn control_frames_preserve_the_wire_contract() {
        assert!(hello_frame(&Features::default(), None).is_none());
        let hello = hello_frame(&Features {
            deflate: true,
            ..Features::default()
        }, None)
        .unwrap();
        assert_eq!(hello[0], CONTROL_PREFIX);
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&hello[1..]).unwrap(),
            json!({"type":"hello", "features":["deflate"]})
        );
        assert_eq!(parse_ping(br#"{"type":"ping","id":7}"#), Some(7));
        for payload in [&br#"{"type":"ack","bytes":7}"#[..], br#"{"type":"ping"}"#, b"oops"] {
            assert_eq!(parse_ping(payload), None);
        }
        let pong = pong_frame(7);
        assert_eq!(pong[0], CONTROL_PREFIX);
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&pong[1..]).unwrap(),
            json!({"type":"pong", "id":7})
        );
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&heartbeat_frame()[1..]).unwrap(),
            json!({"type":"heartbeat"})
        );
    }
    #[test]
    fn deflate_frames_decode_incrementally() {
        let mut encoder = OutputEncoder::new(true);
        let mut decoder = flate2::Decompress::new(false);
        let mut random = 1_u64;
        let entropy: Vec<u8> = (0..70_000)
            .map(|_| {
                random ^= random << 13;
                random ^= random >> 7;
                random ^= random << 17;
                random as u8
            })
            .collect();
        for payload in [
            // With flate2 1.1.10 this frame fills the writer buffer and
            // leaves the final four bytes waiting for another frame.
            entropy[..63_494].to_vec(),
            "first 中文\n".as_bytes().to_vec(),
            b"x".to_vec(),
            entropy,
            b"\r\n".to_vec(),
            vec![b'x'; 200_000],
        ] {
            let frame = encoder.encode(&payload).unwrap();
            if payload.len() <= 4 {
                assert_eq!(frame[0], OUTPUT_PREFIX);
                assert_eq!(&frame[1..], &payload);
                continue;
            }
            assert_eq!(frame[0], DEFLATE_OUTPUT_PREFIX);
            let mut output = vec![0; payload.len() + 1];
            let before = decoder.total_out();
            decoder
                .decompress(&frame[1..], &mut output, flate2::FlushDecompress::Sync)
                .unwrap();
            output.truncate((decoder.total_out() - before) as usize);
            assert_eq!(output.len(), payload.len());
            assert_eq!(output, payload);
        }
        assert_eq!(
            OutputEncoder::new(false).encode(b"raw").unwrap().as_ref(),
            b"0raw"
        );
    }

    #[test]
    fn flate2_fixture_matches_browser_contract() {
        use base64::{engine::general_purpose::STANDARD, Engine as _};
        let mut encoder = OutputEncoder::new(true);
        let frames: Vec<String> = ["hello\n", "中文 😀\n", "\x1b]7337;/dev/pts/42\x1b\\"]
            .into_iter()
            .map(|payload| STANDARD.encode(&encoder.encode(payload.as_bytes()).unwrap()[1..]))
            .collect();
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../frontend/src/utils/__tests__/fixtures/flate2-frames.json");
        if std::env::var("UPDATE_FIXTURES").as_deref() == Ok("1") {
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, serde_json::to_string_pretty(&frames).unwrap() + "\n").unwrap();
        }
        let fixture: Vec<String> = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        assert_eq!(fixture, frames);
    }
}
