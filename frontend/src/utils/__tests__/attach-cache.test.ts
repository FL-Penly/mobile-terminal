import { expect, it } from 'vitest'
import { AttachCache } from '../attach-cache'

it('retains independent literal blocks and reuses their storage on a warm attachment', () => {
  const packet = new Uint8Array(21 + 2048)
  packet[0] = 254
  packet.fill(0xab, 1, 21)
  packet.fill(0xff, 21)
  const cold = new AttachCache()
  const output = cold.unpack(packet, [])
  const previous = [...cold.blocks]
  expect(previous[0][0]).toBe('ab'.repeat(20))
  packet.fill(0)
  output.fill(0)
  const warm = new AttachCache()
  const replay = warm.unpack(Uint8Array.of(0, 255, 0, 1, 42, 0), previous)
  expect(replay.length).toBe(4097)
  expect(replay[0]).toBe(255)
  expect(replay[2048]).toBe(42)
  expect(replay[4096]).toBe(255)
  replay.fill(0)
  expect(warm.blocks.get(previous[0][0])).toBe(previous[0][1])
  expect(previous[0][1][0]).toBe(255)
})
