/** Inspect PSD image-resource framing without copying profile payloads. The PSD header is validated by the caller. */
export function psdProfileWarning(buffer: ArrayBuffer): string | undefined {
  const view = new DataView(buffer);
  const unknown = 'PSD color profile metadata could not be inspected; appearance may differ.';
  let offset = 26;
  const available = (end: number, length: number) => length >= 0 && offset <= end && length <= end - offset;
  const uint32 = (end: number): number => {
    if (!available(end, 4)) throw new RangeError();
    const value = view.getUint32(offset);
    offset += 4;
    return value;
  };
  try {
    const colorLength = uint32(view.byteLength);
    if (!available(view.byteLength, colorLength)) return unknown;
    offset += colorLength;
    const resourceLength = uint32(view.byteLength);
    if (!available(view.byteLength, resourceLength)) return unknown;
    const end = offset + resourceLength;
    let profile = false;
    let untagged: boolean | undefined;
    let seenProfile = false;
    let seenUntagged = false;
    let count = 0;
    while (offset < end) {
      if (++count > 4096 || !available(end, 7) || view.getUint32(offset) !== 0x3842494d) return unknown;
      const id = view.getUint16(offset + 4);
      offset += 6;
      const nameLength = view.getUint8(offset);
      const paddedName = Math.ceil((nameLength + 1) / 2) * 2;
      if (!available(end, paddedName)) return unknown;
      offset += paddedName;
      const length = uint32(end);
      const paddedLength = length + (length % 2);
      if (!available(end, paddedLength)) return unknown;
      if (id === 1039) {
        if (seenProfile || length === 0) return unknown;
        seenProfile = true;
        profile = true;
      } else if (id === 1041) {
        if (seenUntagged || length !== 1 || view.getUint8(offset) > 1) return unknown;
        seenUntagged = true;
        untagged = view.getUint8(offset) === 1;
      }
      offset += paddedLength;
    }
    if (profile && untagged) return unknown;
    if (profile) return 'Embedded PSD color profile is not preserved; appearance may differ.';
    if (untagged)
      return 'PSD explicitly has no color profile; its untagged status is not preserved and appearance may differ.';
    return undefined;
  } catch (error) {
    if (error instanceof RangeError) return unknown;
    throw error;
  }
}
