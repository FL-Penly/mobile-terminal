//! A bounded rsync-style delta for the beginning of a Herdr attachment. The
//! server keeps no terminal history between connections. A rolling checksum
//! locates blocks shifted by scrolling; a strong digest verifies each match.
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, VecDeque},
    sync::{Arc, Mutex},
};

const BLOCK: usize = 2048;
const MAX_BLOCKS: usize = 128;
const MAX_RESUMES: usize = 64;
const LITERAL: u8 = 255;
const REMEMBER: u8 = 254;

// An advertised count identifies the exact ordered prefix already decoded by
// this browser, even if the previous socket closed midway through its replay.
// Only checksums survive the socket. Actual output always comes from the core.
#[derive(Clone, Copy, PartialEq, Eq)]
struct BlockKey {
    weak: u32,
    strong: [u8; 16],
}

pub(crate) struct ResumeRecord {
    pub token: String,
    pane: String,
    size: Mutex<(u16, u16)>,
    keys: Mutex<Vec<BlockKey>>,
}

impl ResumeRecord {
    pub fn resized(&self, cols: u16, rows: u16) {
        if let Ok(mut size) = self.size.lock() {
            *size = (cols.max(1), rows.max(1));
        }
    }
}

#[derive(Default)]
pub(crate) struct ResumeStore(Mutex<VecDeque<Arc<ResumeRecord>>>);

impl ResumeStore {
    pub fn begin(&self, pane: &str, size: (u16, u16)) -> Option<Arc<ResumeRecord>> {
        let mut random = [0u8; 16];
        getrandom::fill(&mut random).ok()?;
        let record = Arc::new(ResumeRecord {
            token: format!("{:032x}", u128::from_be_bytes(random)),
            pane: pane.to_owned(),
            size: Mutex::new(size),
            keys: Mutex::default(),
        });
        let mut records = self.0.lock().ok()?;
        if records.len() == MAX_RESUMES {
            records.pop_front();
        }
        records.push_back(record.clone());
        Some(record)
    }

    pub fn lookup(&self, protocol: &str, pane: &str, size: (u16, u16)) -> Option<Vec<String>> {
        let (token, count) = protocol
            .strip_prefix("tty.herdr.resume.")?
            .split_once('.')?;
        if token.len() != 32 || count.len() > 3 {
            return None;
        }
        let count: usize = count.parse().ok()?;
        if !(1..=MAX_BLOCKS).contains(&count) {
            return None;
        }
        let record = self
            .0
            .lock()
            .ok()?
            .iter()
            .find(|r| r.token == token && r.pane == pane)?
            .clone();
        if *record.size.lock().ok()? != size {
            return None;
        }
        let keys = record.keys.lock().ok()?;
        Some(
            keys.get(..count)?
                .iter()
                .map(|key| format!("{:08x}{:032x}", key.weak, u128::from_be_bytes(key.strong)))
                .collect(),
        )
    }
}

pub(crate) struct AttachCache {
    record: Option<Arc<ResumeRecord>>,

    known: HashMap<u32, Vec<([u8; 16], u8)>>,
    // Reject most rolling windows before probing the randomized hash table.
    weak_filter: [u64; 16],
    remaining: usize,
    frames: usize,
}

impl AttachCache {
    pub fn new(keys: Vec<String>) -> Self {
        let mut known = HashMap::<_, Vec<_>>::new();
        let mut weak_filter = [0; 16];
        for (index, key) in keys.into_iter().take(MAX_BLOCKS).enumerate() {
            if key.len() != 40
                || !key
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            {
                continue;
            }
            let (Ok(checksum), Ok(strong)) = (
                u32::from_str_radix(&key[..8], 16),
                u128::from_str_radix(&key[8..], 16),
            ) else {
                continue;
            };
            let bit = filter_bit(checksum);
            weak_filter[bit / 64] |= 1 << (bit % 64);
            known
                .entry(checksum)
                .or_default()
                .push((strong.to_be_bytes(), index as u8));
        }
        Self {
            record: None,
            known,
            weak_filter,
            frames: 32,
            remaining: BLOCK * MAX_BLOCKS,
        }
    }

    pub fn record_for_resume(&mut self, record: Option<Arc<ResumeRecord>>) {
        self.record = record;
    }

    pub fn pack(&mut self, data: &[u8]) -> Option<Vec<u8>> {
        if self.frames == 0 || data.len() > self.remaining {
            self.remaining = 0;
            return None;
        }
        self.remaining -= data.len();
        self.frames -= 1;
        if data.len() < BLOCK {
            return None;
        }

        let mut packet = Vec::new();
        let mut new_keys = Vec::new();
        let mut remember = |key: BlockKey| {
            if self.record.is_some() {
                new_keys.push(key)
            }
        };
        if self.known.is_empty() {
            literals(&mut packet, data, &mut remember);
            self.remember(new_keys);
            return Some(packet);
        }
        let mut pos = 0;
        let mut literal_start = 0;
        let mut sum = checksum(&data[..BLOCK]);
        // A bad hint or repetitive prefix cannot induce unbounded strong hashes.
        let mut attempts = 8 + 2 * data.len() / BLOCK;
        while attempts > 0 && pos + BLOCK <= data.len() {
            let end = pos + BLOCK;
            let bit = filter_bit(sum);
            let candidates = if self.weak_filter[bit / 64] & (1 << (bit % 64)) != 0 {
                self.known.get(&sum)
            } else {
                None
            };
            if let Some(candidates) = candidates {
                attempts -= 1;
                let strong = Sha256::digest(&data[pos..end]);
                if let Some((digest, index)) = candidates
                    .iter()
                    .rev()
                    .find(|(key, _)| key[..] == strong[..16])
                {
                    literals(&mut packet, &data[literal_start..pos], &mut remember);
                    remember(BlockKey {
                        weak: sum,
                        strong: *digest,
                    });
                    packet.push(*index);
                    pos = end;
                    literal_start = pos;
                    if pos + BLOCK <= data.len() {
                        sum = checksum(&data[pos..pos + BLOCK]);
                    }
                    continue;
                }
            }
            if end == data.len() {
                break;
            }
            let old = u32::from(data[pos]);
            let a = (sum & 0xffff)
                .wrapping_sub(old)
                .wrapping_add(u32::from(data[end]));
            let b = (sum >> 16).wrapping_sub(BLOCK as u32 * old).wrapping_add(a);
            sum = (b << 16) | (a & 0xffff);
            pos += 1;
        }
        literals(&mut packet, &data[literal_start..], &mut remember);
        self.remember(new_keys);
        Some(packet)
    }

    fn remember(&self, new_keys: Vec<BlockKey>) {
        let Some(record) = &self.record else { return };
        if let Ok(mut keys) = record.keys.lock() {
            for key in new_keys {
                if keys.len() == MAX_BLOCKS {
                    break;
                }
                if !keys.contains(&key) {
                    keys.push(key)
                }
            }
        }
    }
}

fn filter_bit(sum: u32) -> usize {
    ((sum ^ (sum >> 16)) & 1023) as usize
}

fn checksum(data: &[u8]) -> u32 {
    let mut a = 0_u16;
    let mut b = 0_u16;
    for &byte in data {
        a = a.wrapping_add(byte.into());
        b = b.wrapping_add(a);
    }
    (u32::from(b) << 16) | u32::from(a)
}

fn literals(packet: &mut Vec<u8>, data: &[u8], remember: &mut impl FnMut(BlockKey)) {
    let blocks = data.len() / BLOCK;
    let tail_header = usize::from(!data.len().is_multiple_of(BLOCK)) * 3;
    packet.reserve(data.len() + blocks * 21 + tail_header);
    for chunk in data.chunks(BLOCK) {
        if chunk.len() == BLOCK {
            packet.push(REMEMBER);
            let weak = checksum(chunk);
            let mut strong = [0; 16];
            strong.copy_from_slice(&Sha256::digest(chunk)[..16]);
            packet.extend(weak.to_be_bytes());
            packet.extend(strong);
            remember(BlockKey { weak, strong });
        } else {
            packet.push(LITERAL);
            packet.extend((chunk.len() as u16).to_be_bytes());
        }
        packet.extend(chunk);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resume_uses_only_a_decoded_prefix_from_the_same_pane_and_size() {
        let store = ResumeStore::default();
        let size = (52, 46);
        let record = store.begin("t1", size).unwrap();
        let mut cold = AttachCache::new(vec![]);
        cold.record_for_resume(Some(record.clone()));
        let first = vec![1; BLOCK];
        let second = vec![2; BLOCK];
        cold.pack(&[&first[..], &first, &second].concat()).unwrap();
        let offer = |count| format!("tty.herdr.resume.{}.{count}", record.token);
        let one = store.lookup(&offer(1), "t1", size).unwrap();
        let two = store.lookup(&offer(2), "t1", size).unwrap();
        assert_eq!(two[..1], one);
        assert_eq!(AttachCache::new(one).pack(&first), Some(vec![0]));
        assert_eq!(AttachCache::new(two.clone()).pack(&second), Some(vec![1]));
        assert!(store.lookup(&offer(0), "t1", size).is_none());
        assert!(store.lookup(&offer(3), "t1", size).is_none());
        assert!(store.lookup(&offer(1), "t2", size).is_none());
        assert!(store.lookup(&offer(1), "t1", (80, 24)).is_none());
        record.resized(80, 24);
        assert!(store.lookup(&offer(1), "t1", size).is_none());
        assert_eq!(store.lookup(&offer(2), "t1", (80, 24)).unwrap(), two);
        // A resumed connection may encounter reference blocks in a new order.
        let next = store.begin("t1", size).unwrap();
        let mut warm = AttachCache::new(two);
        warm.record_for_resume(Some(next.clone()));
        assert_eq!(warm.pack(&[&second[..], &first].concat()), Some(vec![1, 0]));
        let offer_next = format!("tty.herdr.resume.{}.1", next.token);
        let keys = store.lookup(&offer_next, "t1", size).unwrap();
        assert_eq!(AttachCache::new(keys).pack(&second), Some(vec![0]));
        for _ in 0..MAX_RESUMES {
            store.begin("t1", size).unwrap();
        }
        assert!(store.lookup(&offer(1), "t1", (80, 24)).is_none());
    }

    #[test]
    fn weak_collisions_require_the_digest_and_preserve_original_indices() {
        let first = vec![100_u8; BLOCK];
        let mut second = first.clone();
        second[..3].copy_from_slice(&[101, 98, 101]);
        assert_eq!(checksum(&first), checksum(&second));
        let key = |data: &[u8]| {
            let cold = AttachCache::new(vec![]).pack(data).unwrap();
            cold[1..21]
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect::<String>()
        };
        let hints = vec![key(&first), "bad".into(), key(&second), key(&first)];
        let mut cache = AttachCache::new(hints);
        assert_eq!(cache.pack(&first), Some(vec![3]));
        assert_eq!(cache.pack(&second), Some(vec![2]));
    }

    #[test]
    fn shifted_references_preserve_the_gaps_and_ignore_bad_hints() {
        let data = (0..BLOCK)
            .map(|n| (n * 73 + n / 11) as u8)
            .collect::<Vec<_>>();
        let cold = AttachCache::new(vec![]).pack(&data).unwrap();
        assert_eq!(cold[0], REMEMBER);
        assert_eq!(&cold[21..], data);
        let key: String = cold[1..21].iter().map(|b| format!("{b:02x}")).collect();
        let shifted = [b"<".as_slice(), &data, b">"].concat();
        let warm = AttachCache::new(vec!["ignored".into(), key.clone()])
            .pack(&shifted)
            .unwrap();
        assert_eq!(warm, [LITERAL, 0, 1, b'<', 1, LITERAL, 0, 1, b'>']);
        let wrong = format!("{}{}", &key[..8], "00".repeat(16));
        assert_eq!(AttachCache::new(vec![wrong]).pack(&data), Some(cold));
    }
}
