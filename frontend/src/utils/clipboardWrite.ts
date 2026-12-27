// copyWithoutClipboardApi puts text on the clipboard where navigator.clipboard
// does not exist, which is every page served over plain http. It fills in the
// data of the copy event it triggers itself, so it needs no text field, leaves
// focus and selection alone, and runs ahead of xterm's own copy handler, which
// would otherwise substitute the terminal's selection.
//
// Browsers only honour it shortly after a key press or tap; otherwise it returns
// false and nothing is copied.
export function copyWithoutClipboardApi(doc: Document, text: string): boolean {
  let filled = false
  const fill = (e: ClipboardEvent) => {
    if (!e.clipboardData) return
    e.clipboardData.setData('text/plain', text)
    e.preventDefault()
    e.stopImmediatePropagation()
    filled = true
  }
  // Capture on the document: before any handler further down sees the event.
  doc.addEventListener('copy', fill, true)
  try {
    return doc.execCommand('copy') && filled
  } catch {
    return false
  } finally {
    doc.removeEventListener('copy', fill, true)
  }
}
