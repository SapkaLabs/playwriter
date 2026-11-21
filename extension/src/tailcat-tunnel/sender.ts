export function isBackgroundSender(
  sender: chrome.runtime.MessageSender | undefined,
  extensionId: string,
  backgroundURL: string,
): boolean {
  return (
    sender?.id === extensionId &&
    sender.url === backgroundURL &&
    sender.tab === undefined &&
    sender.frameId === undefined
  )
}
