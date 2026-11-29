import re

with open('src/filters/shaders/FilterShaders.ts', 'r') as f:
    content = f.read()

# Find the position before SHADER_MAP - exact match
# The text is: fragColor = vec4(clamp(result.rgb, 0.0, 1.0), result.a);\n}\n}\n`;\n\nexport const SHADER_MAP: Record<string, string> = {
# But from debug output, it's: `;\n\nexport
# So pattern should be: `;\n\nexport const SHADER_MAP: Record<string, string> = {
pattern = r'(`;\n\nexport const SHADER_MAP: Record<string, string> = {)'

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
        # Show exact bytes
        for i in range(idx-50, idx+50):
            c = content[i]
            if c == '\n':
                print(f'{i}: \\n')
            else:
                print(f'{i}: {c}')