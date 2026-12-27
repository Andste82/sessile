// readClipboard reads the clipboard for a button press, or returns null where the
// page is not allowed to: over plain http there is no Clipboard API at all, and
// over https the user can refuse. The caller then has to let the user paste into
// a text field themselves, which every browser permits.
export async function readClipboard(
  secure: boolean,
  clipboard: Pick<Clipboard, 'readText'> | undefined,
): Promise<string | null> {
  if (!secure || !clipboard?.readText) return null
  try {
    return await clipboard.readText()
  } catch {
    return null
  }
}
