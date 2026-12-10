import { Tip } from './tip'
import { share } from './words'

export function ShareList({ label, rows }: { label: string; rows: { key: string; name: string; share: number }[] }) {
  if (!rows.length) return null
  return (
    <div className="share-list">
      <div className="share-label">{label}</div>
      <ul role="list" aria-label={label}>
        {rows.map((row) => (
          <li key={row.key}>
            <Tip className="share-name" tip={row.name}>{row.name}</Tip>
            <b className="cmp">{share(row.share)}</b>
          </li>
        ))}
      </ul>
    </div>
  )
}
