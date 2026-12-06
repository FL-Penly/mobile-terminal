// Only the prefix decoded for a pane can be advertised on its next connection.
// No history is persisted to browser storage or shared with another viewer.
const blockSize = 2048
const hex = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'))

export class AttachCache {
  readonly blocks = new Map<string, Uint8Array>()

  unpack(packet: Uint8Array, previous: readonly [string, Uint8Array][]): Uint8Array {
    const parts: Uint8Array[] = []
    let offset = 0
    let length = 0
    while (offset < packet.length) {
      const tag = packet[offset++]
      let key: string | undefined
      let part: Uint8Array
      if (tag === 254 || tag === 255) {
        const size = tag === 254 ? blockSize : (packet[offset] << 8) | packet[offset + 1]
        if (tag === 254 && this.blocks.size < 128) {
          key = ''
          for (let i = offset; i < offset + 20; i++) key += hex[packet[i]]
        }
        offset += tag === 254 ? 20 : 2
        if (!size || offset + size > packet.length) throw Error('Truncated attach block')
        part = packet.subarray(offset, offset + size)
        offset += size
      } else {
        const entry = previous[tag]
        if (!entry) throw Error('Missing attach block')
        key = entry[0]
        part = entry[1]
      }
      length += part.length
      if (length > 256 * 1024) throw Error('Oversized attach frame')
      if (key && this.blocks.size < 128 && !this.blocks.has(key)) {
        // A remembered block from the previous connection already owns its storage.
        this.blocks.set(key, tag === 254 ? part.slice() : part)
      }
      parts.push(part)
    }
    const output = new Uint8Array(length)
    let at = 0
    for (const part of parts) { output.set(part, at); at += part.length }
    return output
  }
}
