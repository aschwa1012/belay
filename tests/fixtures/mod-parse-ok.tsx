// A valid TSX file with the shapes the checker must not mistake: it is read, never run.
import type { ReactNode } from 'react'
const id = <T,>(x: T): T => x
const pick = <T extends object, K extends keyof T>(o: T, k: K) => o[k]
const a = 1, b = 2
const less = a < b && b > a
/* a comment with <div> and } inside */
// a line comment with <b> and {
const s = 'a < b </div>'
const t = `tpl < ${a < b ? `<x>${b}` : "}"} >`
const re = /<[a-z]+>/g
function Row({ items }: { items: Array<{ k: string }> }): ReactNode {
  const n = items as unknown as Map<string, number>
  const [v] = useState<string | null>(null)
  return (
    <>
      <Box key="a" flexDirection="column" {...(a ? { p: 1 } : {})} dimColor>
        {/* a JSX comment with <i> */}
        text with 'quotes' and {'<'} nothing
        {items.map((it, i) => <Text key={`${it.k}${i}`} onPress={() => id<number>(i as number)}>{it.k} {a < b ? <Line a="x > y" /> : null}</Text>)}
        <Ns.Item x:y="z" />
      </Box>
    </>
  )
}
declare function useState<S>(s: S): [S]
