import re

with open('src/filters/transport/filter-worker.ts', 'r') as f:
    content = f.read()

# Find the position before GRADIENT_MAP_FRAGMENT
pattern = r'(const GRADIENT_MAP_FRAGMENT = `#version 300 es\nprecision highp float;\nin vec2 v_texCoord; out vec4 fragColor;\nuniform sampler2D u_input; uniform sampler2D u_gradient; uniform bool u_dither; uniform bool u_reverse;\nfloat luminance\(vec3 c\) \{ return dot\(c, vec3\(0.3, 0.59, 0.11\)\); \}\nvoid main\(\) \{ vec4 color = texture\(u_input, v_texCoord\); float lum = luminance\(color.rgb\); if \(u_reverse\) \{ lum = 1.0 - lum; \} vec4 gradientColor = texture\(u_gradient, vec2\(lum, 0.5\)\); if \(u_dither\) \{ float dither = \(fract\(sin\(dot\(v_texCoord \* 100.0, vec2\(127.1, 311.7\)\)\) \* 43758.5453\) - 0.5\) / 255.0; gradientColor.rgb \+= dither; \} fragColor = gradientColor; \}\n`;\n\n)'

replacement = r'const FILTER_GALLERY_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform int u_filterType;
uniform int u_selectedFilter;
uniform float u_amount;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float noise(vec2 uv) {
  vec2 i = floor(uv);
  vec2 f = fract(uv);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x),
    mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

float luminance(vec3 c) {
  return dot(c, vec3(0.3, 0.59, 0.11));
}

void main() {
  vec2 uv = v_texCoord;
  vec4 color = texture(u_input, uv);
  
  float amount = u_amount / 100.0;
  
  vec3 result = color.rgb;
  
  if (u_filterType == 0) {
    if (u_selectedFilter == 0) {
      float hatch = sin(uv.x * 50.0) * sin(uv.y * 50.0);
      hatch = smoothstep(0.3, 0.7, hatch);
      float edge = abs(luminance(color.rgb) - 0.5) * 2.0;
      result = mix(result, vec3(0.2, 0.2, 0.3), hatch * edge * amount);
    } else if (u_selectedFilter == 1) {
      float levels = 6.0;
      result = floor(result * levels) / levels;
    } else if (u_selectedFilter == 2) {
      float grain = (noise(uv * 200.0) - 0.5) * 0.3 * amount;
      result += vec3(grain);
    } else {
      result = mix(result, vec3(luminance(result)), amount * 0.5);
    }
  } else if (u_filterType == 1) {
    float blurAmount = amount * 0.1;
    vec2 texelSize = 1.0 / vec2(textureSize(u_input, 0));
    for (int i = 1; i <= 4; i++) {
      float r = float(i) * blurAmount;
      result += texture(u_input, uv + vec2(r, 0.0) * texelSize).rgb;
      result += texture(u_input, uv + vec2(-r, 0.0) * texelSize).rgb;
      result += texture(u_input, uv + vec2(0.0, r) * texelSize).rgb;
      result += texture(u_input, uv + vec2(0.0, -r) * texelSize).rgb;
    }
    result /= 17.0;
  } else if (u_filterType == 2) {
    float brush = sin(uv.x * 30.0) * sin(uv.y * 30.0);
    brush = smoothstep(0.2, 0.8, brush);
    result = mix(result, vec3(0.9), brush * amount * 0.3);
  } else {
    result = mix(result, vec3(luminance(result)), amount * 0.3);
  }
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

const ADAPTIVE_WIDE_ANGLE_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_correctionAmount;
uniform float u_scale;
uniform float u_focalLength;
uniform float u_cropFactor;
uniform bool u_asShotProfile;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float noise(vec2 uv) {
  vec2 i = floor(uv);
  vec2 f = fract(uv);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x),
    mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

float luminance(vec3 c) {
  return dot(c, vec3(0.3, 0.59, 0.11));
}

void main() {
  vec2 uv = v_texCoord;
  vec4 color = texture(u_input, uv);
  
  float amount = u_correctionAmount / 100.0;
  float scale = u_scale / 100.0;
  float focal = u_focalLength / 100.0;
  float crop = u_cropFactor;
  
  vec2 center = vec2(0.5);
  vec2 delta = uv - center;
  
  float r = length(delta);
  float maxR = length(vec2(0.5)) * scale;
  float normalizedR = r / maxR;
  
  float k1 = -0.5 * amount * (1.0 / focal);
  float k2 = 0.1 * amount * (1.0 / (focal * focal));
  
  float distortion = 1.0 + k1 * normalizedR * normalizedR + k2 * pow(normalizedR, 4.0);
  
  vec2 correctedUV = center + delta / distortion;
  correctedUV = center + (correctedUV - center) * crop;
  correctedUV = center + (correctedUV - center) * scale;
  
  vec4 result = texture(u_input, clamp(correctedUV, 0.0, 1.0));
  
  if (u_asShotProfile) {
    float vignette = 1.0 - 0.3 * amount * smoothstep(0.7, 1.0, normalizedR);
    result.rgb *= vignette;
  }
  
  fragColor = vec4(clamp(result.rgb, 0.0, 1.0), result.a);
}
`;


\1'`

new_content = re.sub(pattern, replacement, content)

with open('src/filters/transport/filter-worker.ts', 'w') as f:
    f.write(new_content)
print('Done')