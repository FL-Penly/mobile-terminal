//! A bounded rsync-style delta for the beginning of a Herdr attachment. The
//! server keeps no terminal history between connections. A rolling checksum
//! locates blocks shifted by scrolling; a strong digest verifies each match.
use sha2::{Digest, Sha256};
use std::collections::HashMap;

const BLOCK: usize = 2048;
const MAX_BLOCKS: usize = 128;
const LITERAL: u8 = 255;
const REMEMBER: u8 = 254;

pub(crate) struct AttachCache {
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
            known,
            weak_filter,
            frames: 32,
            remaining: BLOCK * MAX_BLOCKS,
        }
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
        if self.known.is_empty() {
            literals(&mut packet, data);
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
                if let Some((_, index)) = candidates
                    .iter()
                    .rev()
                    .find(|(key, _)| key[..] == strong[..16])
                {
                    literals(&mut packet, &data[literal_start..pos]);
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
        literals(&mut packet, &data[literal_start..]);
        Some(packet)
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

fn literals(packet: &mut Vec<u8>, data: &[u8]) {
    let blocks = data.len() / BLOCK;
    let tail_header = usize::from(!data.len().is_multiple_of(BLOCK)) * 3;
    packet.reserve(data.len() + blocks * 21 + tail_header);
    for chunk in data.chunks(BLOCK) {
        if chunk.len() == BLOCK {
            packet.push(REMEMBER);
            packet.extend(checksum(chunk).to_be_bytes());
            packet.extend(&Sha256::digest(chunk)[..16]);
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
