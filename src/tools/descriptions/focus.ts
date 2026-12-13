import type { ToolDescription } from './types.ts';

type FocusToolName = 'blur' | 'sharpen' | 'smudge' | 'dodge' | 'burn' | 'sponge' | 'gradient';

export const focusDescriptions: Record<FocusToolName, ToolDescription> = {
  blur: {
    photoshopName: 'Blur Tool',
    summary:
      'Paints blur under the brush, softening hard edges and reducing detail wherever you drag; the effect builds up pass by pass.',
    purpose:
      'The Blur tool reduces local contrast and smooths detail in the areas you paint it over, so one pass is subtle and repeated passes are not. It shares a Tools-panel slot, options bar and tip with Sharpen and Smudge: Adobe documents a brush preset with Size/Hardness, Strength and Sample All Layers. Blur-specific control remains unconfirmed for a separate Mode field, so this description does not infer one from global blend-mode lists. It is a different thing from Filter > Blur and from the Blur Gallery, which run a Gaussian, Box, Lens, Motion, Radial, Smart, Surface or Tilt-Shift, Iris or Field blur over a whole selection or layer in one command with no brush and no per-stroke build-up.',
    options: [
      {
        control: 'Brush Preset Picker',
        detail:
          "The tip the blur is painted with, carrying its Size and Hardness. Photoshop exposes the whole preset library here; Size and Hardness are the preset's two live parameters, and a soft tip is what lets a stroke blend into its surroundings instead of standing out against them.",
        status: 'missing',
      },
      {
        control: 'Strength',
        detail:
          'The percentage of the blurred result blended in per pass, 1-100% and 50% by default. It is the per-stroke build-up rate, not a radius: at 100% one pass is the full blur, and at a low value the same stroke has to be repeated to get there. Adobe and the CS-era documentation both describe 10-30% as the subtle setting and 50% or more as strong. The 1% floor is not Adobe\'s own statement - no Adobe page gives the range either way - but the CS2 Bible states it directly ("1 percent being the minimum and 100 percent being the maximum"), and a 2009 report on the tool repeats that the range is 1-100%.',
        status: 'missing',
      },
      {
        control: 'Sample All Layers',
        detail:
          'Off by default. With it on, the blur samples the composite of every visible layer, so painting on a blank layer above the stack produces a separable, opacity-adjustable result; with it off the tool reads only the active layer. The blur is written into whichever layer is active either way.',
        status: 'missing',
      },
    ],
    modifiers: [],
    shortcuts: [],
    implementation: 'partial',
    implementationRefs: [
      'src/tools/blur.ts:11',
      'src/tools/settings.ts:86',
      'src/components/ToolbarsRight/Blur/Blur.tsx:101',
      'src/components/ToolbarsRight/Blur/Blur.tsx:121',
      'src/components/Main/Main.tsx:360',
      'src/tools/toolProcessors.ts:160',
    ],
    appNotes:
      "The app's blur is a whole-layer FILTER, not a paint tool, and the two are not the same thing. Its options bar is a single Blur Radius slider plus an Undo Blur button; there is no brush, no Size, no Hardness, no Mode, no Strength and no Sample All Layers, because the bar's only argument is a radius in pixels that the processor hands straight to the canvas blur filter. There is no gesture surface at all: `Main`'s tool-area dispatch has no `blur` branch, so the canvas area for blur falls through to `DummyToolArea`, the inert `display: none` surface every unrouted tool gets. That is a different component from the Sharpen's: the Sharpen mounts a `SharpenToolArea` of its own, which also renders `display: none` and is documented as the deliberate absence of a gesture. Two components with the same rendering, not one. So nothing can be painted, and the whole active layer is previewed as soon as the slider moves: the bar routes through `tempUpdateLayer`, which publishes a preview layer and no history entry, and the entry is written later by the dirty-tool commit on tool switch, on export or in `mergeAllLayers`. That makes it the closest thing this editor has to Filter > Blur > Gaussian Blur - a true Gaussian, with the canvas blur filter as its kernel - wearing Photoshop's Blur tool's name. The verdict is `partial` and not `placeholder` for one specific reason, and it is the same reason the Sharpen's is: the tool does reach the document. It commits a real blurred raster with a real history entry, and `placeholder` is defined as committing nothing. What it commits is simply not what Photoshop's tool commits, which is what `partial` is for. Every one of the four controls above is therefore absent rather than incomplete. `Flow` is not one of them: no page I opened puts it on the Blur bar, so it is omitted from the table as unsourced rather than recorded as a gap - and the app could not have rendered it in any case, having no per-dab and per-stroke opacity pair to express one with, so the omission costs no fidelity claim.",
    sources: [
      'https://helpx.adobe.com/photoshop/desktop/effects-filters/blur-sharpen-filters/blur-specific-areas-with-the-blur-tool.html',
      'https://helpx.adobe.com/photoshop/using/painting-tools.html',
      'https://helpx.adobe.com/photoshop/desktop/whats-new/photoshop-on-desktop-release-notes.html',
      'https://www.manualsdir.com/manuals/753900/adobe-photoshop-cs3.html?page=210',
      'https://www.oreilly.com/library/view/adobe-photoshop-cs2/9780240520025/20_Chapter17.html',
      'https://flylib.com/books/en/2.190.1.43/1/',
      'https://flylib.com/books/en/2.816.1.14/1/',
      'https://www.photoshopgurus.com/forum/threads/why-doesnt-the-blur-tool-ever-work.22153/',
      'https://www.bwillcreative.com/how-to-use-the-blur-tool-in-photoshop/',
      'https://www.webpages.uidaho.edu/larc246/toolBarPages/blur.htm',
      'https://en.wikiversity.org/wiki/Adobe_Photoshop/Blur_Tool',
      'https://expertphotography.com/blur-tool-photoshop',
      'https://www.dummies.com/article/technology/software/adobe-products/photoshop/using-the-blur-tool-to-soften-image-areas-in-photoshop-elements-9-205964/',
      'https://www.adobe.com/products/photoshop/smooth-edges.html',
    ],
  },
  sharpen: {
    photoshopName: 'Sharpen Tool',
    summary:
      'Paints extra edge contrast where you drag, so a soft area reads sharper without sharpening the rest of the image at all.',
    purpose:
      'The Sharpen tool increases local contrast at edges, and therefore the apparent sharpness, only in the areas you brush. It shares one options bar and one tip with the Blur and Smudge tools, and what separates it from the Blur is the direction of the local change: the Blur smooths, the Sharpen exaggerates the difference between neighbouring pixels over a wider radius, with a falloff that behaves like an unsharp mask rather than a flat average. Adobe’s October 2026 desktop guide lists a Brush tip, blend Mode and Strength in Brush Settings; Adobe also documents Sample All Layers and Protect Detail. Another current desktop guide omits Mode, and Adobe does not give the tool-specific blend-mode choices or default. It is not the Filter > Sharpen family: those are one-shot commands with no brush and no per-stroke build-up, and Sharpen More in particular is simply the Sharpen filter with a larger fixed amount and no controls of its own.',
    options: [
      {
        control: 'Brush Preset Picker',
        detail:
          'The tip the sharpening is painted with, carrying its Size and Hardness. A small hard tip over one edge and a large soft tip over a whole face are two different jobs, and the tool has no other way to express that choice.',
        status: 'missing',
      },
      {
        control: 'Mode',
        detail:
          'Adobe’s October 2026 desktop guide lists this control in the Brush Settings menu, but neither page enumerates Sharpen’s tool-specific blend-mode set. Adobe’s blending-mode page lists 11 modes for 32-bit images; its 32-bpc HDR support page lists 15 for 32-bpc HDR images. Since 32-bpc HDR is a 32-bit scope, the lists overlap, and Adobe does not reconcile their different counts. Neither page establishes Sharpen’s available choices or default; the HDR page includes Sharpen among supported tools.',
        status: 'missing',
      },
      {
        control: 'Strength',
        detail:
          'How much sharpening each pass contributes, 1-100% and 50% by default. It is a per-stroke build-up rate on a filtered copy of the pixels under the brush, not a kernel radius; the effect accumulates with repeated passes over the same place, and at 10-20% it is subtle where at 50% or more it degrades quickly. No Adobe page gives the range either way; the CS2 Bible states the floor directly ("1 percent being the minimum and 100 percent being the maximum") for the Blur and Sharpen Strength alike.',
        status: 'missing',
      },
      {
        control: 'Protect Detail',
        detail:
          'Adobe’s current desktop guide documents this checkbox and says it reduces pixelation while maintaining image quality, but does not state its initial state. A 2010 Deke McClelland guide reports it checked by default for the Photoshop CS5-era tool.',
        status: 'missing',
      },
      {
        control: 'Sample All Layers',
        detail:
          'Off by default. With it on, the tool sharpens using the composite of every visible layer, so on a blank layer above the stack the sharpening is a separable, opacity-adjustable layer rather than a destructive change to the pixels underneath.',
        status: 'missing',
      },
    ],
    modifiers: [],
    shortcuts: [],
    implementation: 'partial',
    implementationRefs: [
      'src/tools/sharpen.ts:243',
      'src/tools/sharpen.ts:90',
      'src/tools/settings.ts:254',
      'src/components/ToolbarsRight/Sharpen/Sharpen.tsx:125',
      'src/components/ToolbarsRight/Sharpen/Sharpen.tsx:143',
      'src/components/Main/SharpenToolArea.tsx:46',
      'src/tools/toolProcessors.ts:246',
    ],
    appNotes:
      "What the app ships under this name is the Filter > Sharpen > Unsharp Mask filter, not the tool. The options bar is Amount (0-500%, 50% by default) and Radius (0-100 px, 1 px by default) - the Unsharp Mask's own control names, not the tool's - and there is no brush, no Strength, no Mode, no Sample All Layers and no Protect Detail. The Radius is the sharper divergence of the two, because Photoshop's tool has no radius control at all: the bar Adobe enumerates runs brush Size and Hardness, Strength, Protect Detail, Sample All Layers, and a write-up on the CS5 rebuild is explicit that 'the tool has no radius control, so it's really just for screen sharpening'. A slider the tool does not have is a control rendered in a place Photoshop has nothing, which is the same defect the Gradient's Opacity slider is filed under. There is no gesture either: the Sharpen's canvas area renders display:none by design, so nothing can be brushed. The layer is previewed when a slider moves rather than committed by it: the bar routes through `tempUpdateLayer`, which publishes a preview layer and no history entry, and the entry is written later by the dirty-tool commit on tool switch, on export or in `mergeAllLayers`. As on the Blur, the verdict is `partial` and not `placeholder` because the tool does reach the document: it commits a real convolved raster with a real history entry, and `placeholder` is defined as committing nothing. The kernel is a two-pass separable BOX blur subtracted from the source, which is an unsharp mask over a box kernel rather than over Photoshop's Gaussian; the file says so. That matters more for this tool than for the filter, because the addendum's own account of the three focus tools is that they are distinguished precisely by kernel behaviour - the Blur smooths, the Sharpen uses a wider radius with unsharp-like falloff rather than a box blur. The kernel class is not the gap here, because the app does have the box kernel and says so in caps. What is missing is Photoshop's Gaussian: a real unsharp mask subtracts a Gaussian-blurred copy, whose response decays smoothly away from an edge, while a box window responds flatly across its whole width and stops dead at the edge. At small radii the two are nearly interchangeable; at a wide one the app's Sharpen hardens a band of the full window width with a step at its boundary, where Photoshop tapers. So the Blur and the Sharpen here differ in radius and in magnitude, not in the shape of the kernel's response - which is exactly the distinction the addendum says separates them, and the app does not reproduce it. The one genuine strength here is over the pixels underneath: the blur runs on premultiplied colour with alpha unsharp-masked on its own scale, so a transparent hole does not bleed a ring into the opaque side - a halo Photoshop's own USM does not go out of its way to avoid either.",
    sources: [
      'https://helpx.adobe.com/photoshop/desktop/effects-filters/smart-filters/sharpen-a-selection.html',
      'https://helpx.adobe.com/photoshop/desktop/effects-filters/blur-sharpen-filters/increase-sharpness-in-selected-image-areas.html',
      'https://helpx.adobe.com/photoshop/desktop/repair-retouch/adjust-light-tone/blending-mode-descriptions.html',
      'https://helpx.adobe.com/photoshop/desktop/adjust-color/hdr-and-channel-manipulation/features-that-support-32-bpc-hdr-images.html',
      'https://helpx.adobe.com/photoshop/desktop/whats-new/photoshop-on-desktop-release-notes.html',
      'https://www.deke.com/content/advanced-sharpening-techniques-or-close-to-the-edge-part-deux',
      'https://insider.kelbyone.com/living-on-the-edge-an-exploration-of-the-sharpening-tools-in-photoshop-by-scott-valentine/',
      'https://www.macphun.com/hans/how-to/how-to-sharpen-your-image-in-photoshop',
      'https://helpx.adobe.com/nz/photoshop/using/filter-effects-reference.html',
      'https://www.manualsdir.com/manuals/753896/adobe-photoshop-cs4.html?page=221',
      'https://flylib.com/books/en/2.816.1.14/1/',
      'https://kalyankrishna4886.wordpress.com/wp-content/uploads/2013/09/adobe-photoshop-elements-reference-help-tutorial.pdf',
      'https://thelinuxcode.com/how-i-use-photoshops-blur-and-sharpen-tools-without-ruining-detail/',
    ],
  },
  smudge: {
    photoshopName: 'Smudge Tool',
    summary:
      'Drags the pixels under the brush along the stroke, picking up colour where the stroke begins and pushing it where you pull.',
    purpose:
      'The Smudge tool simulates a finger through wet paint: it picks up the colour where the stroke starts and pushes it in the direction you drag, blending what it carries into what it passes over. It is the only one of the three focus tools that transports rather than transforms, which is why it is the only one that needs Sample All Layers, the only one with Finger Painting, and the only one where sampling the wrong pixels shows up as a visible smear. Alongside the brush preset and Mode the bar has a Strength percentage - where 100% is described as effectively infinite, carrying one colour the whole length of the drag - plus Finger Painting, which starts each stroke with the foreground colour instead of the colour under the pointer.',
    options: [
      {
        control: 'Brush Preset Picker',
        detail:
          'The tip the smudge is carried with, carrying its Size and Hardness. The smudge is the size of the fingertip, so the preset is a statement about scale rather than about texture.',
        status: 'partial',
        appRef: 'src/components/ToolbarsRight/Smudge/Smudge.tsx:170',
      },
      {
        control: 'Mode',
        detail:
          'The blend mode the carried colour is composited with; Adobe\'s own page for this tool puts "blend mode options" on the bar without naming a default, and Normal is the one every painting tool starts on. Darken and Lighten are the useful ones here: they smear only the pixels that are darker or lighter than the colour the stroke started on, which is how a smudge is used to push a background out from behind a subject.',
        status: 'present',
        appRef: 'src/components/ToolbarsRight/Smudge/Smudge.tsx:198',
      },
      {
        control: 'Strength',
        detail:
          'The percentage of the carried colour blended per dab, 1-100% and 50% by default. A Strength of 100% is described as equivalent to infinity: it carries the colour sampled at the start of the drag all the way to the release, at which point the smudge is effectively painting. Below 100% the carried colour fades and picks up the new colour under the brush as it goes. No Adobe page gives the range either way; the CS2 Bible covers the Smudge Strength in the same paragraph as the Blur and Sharpen one and gives the same floor ("1 percent being the minimum and 100 percent being the maximum").',
        status: 'partial',
        appRef: 'src/components/ToolbarsRight/Smudge/Smudge.tsx:209',
      },
      {
        control: 'Finger Painting',
        detail:
          'Off by default, and called "dipping" in older versions of Photoshop. With it on, the stroke first applies a drop of the foreground colour and blends it into the image, then smudges that through as if a finger had been dipped in paint; the Strength setting then specifies how much foreground colour is applied, so at 100% the Smudge becomes the Brush. With it off, the colour under the pointer at the start of the stroke is used instead.',
        status: 'present',
        appRef: 'src/components/ToolbarsRight/Smudge/Smudge.tsx:233',
      },
      {
        control: 'Sample All Layers',
        detail:
          'Off by default, and called "Use All Layers" before CS2. With it on, the tool grabs colour from every visible layer and smudges it into the current layer. The layers underneath are not modified either way, which is what makes the recommended workflow - a new empty layer with the box ticked - non-destructive.',
        status: 'present',
        appRef: 'src/components/ToolbarsRight/Smudge/Smudge.tsx:223',
      },
    ],
    modifiers: [
      {
        keys: 'Alt',
        action:
          'Temporarily reverses the Finger Painting setting for the drag; holding Alt/Option toggles it on or off, and releasing the key restores the option-bar setting.',
      },
    ],
    shortcuts: [
      {
        keys: 'R',
        action:
          "Adobe's current desktop Smudge guide says R cycles through retouching tools until Smudge appears. Adobe's 2024 Rotate View guide labels Rotate View as R, and its 2019 shortcut reference also assigns R to Rotate View. Because these first-party references conflict, the default binding is unresolved; check Photoshop's Keyboard Shortcuts and Menus dialog. This app assigns R to Rotate View and does not cycle the family with Shift+R.",
      },
      {
        keys: '[',
        action: 'Decreases the brush tip size by one pixel, and repeats as a scrub while the key is held.',
      },
      {
        keys: ']',
        action: 'Increases the brush tip size by one pixel, and repeats as a scrub while the key is held.',
      },
    ],
    implementation: 'partial',
    implementationRefs: [
      'src/tools/smudgeV2.ts:197',
      'src/tools/smudgeV2.ts:273',
      'src/tools/smudge.ts:154',
      'src/tools/settings.ts:341',
      'src/components/ToolbarsRight/Smudge/Smudge.tsx:170',
      'src/components/ToolbarsRight/Smudge/Smudge.tsx:209',
      'src/components/Main/SmudgeToolArea.tsx:27',
      'src/components/Common/AppKeyboardShortcuts.tsx:69',
      'src/components/Common/AppKeyboardShortcuts.tsx:539',
      'src/tools/toolProcessors.ts:334',
    ],
    appNotes:
      "New strokes use the carried-pickup renderer (`smudgeV2` in src/tools/smudgeV2.ts): a brush-local pickup travels with the brush, mixes in the colour under each dab as the carried colour fades, and deposits through the shared tip falloff in linear-light premultiplied RGBA, so a drag pulls a continuous streak that bends with the path instead of stamping offset copies, and a transparent edge adds no dark fringe. Retention is normalised by travelled distance, so dab spacing and how the pointer events partition the drag do not change the trail. Strength maps to a half-life of the carried colour (about a quarter of the tip at 50%, two tips at 85%) and 100% is infinite carry, as Photoshop describes; the slider still reaches 0%, which is the identity, while sources put the floor at 1%, so Strength stays `partial`. Mode offers Photoshop's Normal, Darken, Lighten, Hue, Saturation, Color and Luminosity, computed in Oklab. Finger Painting starts the stroke with the foreground colour captured at pointer-down, and Alt/Option held at pointer-down reverses the checkbox for that stroke. Dragging off a layer smaller than the document carries pixels into the transparent document area and grows the layer to the union of its old bounds and the pixels actually written, as one undoable edit. New strokes write only inside the canvas: layer pixels a crop left outside it are never changed, including when a long stroke falls back to the version-1 renderer; strokes recorded before that rule keep replaying with their original window. Strokes recorded before this renderer carry no `algorithm` field and keep replaying through the original one-dab-behind renderer byte for byte. Sample All Layers picks colour up from the visible composite at stroke start and writes the active layer only; the preview, legacy undo and durable replay each supply that composite, and a stroke over the 24M-pixel engine budget falls back to the version-1 renderer, which reads the active layer only. The Brush Preset Picker is partial: one tip shape, with Size and Hardness. There is no build-up while the button is held still, which keeps the tool `partial`.",
    sources: [
      'https://helpx.adobe.com/photoshop/using/tool-techniques/smudge-tool.html',
      'https://helpx.adobe.com/photoshop/desktop/apply-painting-techniques/fill-objects-selections-layers/smudge-image-areas.html',
      'https://helpx.adobe.com/content/dam/help/en/pdf/photoshop_reference.pdf',
      'https://helpx.adobe.com/photoshop/using/tool-techniques/rotate-view-tool.html',
      'https://helpx.adobe.com/photoshop/desktop/get-started/settings-and-preferences/view-keyboard-shortcuts.html',
      'https://www.adobe.com/products/photoshop/blend-colors.html',
      'https://help.adobe.com/archive/en/photoshop-elements/11/photoshop-elements_reference.pdf',
      'https://cheat-sheet.org/en/post/photoshop-keyboard-shortcuts/',
      'https://www.manualsdir.com/manuals/753900/adobe-photoshop-cs3.html?page=210',
      'https://flylib.com/books/en/2.817.1.103/1/',
      'https://flylib.com/books/en/2.816.1.11/1/',
      'https://flylib.com/books/en/2.816.1.14/1/',
      'https://helpx.adobe.com/si/photoshop-elements/using/painting-overview.html',
    ],
  },
  dodge: {
    photoshopName: 'Dodge Tool',
    summary:
      'Lightens the tonal range you choose as you paint, the way holding back paper under a finger brightens a print.',
    purpose:
      'The Dodge tool comes from the darkroom: a printer holds light back under a finger to lighten that part of the print, and this is the digital version. Dragging it lightens the pixels it passes over, and it keeps doing so for as long as the button is held, so the effect is built by dwelling rather than by painting more. It is a tone operation gated by a tonal range, which is what separates it from the Sponge tool in the same flyout - the Sponge is a chroma operation with a Saturate/Desaturate mode and neither a Range nor an Exposure. Exposure is the only intensity control on the bar: there is no Opacity and no Flow, unlike the paint tools. The bar also offers Airbrush, which makes the build-up automatic while the brush rests, and Protect Tones, which helps maintain color and prevent clipping in highlights and shadows.',
    options: [
      {
        control: 'Brush Preset Picker',
        detail:
          'The tip the dodge is painted with, carrying its Size and Hardness. A large soft tip with a low Exposure is how a dodge is built gradually; a small hard one is how a catchlight is placed.',
        status: 'partial',
        appRef: 'src/components/ToolbarsRight/Tonal/Tonal.tsx:156',
      },
      {
        control: 'Range',
        detail:
          'Which tonal range the stroke is allowed to touch: Shadows, Midtones or Highlights, with Midtones as the default. Choosing the range is what makes the same tool usable on a face without taking the specular highlights with it, and it is why the Dodge and Burn are tone operations while the Sponge beside them is not.',
        status: 'present',
        appRef: 'src/components/ToolbarsRight/Tonal/Tonal.tsx:126',
      },
      {
        control: 'Exposure',
        detail:
          'How strongly each pass lightens, as a percentage, 0-100% with 50% as the default, and the only intensity control on the bar. A low value with repeated passes is the intended workflow; a high one in a single pass is how a dodge turns into a blown highlight.',
        status: 'present',
        appRef: 'src/components/ToolbarsRight/Tonal/Tonal.tsx:139',
      },
      {
        control: 'Protect Tones',
        detail:
          'Helps maintain color and prevent clipping in highlights and shadows. Adobe’s 2024 Photoshop for iPad guide states that it is on by default; the current desktop guide does not state a desktop default. A 2021 fstoptraining guide also reports it on by default. Here it is a checkbox that is on by default for new strokes, as in Photoshop; strokes saved before it existed carry no value and replay unchanged on the original arithmetic. When on, the stroke runs in scene-linear Oklab with the hue held and highlights rolled off instead of scaling encoded sRGB channels, and a saturated colour lightens toward white instead of staying put.',
        status: 'partial',
        appRef: 'src/components/ToolbarsRight/Tonal/Tonal.tsx:165',
      },
      {
        control: 'Airbrush',
        detail:
          'Off by default. With it on, the effect keeps building on its own wherever the brush rests, without needing a new stroke - the automatic version of what holding the button still otherwise does, and the reason the tool is a "toning tool" that can build up "on the fly".',
        status: 'missing',
      },
    ],
    modifiers: [],
    shortcuts: [
      {
        keys: 'O',
        action: 'Selects the Dodge tool; the letter is shared with the Burn and Sponge tools in the same flyout.',
      },
      {
        keys: 'Shift+O',
        action:
          'Adobe’s 2019 shortcut reference says Shift+O cycles the Dodge, Burn and Sponge tools when Use Shift Key for Tool Switch is enabled; with that preference disabled, press O repeatedly to cycle.',
      },
      {
        keys: '0–9',
        action:
          'Adobe’s 2019 shortcut reference says number keys 0–9 set Exposure: 0 = 100%, 1 = 10%, and two quick digits set an exact percentage. With Airbrush enabled, Shift+number adjusts Exposure. This app does not implement Dodge Exposure digit shortcuts.',
      },
      {
        keys: '[',
        action: 'Decreases the brush tip size by one pixel, and repeats as a scrub while the key is held.',
      },
      {
        keys: ']',
        action: 'Increases the brush tip size by one pixel, and repeats as a scrub while the key is held.',
      },
    ],
    implementation: 'partial',
    implementationRefs: [
      'src/tools/dodgeBurn.ts:119',
      'src/tools/dodgeBurn.ts:171',
      'src/tools/dodgeBurn.ts:84',
      'src/tools/settings.ts:256',
      'src/components/ToolbarsRight/Tonal/Tonal.tsx:126',
      'src/components/ToolbarsRight/Tonal/Tonal.tsx:139',
      'src/components/ToolbarsRight/Tonal/Tonal.tsx:156',
      'src/components/Main/DodgeToolArea.tsx:50',
      'src/components/Common/AppKeyboardShortcuts.tsx:458',
      'toolbar-mapping.ts:94',
      'src/tools/toolProcessors.ts:258',
    ],
    appNotes:
      "Range and Exposure are both real and both wired: Range writes a field the processor reads, and Exposure drives a per-pixel amount rather than a display-only value, with the band's power driven by the exposure so a high value narrows the band instead of dragging a hard edge across the picture. The band itself is a quadratic falloff in Rec.709 luma of the encoded sRGB the editor stores, split at a flat luma 128. That is a defensible reading of what the tool does - Photoshop also scales stored channel values towards 255 - but it is a single hard split against a real tonal scale, and the three Photoshop bands are not equal halves of the range. The bar also matches Photoshop in a negative that is easy to get wrong: there is no Opacity and no Flow, only Exposure, which is why `DodgeBurnToolArgs` has no opacity or spacing field and takes both from the shared engine's defaults. One control is missing and one is only partly matched. There is no `Mode` control on the Dodge or Burn bar to be missing: the blend mode is fixed, and Peachpit's account of the tools is that they 'are effectively operating with the Color Burn and Color Dodge blending modes', which is why they shift colour and why Protect Tones has to be there to hold the colour back. Protect Tones is a checkbox that writes `protectTones`, which the processor reads: when it is on (the seeded default, as in Photoshop) the stroke runs through the hue-locked scene-linear path, and when it is off or absent the legacy per-channel path runs byte for byte. It is `partial` because the algorithm is the app's own, not Adobe's, whose internals are not published. Airbrush is missing: `DodgeBurnToolArgs` has no field for it. The Brush Preset Picker is partial rather than absent because Size and Hardness, the preset's two live parameters, are both present and clamped to 1-500 px and 0-100%. The largest behavioural gap is not a control: there is NO BUILD-UP. Each stroke commits once, at the slider's full Exposure value in a single pass, because a one-shot commit has to be a pure function of its args, which is also what makes the registry's replay reproduce it exactly. Holding the button still does nothing, so the tool's defining interaction is absent - and Airbrush, which exists precisely to make that build-up automatic when you cannot hold still, is missing for the same reason. Dodge and Burn deliberately share one options component, so a change to this control set cannot land on one tool and miss the other.",
    sources: [
      'https://helpx.adobe.com/photoshop/desktop/repair-retouch/adjust-light-tone/dodge-or-burn-image-areas.html',
      'https://helpx.adobe.com/photoshop/ipad/retouch-and-adjust-images/dodge-burn-ipad.html',
      'https://helpx.adobe.com/photoshop/using/painting-tools.html',
      'https://helpx.adobe.com/content/dam/help/en/pdf/photoshop_reference.pdf',
      'https://www.peachpit.com/articles/article.aspx?p=3104540',
      'https://cheat-sheet.org/en/post/photoshop-keyboard-shortcuts/',
      'https://fstoptraining.com/dodge-burn-tools/',
      'https://www.manualsdir.com/manuals/753900/adobe-photoshop-cs3.html?page=211',
      'https://www.manualsdir.com/manuals/753896/adobe-photoshop-cs4.html?page=217',
      'https://www.webpages.uidaho.edu/larc246/toolBarPages/dodge.htm',
      'https://flylib.com/books/en/2.816.1.11/1/',
      'https://www.dummies.com/article/technology/software/adobe-products/photoshop/using-the-dodge-and-burn-tools-in-photoshop-elements-9-205974/',
    ],
  },
  burn: {
    photoshopName: 'Burn Tool',
    summary:
      'Darkens the tonal range you choose as you paint, the way letting more light onto a print deepens its shadows.',
    purpose:
      "The Burn tool is the Dodge tool measured from the other end: instead of holding light back, you let more of it onto the print, which deepens that part of the image. Dragging darkens the pixels it passes over, and it keeps darkening for as long as the button is held. Range confines the work to Shadows, Midtones or Highlights, and Exposure - the bar's only intensity control, with no Opacity and no Flow - sets how hard each pass works. Airbrush makes the build-up automatic while the brush rests, and Protect Tones helps maintain color and prevent clipping in highlights and shadows.",
    options: [
      {
        control: 'Brush Preset Picker',
        detail:
          'The tip the burn is painted with, carrying its Size and Hardness. A large soft tip with a low Exposure builds a burn gradually; a small hard one places a precise one.',
        status: 'partial',
        appRef: 'src/components/ToolbarsRight/Tonal/Tonal.tsx:156',
      },
      {
        control: 'Range',
        detail:
          'Which tonal range the stroke is allowed to touch: Shadows, Midtones or Highlights, with Midtones as the default. Restricting a burn to the shadows is what keeps it from muddying the midtones it was not aimed at.',
        status: 'present',
        appRef: 'src/components/ToolbarsRight/Tonal/Tonal.tsx:126',
      },
      {
        control: 'Exposure',
        detail:
          'How strongly each pass darkens, as a percentage, 0-100% with 50% as the default, and the only intensity control on the bar. Low values with repeated passes are the intended workflow; a high one in a single pass closes the shadows up.',
        status: 'present',
        appRef: 'src/components/ToolbarsRight/Tonal/Tonal.tsx:139',
      },
      {
        control: 'Protect Tones',
        detail:
          'Helps maintain color and prevent clipping in highlights and shadows. Adobe’s 2024 Photoshop for iPad guide states that it is on by default; the current desktop guide does not state a desktop default. A 2021 fstoptraining guide also reports it on by default. Here it is a checkbox that is on by default for new strokes, as in Photoshop; strokes saved before it existed carry no value and replay unchanged on the original arithmetic. When on, the stroke runs in scene-linear Oklab with the hue held and highlights rolled off instead of scaling encoded sRGB channels, and a saturated colour lightens toward white instead of staying put.',
        status: 'partial',
        appRef: 'src/components/ToolbarsRight/Tonal/Tonal.tsx:165',
      },
      {
        control: 'Airbrush',
        detail:
          'Off by default. With it on, the darkening keeps building wherever the brush rests, without needing a new stroke.',
        status: 'missing',
      },
    ],
    modifiers: [],
    shortcuts: [
      {
        keys: '0–9',
        action:
          'Adobe’s 2019 shortcut reference says number keys 0–9 set Exposure: 0 = 100%, 1 = 10%, and two quick digits set an exact percentage. With Airbrush enabled, Shift+number adjusts Exposure. This app does not implement Burn Exposure digit shortcuts.',
      },
      {
        keys: 'Shift+O',
        action:
          'Adobe’s 2019 shortcut reference says Shift+O cycles the Dodge, Burn and Sponge tools when Use Shift Key for Tool Switch is enabled; with that preference disabled, press O repeatedly to cycle.',
      },
      {
        keys: '[',
        action: 'Decreases the brush tip size by one pixel, and repeats as a scrub while the key is held.',
      },
      {
        keys: ']',
        action: 'Increases the brush tip size by one pixel, and repeats as a scrub while the key is held.',
      },
    ],
    implementation: 'partial',
    implementationRefs: [
      'src/tools/dodgeBurn.ts:310',
      'src/tools/dodgeBurn.ts:119',
      'src/tools/dodgeBurn.ts:171',
      'src/tools/settings.ts:264',
      'src/components/ToolbarsRight/Tonal/Tonal.tsx:126',
      'src/components/ToolbarsRight/Tonal/Tonal.tsx:139',
      'src/components/Main/BurnToolArea.tsx:56',
      'src/components/Common/AppKeyboardShortcuts.tsx:458',
      'toolbar-mapping.ts:95',
      'src/tools/toolProcessors.ts:264',
    ],
    appNotes:
      "The same processor as the Dodge, with the endpoint swapped: the burn's rule is c' = c - c * amount against the dodge's c' = c + (255 - c) * amount, and the module is explicit that burn is not the inverse of dodge. Range and Exposure are both wired to real per-pixel work through the same band function, and the band is a quadratic falloff in Rec.709 luma of the encoded sRGB the editor stores - a defensible reading, since Photoshop also scales stored channel values towards 0, but a single hard split at luma 128 where the three real tonal bands are not equal halves of the range. Protect Tones is wired as on the Dodge (a `protectTones` field the processor reads, on by default); Airbrush is still missing because `DodgeBurnToolArgs` has no field to hold it, and a control that renders a value the processor never reads is the failure this bar is written against. As on the Dodge there is no `Mode` control to miss, because the blend mode is fixed in Photoshop rather than selectable. The Brush Preset Picker is partial because Size and Hardness are present. The defining gap is again the absence of build-up while the button is held - one stroke, one commit, at the slider's full Exposure value in a single pass - which is a deliberate choice to keep the commit a pure function of its args so the registry replays it exactly, and which costs the tool the behaviour it exists for. This tool and the Dodge share one options component by design, so the control set cannot drift between them.",
    sources: [
      'https://helpx.adobe.com/photoshop/desktop/repair-retouch/adjust-light-tone/dodge-or-burn-image-areas.html',
      'https://helpx.adobe.com/photoshop/ipad/retouch-and-adjust-images/dodge-burn-ipad.html',
      'https://helpx.adobe.com/photoshop/using/painting-tools.html',
      'https://helpx.adobe.com/content/dam/help/en/pdf/photoshop_reference.pdf',
      'https://www.peachpit.com/articles/article.aspx?p=3104540',
      'https://cheat-sheet.org/en/post/photoshop-keyboard-shortcuts/',
      'https://fstoptraining.com/dodge-burn-tools/',
      'https://www.manualsdir.com/manuals/753900/adobe-photoshop-cs3.html?page=211',
      'https://www.manualsdir.com/manuals/753896/adobe-photoshop-cs4.html?page=217',
      'https://flylib.com/books/en/2.816.1.11/1/',
      'https://www.lenscraft.co.uk/photo-editing-tutorials/tutorial-mastering-the-photoshop-dodge-and-burn-tool/',
      'https://www.dummies.com/article/technology/software/adobe-products/photoshop/using-the-dodge-and-burn-tools-in-photoshop-elements-9-205974/',
    ],
  },
  sponge: {
    photoshopName: 'Sponge Tool',
    summary:
      'On color images, adjusts saturation under the brush. In Grayscale mode, Photoshop changes contrast by moving gray levels toward or away from middle gray.',
    purpose:
      'On color images, the Sponge tool changes saturation: Saturate intensifies the colour and Desaturate dilutes it. In Grayscale mode, Photoshop instead changes contrast by moving gray levels away from or toward middle gray. On color images, this makes the Sponge distinct from Dodge and Burn, which adjust tone. The Sponge bar has Flow but no Opacity; Flow is its intensity control. A generic Photoshop shortcut reference assigns Shift+number to Flow, but the current Sponge-specific guide does not confirm a numeric binding; treat that generic evidence cautiously, especially for Airbrush. Dragging compounds: the effect builds up pass by pass and keeps building for as long as the button is held, which is why retouching with it is done at a low Flow with repeated passes. Vibrance, the checkbox beside Flow, helps prevent clipping when colors are fully saturated or desaturated. Adobe introduced it in the CS4 rework of the toning tools, which also gave Dodge and Burn Protect Tones.',
    options: [
      {
        control: 'Brush Preset Picker',
        detail:
          'The tip the sponge is painted with, carrying its Size and Hardness. A large soft tip at a low Flow is how a whole area is evened out; a small hard one is how one stubborn patch is treated.',
        status: 'partial',
        appRef: 'src/components/ToolbarsRight/Sponge/Sponge.tsx:172',
      },
      {
        control: 'Mode',
        detail:
          "Saturate or Desaturate, and nothing else: Adobe names exactly the two, as 'Saturate: Intensifies the color's saturation' and 'Desaturate: Dilutes the color's saturation'. Which one is the default is not something Adobe states anywhere, so the app's own seeded value is recorded as a choice rather than as an Adobe fact.",
        status: 'present',
        appRef: 'src/components/ToolbarsRight/Sponge/Sponge.tsx:133',
      },
      {
        control: 'Flow',
        detail:
          "The rate at which the saturation changes, as a percentage, 1-100%, and the bar's only intensity control. Adobe describes it only as setting 'the rate of saturation change' and states neither a default nor a range; the 1% floor and the 50% seed are the CS2 Bible's and a third-party walkthrough's, not Adobe's.",
        status: 'present',
        appRef: 'src/components/ToolbarsRight/Sponge/Sponge.tsx:146',
      },
      {
        control: 'Vibrance',
        detail:
          "Adobe's only documented description of it is 'Select the Vibrance option to minimize clipping for fully saturated or desaturated colors', so it is a gamut guard rather than a second intensity control: with it on the stroke cannot push a channel off the end of its range. Whether Adobe ships it checked is not stated on any page found. This app also has an opt-in `Scene-linear` checkbox beside it, which is an app extension and not an Adobe control: when on, the stroke runs in scene-linear Oklab with hue and lightness held instead of the encoded-sRGB chroma scale, and Vibrance keeps the meaning above: with it on, Saturate stops where the colour would leave the gamut, so nothing is clamped and hue and lightness stay exact, while with it off Saturate may clamp a channel, as in Photoshop. It is off by default, and strokes recorded before it existed replay on the original arithmetic byte for byte.",
        status: 'present',
        appRef: 'src/components/ToolbarsRight/Sponge/Sponge.tsx:163',
      },
      {
        control: 'Protect skin tones',
        detail:
          "Not an Adobe control. Adobe's newer Sponge page says Vibrance also protects skin tones but publishes no algorithm, so this is the app's own opt-in checkbox (off by default, owner request 13 Dec 2026). With it on, Saturate adds less chroma to colours in the skin hue window (0.35 of the amount at its centre, the full amount far from it, the same multiplier the scene-linear vibrance mode uses); Desaturate ignores it; it works in both the legacy and the scene-linear model. It is not claimed to match Photoshop.",
        status: 'present',
        appRef: 'src/components/ToolbarsRight/Sponge/Sponge.tsx:202',
      },
      {
        control: 'Airbrush',
        detail:
          'Off by default. With it on, the saturation keeps building wherever the brush rests without needing a new stroke. It is listed in community descriptions of the bar rather than in Adobe own enumeration of it.',
        status: 'missing',
      },
      {
        control: 'Use Pressure for Size',
        detail:
          'A pressure-tablet toggle that sizes the tip by how hard the stylus is pressed. No tool in this app reads tablet pressure, so the control would have nothing behind it.',
        status: 'missing',
      },
    ],
    modifiers: [],
    shortcuts: [
      {
        keys: 'Shift+0–9',
        action:
          'The 2019 generic painting/editing shortcut reference says Shift+number sets Flow. This is historical generic evidence rather than a current Sponge-specific confirmation; for Airbrush, it does not establish whether that exception applies to the Sponge.',
      },
      {
        keys: 'O',
        action:
          'Selects the Dodge tool. Adobe lists the Dodge, the Burn and the Sponge as three rows with the same letter rather than one row, which puts the Dodge first; the Sponge is reached by cycling.',
      },
      {
        keys: 'Shift+O',
        action:
          'Adobe’s 2019 shortcut reference says Shift+O cycles the Dodge, Burn and Sponge tools when Use Shift Key for Tool Switch is enabled; with that preference disabled, press O repeatedly to cycle.',
      },
      {
        keys: 'Shift+Alt+D',
        action: 'Sets the tool to Desaturate while the Sponge is active. Photoshop prints it Shift+Option+D on macOS.',
      },
      {
        keys: 'Shift+Alt+S',
        action:
          'Sets the tool to Saturate while the Sponge is active - and is Shadows on the Dodge and the Burn, on the same page of the same Adobe table, so the two tools share one key and Photoshop resolves it by which tool is selected. Photoshop prints it Shift+Option+S on macOS.',
      },
      {
        keys: '[',
        action: 'Decreases the brush tip size by one pixel, and repeats as a scrub while the key is held.',
      },
      {
        keys: ']',
        action: 'Increases the brush tip size by one pixel, and repeats as a scrub while the key is held.',
      },
    ],
    implementation: 'partial',
    implementationRefs: [
      'src/tools/sponge.ts:392',
      'src/tools/sponge.ts:207',
      'src/tools/sponge.ts:177',
      'src/tools/sponge.ts:60',
      'src/tools/sponge.ts:279',
      'src/tools/settings.ts:292',
      'src/components/ToolbarsRight/Sponge/Sponge.tsx:134',
      'src/components/Main/SpongeToolArea.tsx:52',
      'src/components/Common/AppKeyboardShortcuts.tsx:53',
      'src/components/Common/AppKeyboardShortcuts.tsx:592',
      'src/components/Common/AppKeyboardShortcuts.tsx:602',
      'toolbar-mapping.ts:100',
      'src/tools/toolProcessors.ts:301',
    ],
    appNotes:
      "This is filed partial on two independent grounds, and both are stated here rather than left for the next reader to infer. The first is the one the Dodge, the Burn and the Smudge already carry: there is no build-up. Photoshop's Sponge compounds for as long as the button is held and every tutorial retouches it at a low Flow with repeated passes, while this app commits once per stroke, on release, at the Flow value in full. That is what keeps the commit a pure function of its args, which is in turn what lets the registry's raster replay reproduce it exactly, and the cost is the tool's defining interaction - the same cost `docs/TOOLS-TOO-HARD.md` records for the other two toning tools. Flow therefore means 'the whole effect of one pass' here rather than Photoshop's 'the strength of one dab', and the two are only the same number at Flow 100. The second is the Vibrance checkbox: it is a control welded to one of its two states. It caps the chroma scale at the pixel's own gamut boundary, which is the strictest reading of Adobe's 'minimize clipping', and that cap can only ever bind in the Saturate direction - Desaturate moves every channel toward the pixel's own luma, so its result is the convex combination of two in-range values and provably cannot leave the range, which makes the checkbox do nothing in that mode. Airbrush and Use Pressure for Size are missing for the reasons given in the option table: the first is the build-up above and the second is a tablet this app does not read. Protect Texture and Tolerance are deliberately absent from this record's option table rather than filed as missing: no source puts Protect Texture on the Sponge's own bar (it is a Brush-panel checkbox) and none puts Tolerance on it at all - it belongs to the Magic Wand and the Color Replacement. Adobe's bare digit keys step Flow on this tool, because the Sponge has a Flow and no Opacity, and the app's Opacity table has no Sponge entry, so 0 and 1 do nothing here; that is recorded rather than listed, since the shortcut table describes Photoshop. Adobe's Grayscale-mode rule is also not implemented, and the reason is structural rather than an oversight: the rule pivots grey levels about mid-grey in a document MODE this app does not have, and on an RGB pixel with no chroma the chroma scale is already an exact no-op, so adding the pivot would make the tool behave the way Photoshop behaves in a mode that cannot be reached. Grayscale PSDs are expanded to RGB on import and the source mode is not retained, so that no-op reasoning does not settle the Photoshop-specific behavior for imported grayscale pixels; the current tool cannot distinguish those from ordinary achromatic RGB. Two seeded values are choices Adobe declines to document rather than divergences from it, and both are recorded in full at `SPONGE_MODE_DEFAULT` and `SPONGE_FLOW_DEFAULT`: no Adobe page states which Mode the bar opens on, and no Adobe page states a Flow default. The Mode seeds at Desaturate because it is the non-destructive direction - a saturated stroke that clips a channel cannot be painted back - and Flow at the midpoint of the range every other percentage control in this app uses. The pixel arithmetic is a chroma scale about a Rec.709 luma of the ENCODED sRGB the editor stores, in the same space and for the same stated reason as the Dodge and the Burn, rather than in a colour space Adobe names and this repo does not have; Adobe publishes no per-pixel specification for this tool, and the one community implementation that states its rule says the same thing. One deliberate departure from `computeLuma`: the pivot reads the stored channels and does not fold alpha in the way the shared helper does, because folding alpha composites a partly transparent pixel toward white and would drag its hue with it - the opposite of what a chroma tool should do to a cut-out edge. A fully transparent pixel is left alone outright. The stroke coverage field is the shared one, extracted out of `dodgeBurn.ts` into `src/util/stroke-coverage.ts` rather than written a second time, and dabs are unioned rather than summed so a replay cannot compound.",
    sources: [
      'https://helpx.adobe.com/photoshop/using/change-color-saturation-sponge-tool.html',
      'https://helpx.adobe.com/photoshop/using/tool-techniques/sponge-tool.html',
      'https://helpx.adobe.com/photoshop/desktop/repair-retouch/adjust-light-tone/adjust-color-saturation-in-selected-image-areas.html',
      'https://helpx.adobe.com/content/dam/help/en/pdf/photoshop_reference.pdf',
      'https://helpx.adobe.com/photoshop/desktop/repair-retouch/adjust-light-tone/dodge-or-burn-image-areas.html',
      'https://jkost.com/blog/2023/01/10-little-known-tips-for-working-with-tools-in-photoshop.html',
      'http://www.cheat-sheets.org/saved-copy/PSCS2_Shortcuts_Windows.pdf',
      'https://www.manualsdir.com/manuals/753900/adobe-photoshop-cs3.html?page=646',
      'https://www.manualsdir.com/manuals/753896/adobe-photoshop-cs4.html?page=217',
      'https://flylib.com/books/en/2.816.1.14/1/',
      'https://www.glensmith.co.uk/photoshop/sponge-tool',
      'https://www.adobe.com/products/photoshop/blend-colors.html',
    ],
  },
  gradient: {
    photoshopName: 'Gradient Tool',
    summary:
      'Fills a selection or layer with a gradient you define by dragging: the click sets the first colour stop, the release the second.',
    purpose:
      'The Gradient tool fills the current layer, or the selection when there is one, with a smooth blend between two or more colours. Where you click is where the first stop sits and where you release is where the second sits, so the drag sets the length and the angle of the gradient at once, and the gradient clamps to its ends beyond the drag rather than fading to transparent - which is why a short drag fills everything. The bar runs from a tool-preset picker, past the Tool Mode dropdown, to the gradient swatch and then through the five gradient types, the Dither and Reverse checkboxes and a Method dropdown, and every one of those controls belongs to the tool itself rather than to a brush. A blend Mode, an Opacity and a Transparency checkbox are also part of the Gradient tool, but only on the older destructive Classic gradient: on the live tool they are layer properties in the Layers panel instead. From 24.5 the bar also offers that Tool Mode dropdown, which picks between the two, and the live gradient can be corrected after the fact by dragging its handles on the canvas.',
    options: [
      {
        control: 'Tool Preset Picker',
        detail:
          'The button at the left end of the bar, before everything else, which opens the drop-down of saved tool presets for the Gradient tool. Photoshop ships one - a "Circular Rainbow" - and it is the control every tool carries for recalling a saved bar configuration, so it is the bar\'s first stop rather than a Gradient-specific setting.',
        status: 'missing',
      },
      {
        control: 'Tool Mode',
        detail:
          'The dropdown immediately to the right of the Tool Preset picker, picking between "Gradient" and "Classic gradient". It exists only in 24.5 and later, and it is not cosmetic: the choice changes which options follow it, since Mode, Opacity and Transparency belong to the Classic one alone. The classic tool is destructive and must be reapplied after Dither or Reverse changes; the live one writes an editable gradient adjustment layer instead.',
        status: 'missing',
      },
      {
        control: 'Gradient preset picker',
        detail:
          'The gradient swatch just to the right of the Tool Mode dropdown. Clicking it opens the Gradient Editor, where the stops, their locations, their colours, their opacity stops and their midpoints are edited and the preset saved; its dropdown arrow opens the presets library instead. It is two controls in one swatch, and the two do different things. On the live tool the Gradient Editor cannot be opened this way at all - the swatch is read-only there, and a live gradient is edited from its adjustment layer instead.',
        status: 'missing',
      },
      {
        control: 'Gradient Type',
        detail:
          'Five buttons: Linear, a straight ramp from the start point to the end point; Radial, a circle from the start point at its centre to the end point at its outer edge; Angle, a sweep in the direction the drag points; Reflected, a linear ramp mirrored about the start point; and Diamond, a rhombus radiating from it. Linear is the default, and Angle, Reflected and Diamond are the three most often left off a smaller implementation.',
        status: 'partial',
        appRef: 'src/components/ToolbarsRight/Gradient/Gradient.tsx:13',
      },
      {
        control: 'Mode',
        detail:
          'The blend mode the gradient is composited with, Normal by default, which is how a gradient is used to tint or to knock back whatever is beneath it rather than to replace it. It is a control of the Classic gradient only: on the live (default) Gradient tool there is no Mode in the bar at all, because the gradient is written as an adjustment layer and the blend mode is a property of that layer in the Layers panel instead.',
        status: 'missing',
      },
      {
        control: 'Opacity',
        detail:
          'The opacity of the whole gradient, 0-100% and 100% by default. It scales the fill and is not a third stop: the gradient keeps its own alpha ramp, and this multiplies it. It is a control of the Classic gradient only - the teachucomp walkthrough is explicit that the Mode and Opacity drop-downs "do not appear in the Options bar Control panel if using the new Gradient Tool, as it applies its gradient adjustment in a separate adjustment layer", and on the live tool opacity is the adjustment layer\'s own property. So this row describes a control that is not on the 27.x bar for the default tool, and the app\'s status is partial because it renders a slider in a place Photoshop has moved the setting out of.',
        status: 'partial',
        appRef: 'src/components/ToolbarsRight/Gradient/Gradient.tsx:129',
      },
      {
        control: 'Dither',
        detail:
          'It adds noise at the boundaries of each colour in the interpolation so transitions appear smoother, which is what stops an 8-bit ramp from showing visible banding. On a live gradient the setting is live, so ticking it updates the existing gradient immediately; on the Classic tool it has to be reapplied. No Adobe page states a default for it, and a third-party walkthrough is the only one that calls it one, describing Dither-on and Perceptual as "both the default settings".',
        status: 'missing',
      },
      {
        control: 'Transparency',
        detail:
          'Enables the gradient pattern transparency. It is not available on the new Gradient tool at all - the checkbox belongs to the Classic gradient only - and with it off the opacity stops in the gradient are ignored.',
        status: 'missing',
      },
      {
        control: 'Reverse',
        detail:
          'Swaps the gradient ends, so the colour that was at the first stop moves to the second. As with Dither it is live on a live gradient and requires reapplying the gradient on the Classic tool, and as with Dither no page I opened states a default for it.',
        status: 'missing',
      },
      {
        control: 'Method',
        detail:
          'The interpolation method: Perceptual, which is the default and interpolates in the OKLab colour space so the ramp looks natural to the eye; Linear, which interpolates in linear colour space; and Classic, the interpolation Photoshop used for decades, kept for backwards compatibility. Perceptual became the default in 23.0, so gradients made in 22.x or earlier render differently in 23.0 and later unless this is set back to Classic.',
        status: 'missing',
      },
      {
        control: 'On-canvas gradient handles',
        detail:
          'Not an options-bar control but the tool defining editing surface, and the load-bearing one. After the drag, two round handles mark the gradient ends and a small diamond between them sets the midpoint, all draggable straight on the canvas. Dragging a handle re-aims the gradient and changes its length; dragging the line itself - avoiding the dots and the diamond - moves the whole gradient rather than one end of it, and no modifier is involved. Photoshop added these on-canvas controls together with an automatic live preview in 24.5.',
        status: 'missing',
      },
    ],
    modifiers: [
      {
        keys: 'Shift',
        action:
          'Constrains the drag to multiples of 45 degrees, so a linear gradient lands on a square angle. NOT IMPLEMENTED in this app — gradient.ts and GradientToolArea.tsx have no Shift handling for angle constraint.',
      },
    ],
    shortcuts: [
      {
        keys: 'G',
        action:
          "Reaches the Gradient tool, but only on the second press: a plain G selects the Paint Bucket, and it is Shift+G that cycles the pair. The Gradient tile declares no shortcut letter of its own, while the Paint Bucket's declares G.",
      },
      {
        keys: 'Delete',
        action:
          'In Photoshop, removes the stop under the pointer from the on-canvas gradient line. The app has no editable on-canvas gradient handles or stops, so this binding is not implemented here.',
      },
    ],
    implementation: 'partial',
    implementationRefs: [
      'src/components/ToolbarsRight/Gradient/Gradient.tsx:13',
      'src/components/ToolbarsRight/Gradient/Gradient.tsx:116',
      'src/components/ToolbarsRight/Gradient/Gradient.tsx:129',
      'src/components/ToolbarsRight/Gradient/Gradient.tsx:146',
      'src/tools/gradient.ts:132',
      'src/tools/settings.ts:243',
      'src/components/Main/GradientToolArea.tsx:40',
      'src/components/Main/GradientToolArea.tsx:95',
      'src/tools/toolProcessors.ts:221',
    ],
    appNotes:
      "The fill itself is right: the drag sets both endpoints, the projection clamps to the ends rather than fading to transparent, and a linear ramp puts the exact mean of the two stops at the midpoint of the axis. Everything around it is thinner than the bar. The bar has four controls where Photoshop's bar has eleven, and it does not even start where Photoshop's does: the Tool Preset picker is the control at the left end of the Photoshop bar and this bar opens with `Type` instead, so there is no saved-preset recall at all. Gradient Type offers only Linear and Radial - Angle, Reflected and Diamond have no representation in a fixed from/to pair. The Radial is also a different fill: the app's holds its end colour past the circle through the second stop, and no page I opened states that Photoshop mirrors there, so that difference is recorded as a structural consequence of the fixed `from`/`to` args rather than as a Photoshop behaviour. Dither, Reverse and the Method dropdown are all missing, and Method is the most consequential omission of the three: the app interpolates the two stops as plain per-channel RGB, which is closest to the Classic behaviour that Photoshop stopped defaulting to in 23.0, so every gradient this editor paints is one Method dropdown away from a different ramp. The Tool Mode dropdown is missing too, so there is no live/classic choice at all - the app is permanently the destructive one, and even a Dither checkbox would have had to be reapplied by hand. Transparency is absent, which happens to match the modern tool rather than the Classic one, but for the wrong reason: there is no alpha ramp at all. The Opacity slider is the one control the app carries that Photoshop has taken off the live tool's bar entirely - on the Classic gradient it is a bar dropdown, and on the live one it is the adjustment layer's own property in the Layers panel - so the app shows a control Photoshop moved, which is why that row is `partial` and not `present`. The preset picker and the Gradient Editor are gone, so there are no multi-stop gradients, no per-stop opacity or position, no midpoints, and no gradient styles. The two stops are two colour inputs in the bar rather than a picker, and they are the tool's only gradient state - there is no Foreground-to-Background preset and nothing to reset to. The load-bearing gap is the on-canvas handles: the tool area accepts the overlay context and never draws to it, and from/to are written only by the drag, so once the fill is committed its geometry cannot be changed at all without painting a second gradient over it. Photoshop's live-preview gradient, added in 24.5, is not a refinement of that - it is the difference between a fill and an editable object. Nothing is bound to Shift, so a drag is never constrained to a square angle. The two preset keys are bound nowhere in the app at all: `,` and `.` are on no keyboard handler, and `[` and `]` are registered but as the shared tip-size nudge, which is gated to the tools that carry a tip-size field and the Gradient is not one of them, so both are dead while this tool is active. The only `Delete` bindings belong to the two lasso tool areas, so no key removes a gradient stop. The bar's four controls are not the ones Photoshop sequences, so a user arriving from Photoshop finds neither the Order nor the Method. The verdict is `partial` and not `placeholder` because the fill does reach the document as a real raster with a real history entry; what it commits is not what Photoshop's tool commits, which is a narrower gradient with no editable object left behind.",
    sources: [
      'https://helpx.adobe.com/photoshop/desktop/adjust-color/color-effects-techniques/apply-gradient-fill.html',
      'https://helpx.adobe.com/photoshop/using/tool-techniques/gradient-tool.html',
      'https://www.teachucomp.com/how-to-use-the-gradient-tool-in-photoshop-instructions/',
      'https://www.teachucomp.com/how-to-edit-a-gradient-adjustment-in-photoshop-instructions/',
      'https://taylorhieber.co/how-to-use-the-improved-gradient-interpolations-in-adobe-photoshop/',
      'https://www.adobe.com/learn/photoshop/web/blend-two-images-gradient',
      'https://community.adobe.com/announcements-710/photoshop-24-5-is-now-available-1154445',
      'https://www.photoshopessentials.com/photo-effects/fade-an-image-to-color-in-photoshop-faster-with-live-gradients/',
      'https://www.photoshopessentials.com/photo-effects/add-a-vignette-to-a-photo-with-photoshops-live-gradients/',
      'https://cheat-sheet.org/en/post/photoshop-keyboard-shortcuts/',
      'https://luminousworks.substack.com/p/grokking-gradients',
      'https://glensmith.co.uk/photoshop/gradient-tool',
      'https://digital-photography-school.com/photoshop-gradient-tool/',
    ],
  },
};

focusDescriptions.dodge.appNotes = `${focusDescriptions.dodge.appNotes ?? ''} This app does not implement Exposure digit shortcuts for Dodge or Burn.`;
focusDescriptions.burn.appNotes = `${focusDescriptions.burn.appNotes ?? ''} This app does not implement Exposure digit shortcuts for Dodge or Burn.`;
focusDescriptions.sponge.appNotes = `${focusDescriptions.sponge.appNotes ?? ''} The 2026 Sponge guide documents Flow but no numeric binding; a 2019 generic painting/editing reference assigns Flow to Shift+number. No Shift+number handler sets Flow in this app.`;
