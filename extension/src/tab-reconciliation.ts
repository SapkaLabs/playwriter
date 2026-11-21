const attachmentLimit = 4
let available = attachmentLimit
const waiting: Array<() => void> = []

// Initial inventory and reconnect can overlap. Both acquire a slot only after
// capturing the original attachment authority, then recheck it before attaching.
export async function acquireAttachmentSlot(): Promise<() => void> {
  if (available) available--
  else await new Promise<void>((resolve) => waiting.push(resolve))
  return () => {
    const next = waiting.shift()
    if (next) next()
    else available++
  }
}

// One queued pass per tab. Events during an active pass request a fresh read
// after that pass finishes, so a late navigation cannot be lost.
export class TabReconciliation {
  private readonly pending = new Map<number, { complete(): void; settled: Promise<void> }>()
  private readonly active = new Set<number>()

  constructor(
    private readonly reconcile: (tabId: number) => Promise<void>,
    private readonly limit = attachmentLimit,
  ) {}

  schedule(tabId: number): Promise<void> {
    const pending = this.pending.get(tabId)
    if (pending) return pending.settled
    let complete!: () => void
    const settled = new Promise<void>((resolve) => {
      complete = resolve
    })
    this.pending.set(tabId, { complete, settled })
    this.drain()
    return settled
  }

  private drain(): void {
    for (const [tabId, waiting] of this.pending) {
      if (this.active.size >= this.limit) break
      if (this.active.has(tabId)) continue
      this.active.add(tabId)
      this.pending.delete(tabId)
      void this.reconcile(tabId).finally(() => {
        this.active.delete(tabId)
        waiting.complete()
        this.drain()
      })
    }
  }
}
