// A null leaf occupies space on the desktop but has no selectable local terminal.
export type HerdrSplitLayout = string | null | {
  axis: 'row' | 'column'
  children: HerdrSplitLayout[]
  weights?: number[]
}

export interface HerdrLayoutCell {
  paneId: string | null
  x: number
  y: number
  width: number
  height: number
  position: string
}

function segmentName(horizontal: boolean, index: number, count: number): string {
  if (index === 0) return horizontal ? '左' : '上'
  if (index === count - 1) return horizontal ? '右' : '下'
  if (count === 3) return '中'
  return horizontal ? `第${index + 1}列` : `第${index + 1}行`
}

function describePath(path: string[]): string {
  if (path.length === 1 && path[0] === '中') return '中间'
  if (path.length === 1) return path[0].length === 1 ? `${path[0]}侧` : path[0]
  if (path.length === 2 && /^[左右][上下]$/.test(path.join(''))) return path.join('')
  if (path.length === 2 && /^[上下][左右]$/.test(path.join(''))) return path[1] + path[0]
  return path.join(' › ')
}

export function herdrLayoutCells(layout?: HerdrSplitLayout): HerdrLayoutCell[] {
  const cells: HerdrLayoutCell[] = []
  if (!layout || typeof layout === 'string') return cells
  function visit(node: HerdrSplitLayout, x: number, y: number, width: number, height: number, path: string[]) {
    if (node === null || typeof node === 'string') {
      cells.push({ paneId: node, x, y, width, height, position: describePath(path) })
      return
    }
    const { axis, children, weights } = node
    const horizontal = axis === 'row'
    const total = weights?.reduce((sum, w) => sum + w, 0) ?? children.length
    let offset = 0
    children.forEach((child, i) => {
      const size = (weights?.[i] ?? 1) / total * (horizontal ? width : height)
      const next = children.length > 1 ? [...path, segmentName(horizontal, i, children.length)] : path
      if (horizontal) visit(child, x + offset, y, size, height, next)
      else visit(child, x, y + offset, width, size, next)
      offset += size
    })
  }
  visit(layout, 0, 0, 32, 22, [])
  return cells
}
