/**
 * PEWORK-1026: the face-oval landmark indices of the MediaPipe 478-point face mesh.
 *
 * Source: MediaPipe `FACEMESH_FACE_OVAL` (mediapipe/python/solutions/face_mesh_connections.py and
 * mediapipe/tasks/web/vision/face_landmarker/face_landmarks_connections.ts), published as 36 undirected edges that
 * form one closed loop; the same loop appears in order as `silhouette` in TensorFlow.js face-landmarks-detection
 * (`MESH_ANNOTATIONS.silhouette`). The ordering below walks that loop from the forehead top (10) towards the image
 * right, down to the chin (152), up the image left and back to 10.
 *
 * The test pins every consecutive pair (and the closing pair) against the published edge list, so a swapped index is
 * caught even though fixtures are generated from this same constant.
 */
import { FACE_MESH_LANDMARK_COUNT } from './types.ts';

export const FACE_OVAL_INDICES: readonly number[] = Object.freeze([
  10, 338, 297, 332, 284, 251, 389, 356, 454, 323, 361, 288, 397, 365, 379, 378, 400, 377, 152, 148, 176, 149, 150, 136,
  172, 58, 132, 93, 234, 127, 162, 21, 54, 103, 67, 109,
]);

export const FACE_OVAL_POINT_COUNT = 36;

/**
 * Structural validity of an oval index list: exactly 36 distinct safe integers inside the 478-point mesh. Whether the
 * order is the published loop is a test (it needs the published edges); this check guards against a corrupted table.
 */
export function isFaceOvalIndexListValid(indices: readonly number[]): boolean {
  if (indices.length !== FACE_OVAL_POINT_COUNT) return false;
  const seen = new Set<number>();
  for (const index of indices) {
    if (!Number.isSafeInteger(index) || index < 0 || index >= FACE_MESH_LANDMARK_COUNT || seen.has(index)) return false;
    seen.add(index);
  }
  return true;
}
