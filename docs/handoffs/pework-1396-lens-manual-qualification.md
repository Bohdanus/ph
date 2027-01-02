# Manual Lens Correction qualification

PEWORK-1396 research slice, pinned to Photo Editor `f628a21619f1895af09a6bc9f81f8cd2ce5f1c1c`. The fixture and comparison procedure are ready for a native Photoshop capture. Native results are pending.

## Reference and implementation

Adobe documents manual distortion, separate red/cyan and blue/yellow fringe controls, vignette amount and midpoint, horizontal and vertical perspective, angle or Straighten, and scale. The Edge control offers transparent, extended, black, and white fills for blank areas. Auto Scale Image can affect the final framing after manual perspective or angle. Preview zoom and the alignment grid have separate controls. [Adobe Lens Correction](https://helpx.adobe.com/photoshop/desktop/effects-filters/artistic-stylize-filters/correct-lens-distortion-and-perspective.html) · [Adobe detailed filter reference](https://helpx.adobe.com/ee/photoshop/using/correcting-image-distortion-noise.html)

Photo Editor's RGB float reference takes explicit distortion, channel, vignette and homography parameters. It reports an all-channel binary coverage mask beside sampled RGB. Coverage describes the mapped coordinates, including source bounds. It carries no input alpha or output edge-fill selection. The centered inscribed rectangle helper computes a geometry result. Its existence alone says nothing about a native dialog changing the document frame. [Lens geometry source](../../src/util/lens-geometry.ts)

In the current reference, the per-channel sampler on an 8 × 6 identity fixture returned the original RGB exactly. With neutral coefficients, unit channel scales and an upright homography translating output two pixels right, the first-row coverage was `[0,0,1,1,1,1,1,1]`. The first two uncovered pixels and first covered pixel all returned the leftmost source RGB. To reproduce, fill each pixel `(x,y)` with `[(x+1)/16,(y+1)/16,(x+y+1)/32]` in a `Float32Array`. Run `warpLensCorrected` with `method: 'per-channel'`, zero radial/tangential coefficients and unit red/blue scales, first without `upright`, then with `[1,0,2,0,1,0,0,0,1]`. Compare coverage and RGB separately. This probe characterizes the reference only.

## Native capture

Record the Adobe build, OS, profile, bit depth, GPU setting and exact control values. Work in a fresh 96 × 64 transparent sRGB document with the fixture on an ordinary unlocked raster layer. Disable automatic lens-profile correction in the baseline. Record the initial Auto Scale and Edge settings, then set them explicitly per case. Start from the same untouched fixture for every case.

| Case                          | Intervention                                                                                                                                                                                                                           | Measure                                                                                                                                                                                                                   |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Identity and cancel           | Apply with neutral Custom controls and Auto Scale disabled. Separately change distortion, then Cancel.                                                                                                                                 | Full document and layer bounds, decoded RGBA against untouched export, and history count. Establish no-op and cancel before comparing other runs.                                                                         |
| Distortion sign and edge fill | Apply opposite nonzero distortion settings independently. For a setting that exposes a blank edge, repeat for each Edge choice at the same parameters.                                                                                 | Displacement of grid crossings, corner and strip RGBA, and geometry of the original interior hole. Compare interior alpha separately from blank areas introduced by mapping.                                              |
| Color fringe                  | Change one fringe slider at a time in each direction and restore the other to neutral.                                                                                                                                                 | Relative channel-edge positions on the three markers and changes in alpha. Record channel order, direction, and output dimensions.                                                                                        |
| Vignette                      | Set positive and negative Amount, each at two different Midpoint settings.                                                                                                                                                             | Center and neutral patch channel values, radial extent and alpha. Keep geometry and edge option fixed.                                                                                                                    |
| Perspective, angle, scale     | Measure horizontal and vertical perspective separately. Compare a typed nonzero angle with Straighten on a measured line. Repeat one perspective or rotation with Auto Scale off and on, then change manual Scale with Auto Scale off. | Accepted settings, original-to-output landmark positions, visible image bounds, and full document dimensions. Separate content scaling or trimming from a document resize.                                                |
| Preview and layer eligibility | Toggle or move the grid and zoom without changing correction settings. In separate trials use an active selection, a locked layer, and an embedded Smart Object.                                                                       | Compare committed pixels with identical correction settings and record command availability and affected extent. If a Smart Filter is offered, verify source retention and reopening; leave integration with PEWORK-1332. |

Save the untouched fixture export and every committed result at document size in the same color space. Record exact dimensions, nonzero-alpha bounds, selected landmark coordinates and decoded RGBA probes at the center, corners, edge marks and hole. Capture preview separately at recorded zoom. Compare undo and redo with the accepted exports. Use PEWORK-1397 for profile selection, sub-profiles and settings persistence. Native interpolation, alpha fill and Smart Filter semantics remain open until measured.

## Generate the fixture

Run with Pillow in an empty scratch directory. The marks are deliberately asymmetric, and the hole includes an alpha transition.

```python
from PIL import Image, ImageDraw

image = Image.new("RGBA", (96, 64), (176, 176, 176, 255))
draw = ImageDraw.Draw(image)
for x in range(8, 96, 8):
    draw.line((x, 0, x, 63), fill=(35, 35, 35, 255))
for y in range(8, 64, 8):
    draw.line((0, y, 95, y), fill=(35, 35, 35, 255))
draw.rectangle((0, 3, 2, 27), fill=(225, 28, 38, 255))
draw.rectangle((71, 0, 87, 2), fill=(32, 217, 63, 255))
draw.rectangle((93, 36, 95, 55), fill=(35, 74, 222, 255))
draw.rectangle((8, 48, 14, 54), fill=(240, 240, 240, 255))
draw.rectangle((34, 20, 45, 28), fill=(0, 0, 0, 0))
draw.line((34, 20, 45, 20), fill=(176, 176, 176, 128))
image.save("lens-manual-chart.png")
```

Record a digest of decoded RGBA plus landmark values. Assign sRGB consistently on import if the generated PNG is untagged. These inputs are native-capture controls and do not prescribe Photo Editor's future edge policy.
