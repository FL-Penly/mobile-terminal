// Large grouped libraries repeat across new tabs. Keep one compressed revision
// and share its encoder among simultaneous readers in the blocking pool.
use axum::http::HeaderMap;
use bytes::Bytes;
use flate2::{write::GzEncoder, Compression};
use std::{
    io::Write,
    sync::{Arc, Mutex, OnceLock},
};

struct Revision {
    etag: String,
    gzip: OnceLock<Option<Bytes>>,
}

static CURRENT: Mutex<Option<Arc<Revision>>> = Mutex::new(None);

pub(super) fn encode(etag: &str, json: &[u8], headers: &HeaderMap) -> Option<Bytes> {
    if !(64 * 1024..=2 * 1024 * 1024).contains(&json.len())
        || !super::static_cache::prefers_encoding(headers, "gzip")
    {
        return None;
    }
    let revision = {
        let mut current = CURRENT.lock().ok()?;
        if let Some(hit) = current.as_ref().filter(|r| r.etag == etag) {
            Arc::clone(hit)
        } else {
            let next = Arc::new(Revision {
                etag: etag.into(),
                gzip: OnceLock::new(),
            });
            *current = Some(Arc::clone(&next));
            next
        }
    };
    revision
        .gzip
        .get_or_init(|| {
            let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
            encoder.write_all(json).ok()?;
            Some(Bytes::from(encoder.finish().ok()?))
        })
        .clone()
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::read::GzDecoder;
    use std::io::Read;

    #[test]
    fn concurrent_readers_share_a_revision_and_preference_and_content_changes_are_visible() {
        let data = "重复的配置 🧪\n".repeat(12000);
        let mut gzip = HeaderMap::new();
        gzip.insert("accept-encoding", "gzip".parse().unwrap());
        let (a, b) = std::thread::scope(|s| {
            let a = s.spawn(|| encode("test-rev-a", data.as_bytes(), &gzip).unwrap());
            let b = encode("test-rev-a", data.as_bytes(), &gzip).unwrap();
            (a.join().unwrap(), b)
        });
        assert_eq!(a.as_ptr(), b.as_ptr());
        assert!(encode("test-rev-a", data.as_bytes(), &HeaderMap::new()).is_none());
        assert!(encode("small", b"{}", &gzip).is_none());
        let changed = data + "updated";
        let next = encode("test-rev-b", changed.as_bytes(), &gzip).unwrap();
        let mut decoded = String::new();
        GzDecoder::new(next.as_ref())
            .read_to_string(&mut decoded)
            .unwrap();
        assert_eq!(decoded, changed);
    }
}
