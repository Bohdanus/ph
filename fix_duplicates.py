import re

# Read the FilterShaders.ts file
with open('src/filters/shaders/FilterShaders.ts', 'r') as f:
    content = f.read()

# Remove the duplicate LENS_CORRECTION_FRAGMENT definition (the second one at line 6544)
# The pattern is: the second occurrence of "export const LENS_CORRECTION_FRAGMENT = `#version 300 es"
# We need to remove from that line until the next "export const " (which is LIQUIFY_FRAGMENT)

parts = content.split('export const LENS_CORRECTION_FRAGMENT = `#version 300 es')
if len(parts) > 2:
    # Reconstruct: first part + second part (without the third part)
    # The second part contains the first LENS_CORRECTION_FRAGMENT definition
    # The third part contains the duplicate we want to remove
    # We need to find where the third part ends (before "export const LIQUIFY_FRAGMENT")
    third_part = parts[2]
    liquify_pos = third_part.find('export const LIQUIFY_FRAGMENT')
    if liquify_pos >= 0:
        # Remove the duplicate LENS_CORRECTION_FRAGMENT part
        third_part = third_part[liquify_pos:]
        content = parts[0] + 'export const LENS_CORRECTION_FRAGMENT = `#version 300 es' + parts[1] + 'export const LENS_CORRECTION_FRAGMENT = `#version 300 es' + third_part

# Now remove the duplicate 'lens-correction' entry from SHADER_MAP
# The SHADER_MAP has two 'lens-correction' entries - remove the second one
pattern2 = r"('lens-correction': LENS_CORRECTION_FRAGMENT,\n\s*)('lens-correction': LENS_CORRECTION_FRAGMENT,)"
replacement2 = r'\1'
content = re.sub(pattern2, replacement2, content)

with open('src/filters/shaders/FilterShaders.ts', 'w') as f:
    f.write(content)
print('Done')