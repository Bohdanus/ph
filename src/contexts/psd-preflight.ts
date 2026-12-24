/** One layer record of a PSD, as the importer will see it once the codec has built the layer tree. */
export interface PsdRecord {
  kind: 'layer' | 'group';
  width: number;
  height: number;
}

const SIGNATURE_8BIM = 0x3842494d;
const SIGNATURE_8B64 = 0x38423634;
const LAYER_INFO_KEYS = new Set([0x4c723136, 0x4c723332]); // Lr16, Lr32
const SECTION_DIVIDER_KEYS = new Set([0x6c736374, 0x6c73646b]); // lsct, lsdk

/** The walk cannot follow the file. Shares `RangeError` with reads past the end of the `DataView`. */
class MalformedPsd extends RangeError {}

/**
 * Visits every layer record of a PSD without building anything from it, so that a caller can refuse
 * a file before the codec turns the same records into objects. It follows the pinned `ag-psd`
 * reader, including the layer lists in `Lr16`/`Lr32` blocks, which the codec appends to the main
 * one, and its tolerance for misaligned blocks. Group end markers are not layers and are skipped.
 *
 * It judges only what it can follow: on a malformed file it stops, and the codec, which fails or
 * recovers at the same place, has the last word. An error thrown by `visit` reaches the caller.
 */
export function visitPsdRecords(buffer: ArrayBuffer, visit: (record: PsdRecord) => void): void {
  const view = new DataView(buffer);
  let offset = 26; // The header is validated by `validatePsdHeader`.
  const uint32 = () => {
    offset += 4;
    return view.getUint32(offset - 4);
  };

  /**
   * Runs `read` inside a length-prefixed section, then moves past it whatever `read` consumed. Like the
   * codec, an empty section is not read at all unless `readEmpty` says so: tagged blocks are.
   */
  function section(round: number, read?: (end: number) => void, eightBytes = false, readEmpty = false) {
    if (eightBytes && uint32() !== 0) throw new MalformedPsd();
    const length = uint32();
    const start = offset;
    if (start + length > view.byteLength) throw new MalformedPsd();
    if (length > 0 || readEmpty) read?.(start + length);
    offset = start + Math.ceil(length / round) * round;
  }

  /** Reads one tagged block and returns the section divider type if it holds one. */
  function taggedBlock(): number | undefined {
    const start = offset;
    const shift = [0, 1, -1, 2, -2, 3, -3, 4, -4].find((candidate) => {
      const at = start + candidate;
      return at + 4 <= view.byteLength && [SIGNATURE_8BIM, SIGNATURE_8B64].includes(view.getUint32(at));
    });
    if (shift === undefined) throw new MalformedPsd();
    offset = start + shift;
    const eightBytes = uint32() === SIGNATURE_8B64;
    const key = uint32();
    let dividerType: number | undefined;
    section(
      2,
      () => {
        // The codec drops a block it cannot read and carries on with the next one.
        try {
          if (SECTION_DIVIDER_KEYS.has(key)) dividerType = uint32();
          else if (LAYER_INFO_KEYS.has(key)) layerRecords();
        } catch (error) {
          if (!(error instanceof RangeError)) throw error;
        }
      },
      eightBytes,
      true
    );
    return dividerType;
  }

  function layerRecords() {
    offset += 2;
    const count = Math.abs(view.getInt16(offset - 2));
    for (let i = 0; i < count; i++) {
      const [top, left, bottom, right] = [0, 4, 8, 12].map((at) => view.getInt32(offset + at));
      const width = right - left;
      const height = bottom - top;
      if (width < 0 || height < 0) throw new MalformedPsd();
      offset += 18 + view.getUint16(offset + 16) * 6;
      if (uint32() !== SIGNATURE_8BIM) throw new MalformedPsd();
      offset += 8; // Blend mode, opacity, clipping, flags and filler.
      let dividerType = 0;
      section(1, (end) => {
        section(1); // Mask.
        section(1); // Blending ranges.
        offset += 1 + view.getUint8(offset); // Name.
        while (end - offset > 4 && ![SIGNATURE_8BIM, SIGNATURE_8B64].includes(view.getUint32(offset))) offset++;
        while (end - offset >= 12) dividerType = taggedBlock() ?? dividerType;
      });
      if (dividerType !== 3) visit({ kind: dividerType === 1 || dividerType === 2 ? 'group' : 'layer', width, height });
    }
  }

  try {
    section(1); // Color mode data.
    section(1); // Image resources.
    section(1, (end) => {
      if (offset === end) return;
      section(2, (layerInfoEnd) => {
        if (offset < layerInfoEnd) layerRecords();
      });
      if (offset < end) section(1); // Global layer mask.
      while (offset < end) {
        if (view.getUint8(offset) === 0) offset++;
        else if (end - offset >= 12) taggedBlock();
        else break;
      }
    });
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
  }
}
