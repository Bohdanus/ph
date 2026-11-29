# Read the filter-worker.ts file
with open('src/filters/transport/filter-worker.ts', 'r') as f:
    content = f.read()

# Find and remove the duplicate GRADIENT_MAP_FRAGMENT (the second one)
# The pattern is: the second occurrence of "const GRADIENT_MAP_FRAGMENT = `#version 300 es"
# We need to remove from that line until the next "const " (which is GLASS_FRAGMENT)

# Split by the pattern and keep only the first occurrence
parts = content.split('const GRADIENT_MAP_FRAGMENT = `#version 300 es')
if len(parts) > 2:
    # Reconstruct: first part + second part (without the third part)
    # The second part contains the first GRADIENT_MAP_FRAGMENT definition
    # The third part contains the duplicate we want to remove
    # We need to find where the third part ends (at "const GLASS_FRAGMENT")
    third_part = parts[2]
    # Find the end of the duplicate GRADIENT_MAP_FRAGMENT (before "const GLASS_FRAGMENT")
    glass_pos = third_part.find('const GLASS_FRAGMENT')
    if glass_pos >= 0:
        # Remove the duplicate GRADIENT_MAP_FRAGMENT part
        third_part = third_part[glass_pos:]
        content = parts[0] + 'const GRADIENT_MAP_FRAGMENT = `#version 300 es' + parts[1] + 'const GRADIENT_MAP_FRAGMENT = `#version 300 es' + third_part

with open('src/filters/transport/filter-worker.ts', 'w') as f:
    f.write(content)
print('Done')