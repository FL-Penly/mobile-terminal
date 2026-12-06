//! A bounded, router-local cache. Every request still checks file metadata so a
//! rebuilt frontend is visible without restarting the terminal server.
use axum::http::{header, HeaderMap};
use bytes::Bytes;
use flate2::{write::GzEncoder, Compression};
use sha2::{Digest, Sha256};
use std::{
    collections::{hash_map::RandomState, HashMap},
    hash::BuildHasher,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::Arc,
};
use tokio::sync::Mutex;

const MAX_FILE_BYTES: u64 = 4 * 1024 * 1024;
const MAX_CACHE_BYTES: usize = 16 * 1024 * 1024;
const MAX_ENTRIES: usize = 32;

#[derive(Clone, Copy)]
enum Encoding {
    Identity,
    Gzip,
    Brotli,
}

#[derive(Clone)]
struct Entry {
    etag: String,
    raw: Bytes,
    gzip: Option<Bytes>,
    retry_sidecar_at: Option<tokio::time::Instant>,
    brotli: Option<Bytes>,
}

impl Entry {
    fn cached(&self, encoding: Encoding) -> Option<(Bytes, bool)> {
        match encoding {
            Encoding::Identity => Some((self.raw.clone(), false)),
            Encoding::Gzip
                if self
                    .retry_sidecar_at
                    .is_some_and(|at| at <= tokio::time::Instant::now()) =>
            {
                None
            }
            Encoding::Gzip => self.gzip.clone().map(|bytes| (bytes, true)),
            Encoding::Brotli => self.brotli.clone().map(|bytes| (bytes, true)),
        }
    }

    fn size(&self) -> usize {
        self.raw.len()
            + self.gzip.as_ref().map_or(0, Bytes::len)
            + self.brotli.as_ref().map_or(0, Bytes::len)
    }

    // Called on a blocking worker. A partially installed sidecar cannot replace
    // verified bytes. Retry missing gzip sidecars after serving the fallback.
    fn encode(&mut self, path: &Path, encoding: Encoding) -> std::io::Result<()> {
        match encoding {
            Encoding::Identity => {}
            Encoding::Brotli => self.brotli = read_sidecar(path, &self.raw, "br"),
            Encoding::Gzip => {
                if let Some(encoded) = read_sidecar(path, &self.raw, "gz") {
                    self.gzip = Some(encoded);
                    self.retry_sidecar_at = None;
                } else {
                    if self.gzip.is_none() {
                        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
                        encoder.write_all(&self.raw)?;
                        self.gzip = Some(encoder.finish()?.into());
                    }
                    if path.extension().is_some_and(|ext| ext == "html") {
                        self.retry_sidecar_at =
                            Some(tokio::time::Instant::now() + std::time::Duration::from_secs(5));
                    }
                }
            }
        }
        Ok(())
    }
}

#[derive(Default)]
struct Entries {
    files: HashMap<PathBuf, Entry>,
    bytes: usize,
}

impl Entries {
    fn get(&self, path: &Path, etag: &str) -> Option<&Entry> {
        self.files.get(path).filter(|entry| entry.etag == etag)
    }

    fn insert(&mut self, path: PathBuf, entry: Entry) {
        if let Some(old) = self.files.remove(&path) {
            self.bytes -= old.size();
        }
        let size = entry.size();
        if size > MAX_CACHE_BYTES {
            return;
        }
        if self.bytes + size > MAX_CACHE_BYTES || self.files.len() >= MAX_ENTRIES {
            self.files.clear();
            self.bytes = 0;
        }
        self.bytes += size;
        self.files.insert(path, entry);
    }
}

#[derive(Default)]
struct Cache {
    entries: Mutex<Entries>,
    // Bound concurrent disk/codec work. The same path always rechecks the cache
    // behind the same gate, including while a different encoding is loading.
    loaders: [Arc<Mutex<()>>; 4],
    hash: RandomState,
}

#[derive(Clone, Default)]
pub(crate) struct StaticCache(Arc<Cache>);

impl StaticCache {
    pub(crate) async fn brotli(&self, path: &Path, etag: &str, size: u64) -> Option<Bytes> {
        if size > MAX_FILE_BYTES || path.extension()? != "html" {
            return None;
        }
        let (bytes, encoded) = self.load(path, etag, Encoding::Brotli).await.ok()?;
        encoded.then_some(bytes)
    }

    pub(crate) async fn read(
        &self,
        path: &Path,
        etag: &str,
        size: u64,
        gzip: bool,
    ) -> std::io::Result<(Bytes, bool)> {
        if size > MAX_FILE_BYTES {
            return tokio::fs::read(path).await.map(|raw| (raw.into(), false));
        }
        self.load(
            path,
            etag,
            if gzip {
                Encoding::Gzip
            } else {
                Encoding::Identity
            },
        )
        .await
    }

    async fn load(
        &self,
        path: &Path,
        etag: &str,
        encoding: Encoding,
    ) -> std::io::Result<(Bytes, bool)> {
        if let Some(hit) = self
            .0
            .entries
            .lock()
            .await
            .get(path, etag)
            .and_then(|e| e.cached(encoding))
        {
            return Ok(hit);
        }
        let index = self.0.hash.hash_one(path) as usize % self.0.loaders.len();
        let gate = self.0.loaders[index].clone().lock_owned().await;
        let cached = self.0.entries.lock().await.get(path, etag).cloned();
        if let Some(hit) = cached.as_ref().and_then(|e| e.cached(encoding)) {
            return Ok(hit);
        }
        let path = path.to_owned();
        let etag = etag.to_owned();
        let (path, entry, gate) = tokio::task::spawn_blocking(move || -> std::io::Result<_> {
            let mut entry = match cached {
                Some(entry) => entry,
                None => Entry {
                    etag,
                    raw: std::fs::read(&path)?.into(),
                    gzip: None,
                    retry_sidecar_at: None,
                    brotli: None,
                },
            };
            entry.encode(&path, encoding)?;
            Ok((path, entry, gate))
        })
        .await
        .map_err(std::io::Error::other)??;
        let bytes = match encoding {
            Encoding::Identity => None,
            Encoding::Gzip => entry.gzip.as_ref(),
            Encoding::Brotli => entry.brotli.as_ref(),
        };
        let result = (bytes.unwrap_or(&entry.raw).clone(), bytes.is_some());
        self.0.entries.lock().await.insert(path, entry);
        drop(gate);
        Ok(result)
    }
}

fn read_sidecar(path: &Path, raw: &[u8], suffix: &str) -> Option<Bytes> {
    if path.extension()? != "html" {
        return None;
    }
    let mut expected = String::new();
    std::fs::File::open(path.with_extension(format!("html.{suffix}.sha256")))
        .ok()?
        .take(65)
        .read_to_string(&mut expected)
        .ok()?;
    if expected.len() != 64 {
        return None;
    }
    let mut encoded = Vec::new();
    std::fs::File::open(path.with_extension(format!("html.{suffix}")))
        .ok()?
        .take(raw.len() as u64 + 1)
        .read_to_end(&mut encoded)
        .ok()?;
    if encoded.is_empty() || encoded.len() >= raw.len() {
        return None;
    }
    let actual = Sha256::new()
        .chain_update(raw)
        .chain_update(&encoded)
        .finalize();
    (format!("{actual:x}") == expected).then(|| encoded.into())
}

pub(crate) fn file_etag(metadata: &std::fs::Metadata) -> String {
    let modified = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|duration| duration.as_nanos())
        .unwrap_or_default();
    format!("W/\"{:x}-{:x}\"", metadata.len(), modified)
}

// Only intercept an explicit, highest-priority encoding preference. Leave wildcard,
// lower-quality, malformed, and unsupported negotiations to CompressionLayer.
pub(crate) fn prefers_encoding(headers: &HeaderMap, encoding: &str) -> bool {
    let mut requested = None;
    let mut highest = 0.0_f32;
    for value in headers.get_all(header::ACCEPT_ENCODING) {
        let Ok(value) = value.to_str() else {
            return false;
        };
        for coding in value.split(',') {
            let mut parts = coding.trim().split(';');
            let name = parts.next().unwrap_or_default().trim();
            let mut quality = 1.0_f32;
            for parameter in parts {
                let Some((key, value)) = parameter.trim().split_once('=') else {
                    return false;
                };
                if !key.trim().eq_ignore_ascii_case("q") {
                    return false;
                }
                let Ok(parsed) = value.trim().parse::<f32>() else {
                    return false;
                };
                if !(0.0..=1.0).contains(&parsed) {
                    return false;
                }
                quality = parsed;
            }
            highest = highest.max(quality);
            if name.eq_ignore_ascii_case(encoding) {
                if requested.is_some() {
                    return false;
                }
                requested = Some(quality);
            }
        }
    }
    requested.is_some_and(|quality| quality > 0.0 && quality >= highest)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gzip_preferences_respect_disabling_and_quality() {
        for (value, expected) in [
            ("gzip, deflate", true),
            ("GZIP", true),
            ("gzip;q=0.5", true),
            ("gzip;q=0", false),
            ("*", false),
            ("gzip;q=0, *;q=1", false),
            ("gzip;q=0.5, identity;q=1", false),
            ("br, gzip", true),
            ("gzip;q=NaN", false),
            ("gzip;q=2", false),
            ("gzip;q=x", false),
            ("gzip;q=1, gzip;q=0", false),
            ("", false),
        ] {
            let mut headers = HeaderMap::new();
            headers.insert(header::ACCEPT_ENCODING, value.parse().unwrap());
            assert_eq!(prefers_encoding(&headers, "gzip"), expected, "{value}");
        }
        assert!(!prefers_encoding(&HeaderMap::new(), "gzip"));
    }

    #[tokio::test]
    async fn repeated_reads_share_bytes_and_updated_versions_replace_them() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("index.html");
        std::fs::write(&path, "original content".repeat(100)).unwrap();
        let cache = StaticCache::default();
        let first = cache.read(&path, "first", 1600, true).await.unwrap().0;
        let second = cache.read(&path, "first", 1600, true).await.unwrap().0;
        assert_eq!(first.as_ptr(), second.as_ptr());
        std::fs::write(&path, "modified content".repeat(100)).unwrap();
        let changed = cache.read(&path, "second", 1600, true).await.unwrap().0;
        assert_ne!(first, changed);
        let raw = cache.read(&path, "second", 1600, false).await.unwrap();
        assert!(!raw.1);
        assert_eq!(raw.0, "modified content".repeat(100));
    }

    #[tokio::test]
    async fn simultaneous_cold_reads_share_bytes_and_warm_hits_skip_loader_gates() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("fixture");
        std::fs::write(&path, "contents".repeat(1024)).unwrap();
        let cache = StaticCache::default();
        let (left, right) = tokio::join!(
            cache.read(&path, "v", 8192, true),
            cache.read(&path, "v", 8192, true),
        );
        let left = left.unwrap().0;
        assert_eq!(left.as_ptr(), right.unwrap().0.as_ptr());
        let mut guards = Vec::new();
        for gate in &cache.0.loaders {
            guards.push(gate.lock().await);
        }
        let warm = tokio::time::timeout(
            std::time::Duration::from_secs(1),
            cache.read(&path, "v", 8192, true),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(warm.0.as_ptr(), left.as_ptr());
    }

    #[tokio::test]
    async fn cache_stays_bounded_across_many_paths() {
        let dir = tempfile::tempdir().unwrap();
        let cache = StaticCache::default();
        for index in 0..MAX_ENTRIES * 2 {
            let path = dir.path().join(index.to_string());
            std::fs::write(&path, vec![b'a'; 512 * 1024]).unwrap();
            cache
                .read(&path, "version", 512 * 1024, true)
                .await
                .unwrap();
            let entries = cache.0.entries.lock().await;
            assert!(entries.files.len() <= MAX_ENTRIES);
            assert!(entries.bytes <= MAX_CACHE_BYTES);
        }
    }
}
