import re

with open('src/filters/shaders/FilterShaders.ts', 'r') as f:
    content = f.read()

# Find the position before SHADER_MAP
pattern = r'(fragColor = vec4\(clamp\(result\.rgb, 0\.0, 1\.0\), result\.a\);\n\}\n\}\n`;\n\n)export const SHADER_MAP: Record<string, string> = {'

# Check if pattern exists
match = re.search(pattern, content)
if match:
    print('Pattern found at position:', match.start())
    print('Matched text:', repr(match.group(1)[:100]))
else:
    print('Pattern NOT found')
    # Let's find what's around the SHADER_MAP
    idx = content.find('export const SHADER_MAP')
    if idx >= 0:
        print('SHADER_MAP found at:', idx)
        print('Context:', repr(content[idx-200:idx+100]))