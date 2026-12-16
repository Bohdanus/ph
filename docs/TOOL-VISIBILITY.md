# Temporary tool visibility

The editor hides unfinished tools by default while their behavior is hardened. Tool
implementations, processor registrations and history support remain in the tree.

## Controls

- `VITE_EXPERIMENTAL_TOOLS=true` exposes the Pen family, Custom Shape, Blur and
  Sharpen, together with unbuilt Image menu entries. Without it, the desktop rail,
  mobile picker, keyboard shortcuts and tool navigation omit those tools.
- `VITE_TOOLS_MENU=true` restores the desktop Tools menu. Its contents follow the
  same tool visibility policy. Enable both flags to inspect unfinished entries.

These are Vite build-time settings. Restart the dev server or rebuild after changing
them. The default is off. For example, run
`VITE_EXPERIMENTAL_TOOLS=true VITE_TOOLS_MENU=true npm run dev` in a development
checkout.

The policy lives in `src/tools/tool-visibility.ts`. Unimplemented processors are
identified from the registry. Blur and Sharpen are explicitly withheld because
their current options apply whole-layer filters and lack the expected brush
gesture. Reassess each tool against its behavior before removing it from the
policy. The restored Tools menu follows the app's historical menu, introduced
again after commit `42a8501e3cce66055f3f6fdf80f9682cef1ba293`.

## Tests and follow-up

Default E2E scenarios that require withheld tools are skipped and recorded in
`e2e/skip-baseline.json`. Their implementations remain available for the
experimental build. Run the E2E wrapper with the same environment variables to
exercise them after hardening. The visibility tests also cover the ordinary rail
and keyboard cycle.

The historical tool audit is a starting point for the next stage. Revalidate
current behavior and usage before prioritizing commonly used tools. This change
does not establish Photoshop parity for the remaining visible tools.
