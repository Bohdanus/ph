export const VERTEX_SHADER = `#version 300 es
precision highp float;

in vec2 a_position;
in vec2 a_texCoord;

out vec2 v_texCoord;

uniform vec2 u_resolution;

void main() {
  vec2 clipSpace = (a_position / u_resolution) * 2.0 - 1.0;
  gl_Position = vec4(clipSpace * vec2(1, -1), 0, 1);
  v_texCoord = a_texCoord;
}
`;

export const BLEND_MODE_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_base;
uniform sampler2D u_blend;
uniform sampler2D u_mask;
uniform int u_mode;
uniform float u_opacity;
uniform bool u_hasMask;

vec3 blendNormal(vec3 base, vec3 blend) { return blend; }
vec3 blendDissolve(vec3 base, vec3 blend) { return blend; }

vec3 blendDarken(vec3 base, vec3 blend) { return min(base, blend); }
vec3 blendMultiply(vec3 base, vec3 blend) { return base * blend; }
vec3 blendColorBurn(vec3 base, vec3 blend) {
  vec3 safeBlend = max(blend, vec3(1e-6));
  return max(1.0 - (1.0 - base) / safeBlend, 0.0);
}
vec3 blendLinearBurn(vec3 base, vec3 blend) { return max(base + blend - 1.0, 0.0); }
vec3 blendDarkerColor(vec3 base, vec3 blend) {
  float lb = dot(base, vec3(0.2126, 0.7152, 0.0722));
  float ll = dot(blend, vec3(0.2126, 0.7152, 0.0722));
  return ll < lb ? blend : base;
}

vec3 blendLighten(vec3 base, vec3 blend) { return max(base, blend); }
vec3 blendScreen(vec3 base, vec3 blend) { return 1.0 - (1.0 - base) * (1.0 - blend); }
vec3 blendColorDodge(vec3 base, vec3 blend) {
  vec3 safeDenom = max(1.0 - blend, vec3(1e-6));
  return min(base / safeDenom, vec3(1.0));
}
vec3 blendLinearDodge(vec3 base, vec3 blend) { return min(base + blend, 1.0); }
vec3 blendLighterColor(vec3 base, vec3 blend) {
  float lb = dot(base, vec3(0.2126, 0.7152, 0.0722));
  float ll = dot(blend, vec3(0.2126, 0.7152, 0.0722));
  return ll > lb ? blend : base;
}

vec3 blendOverlay(vec3 base, vec3 blend) {
  return base < vec3(0.5) ? 2.0 * base * blend : 1.0 - 2.0 * (1.0 - base) * (1.0 - blend);
}
vec3 blendSoftLight(vec3 base, vec3 blend) {
  vec3 result = vec3(0.0);
  result.x = blend.x < 0.5
    ? base.x - (1.0 - 2.0 * blend.x) * base.x * (1.0 - base.x)
    : base.x + (2.0 * blend.x - 1.0) * (sqrt(base.x) - base.x);
  result.y = blend.y < 0.5
    ? base.y - (1.0 - 2.0 * blend.y) * base.y * (1.0 - base.y)
    : base.y + (2.0 * blend.y - 1.0) * (sqrt(base.y) - base.y);
  result.z = blend.z < 0.5
    ? base.z - (1.0 - 2.0 * blend.z) * base.z * (1.0 - base.z)
    : base.z + (2.0 * blend.z - 1.0) * (sqrt(base.z) - base.z);
  return result;
}
vec3 blendHardLight(vec3 base, vec3 blend) {
  return blendOverlay(blend, base);
}
vec3 blendVividLight(vec3 base, vec3 blend) {
  return blend < vec3(0.5)
    ? blendColorBurn(base, 2.0 * blend)
    : blendColorDodge(base, 2.0 * (blend - 0.5));
}
vec3 blendLinearLight(vec3 base, vec3 blend) {
  return blend < vec3(0.5)
    ? blendLinearBurn(base, 2.0 * blend)
    : blendLinearDodge(base, 2.0 * (blend - 0.5));
}
vec3 blendPinLight(vec3 base, vec3 blend) {
  return blend < vec3(0.5)
    ? min(base, 2.0 * blend)
    : max(base, 2.0 * blend - 1.0);
}
vec3 blendHardMix(vec3 base, vec3 blend) {
  return (base + blend >= vec3(1.0)) ? vec3(1.0) : vec3(0.0);
}

vec3 blendDifference(vec3 base, vec3 blend) { return abs(base - blend); }
vec3 blendExclusion(vec3 base, vec3 blend) { return base + blend - 2.0 * base * blend; }
vec3 blendSubtract(vec3 base, vec3 blend) { return max(base - blend, 0.0); }
vec3 blendDivide(vec3 base, vec3 blend) {
  vec3 safeBlend = max(blend, vec3(1e-6));
  return min(vec3(1.0), base / safeBlend);
}

float luminance(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }

vec3 setLuminosity(vec3 c, float lum) {
  float d = lum - luminance(c);
  vec3 result = c + vec3(d);
  float l = luminance(result);
  float cMin = min(min(result.x, result.y), result.z);
  float cMax = max(max(result.x, result.y), result.z);
  if (cMin < 0.0) result = mix(vec3(l), result, l / (l - cMin));
  if (cMax > 1.0) result = mix(vec3(l), result, (1.0 - l) / (cMax - l));
  return result;
}

vec3 setSaturation(vec3 c, float s) {
  float l = luminance(c);
  float cMax = max(max(c.x, c.y), c.z);
  float cMin = min(min(c.x, c.y), c.z);
  if (cMax == cMin) return vec3(l);
  float cMid = c.x + c.y + c.z - cMax - cMin;
  float scale = (cMax - l) / (cMax - cMid);
  return mix(vec3(l), c, s * scale);
}

vec3 blendHue(vec3 base, vec3 blend) {
  return setLuminosity(setSaturation(blend, max(max(blend.x, blend.y), blend.z) - min(min(blend.x, blend.y), blend.z)), luminance(base));
}
vec3 blendSaturation(vec3 base, vec3 blend) {
  return setLuminosity(setSaturation(base, max(max(blend.x, blend.y), blend.z) - min(min(blend.x, blend.y), blend.z)), luminance(base));
}
vec3 blendColor(vec3 base, vec3 blend) {
  return setLuminosity(blend, luminance(base));
}
vec3 blendLuminosity(vec3 base, vec3 blend) {
  return setLuminosity(base, luminance(blend));
}

vec3 blendReflect(vec3 base, vec3 blend) {
  vec3 safeDenom = max(1.0 - blend, vec3(1e-6));
  return min(base * base / safeDenom, vec3(1.0));
}
vec3 blendGlow(vec3 base, vec3 blend) {
  return blendReflect(blend, base);
}
vec3 blendPhoenix(vec3 base, vec3 blend) {
  return min(base, blend) - max(base, blend) + 1.0;
}

vec3 sRGBToLinear(vec3 c) {
  vec3 low = c / 12.92;
  vec3 high = pow((c + 0.055) / 1.055, vec3(2.4));
  return mix(low, high, step(vec3(0.04045), c));
}
vec3 linearToSRGB(vec3 c) {
  vec3 low = c * 12.92;
  vec3 high = 1.055 * pow(c, vec3(1.0/2.4)) - 0.055;
  return mix(low, high, step(vec3(0.0031308), c));
}

vec3 applyBlendMode(vec3 base, vec3 blend, float baseAlpha, float blendAlpha, int mode, float opacity) {
  vec3 result;
  bool isSeparable = mode != 24 && mode != 25 && mode != 26 && mode != 27 &&
                       mode != 28 && mode != 29 && mode != 30;

  vec3 baseSRGB = isSeparable ? base : sRGBToLinear(base);
  vec3 blendSRGB = isSeparable ? blend : sRGBToLinear(blend);

  switch (mode) {
    case 0: result = blendNormal(baseSRGB, blendSRGB); break;
    case 1: result = blendDissolve(baseSRGB, blendSRGB); break;
    case 2: result = blendDarken(baseSRGB, blendSRGB); break;
    case 3: result = blendMultiply(baseSRGB, blendSRGB); break;
    case 4: result = blendColorBurn(baseSRGB, blendSRGB); break;
    case 5: result = blendLinearBurn(baseSRGB, blendSRGB); break;
    case 6: result = blendDarkerColor(baseSRGB, blendSRGB); break;
    case 7: result = blendLighten(baseSRGB, blendSRGB); break;
    case 8: result = blendScreen(baseSRGB, blendSRGB); break;
    case 9: result = blendColorDodge(baseSRGB, blendSRGB); break;
    case 10: result = blendLinearDodge(baseSRGB, blendSRGB); break;
    case 11: result = blendLighterColor(baseSRGB, blendSRGB); break;
    case 12: result = blendOverlay(baseSRGB, blendSRGB); break;
    case 13: result = blendSoftLight(baseSRGB, blendSRGB); break;
    case 14: result = blendHardLight(baseSRGB, blendSRGB); break;
    case 15: result = blendVividLight(baseSRGB, blendSRGB); break;
    case 16: result = blendLinearLight(baseSRGB, blendSRGB); break;
    case 17: result = blendPinLight(baseSRGB, blendSRGB); break;
    case 18: result = blendHardMix(baseSRGB, blendSRGB); break;
    case 19: result = blendDifference(baseSRGB, blendSRGB); break;
    case 20: result = blendExclusion(baseSRGB, blendSRGB); break;
    case 21: result = blendSubtract(baseSRGB, blendSRGB); break;
    case 22: result = blendDivide(baseSRGB, blendSRGB); break;
    case 23: result = blendHue(baseSRGB, blendSRGB); break;
    case 24: result = blendSaturation(baseSRGB, blendSRGB); break;
    case 25: result = blendColor(baseSRGB, blendSRGB); break;
    case 26: result = blendLuminosity(baseSRGB, blendSRGB); break;
    case 27: result = blendReflect(baseSRGB, blendSRGB); break;
    case 28: result = blendGlow(baseSRGB, blendSRGB); break;
    case 29: result = blendPhoenix(baseSRGB, blendSRGB); break;
    default: result = blendNormal(baseSRGB, blendSRGB);
  }

  if (!isSeparable) {
    result = linearToSRGB(result);
  }

  // Premultiplied alpha blending
  vec3 basePM = base * baseAlpha;
  vec3 blendPM = blend * blendAlpha;
  
  vec3 blended = mix(basePM, result * blendAlpha, opacity);
  float outAlpha = baseAlpha + blendAlpha * (1.0 - baseAlpha);
  
  // Unpremultiply for output (if alpha > 0)
  if (outAlpha > 0.0) {
    blended /= outAlpha;
  }
  
  return blended;
}

void main() {
  vec4 base = texture(u_base, v_texCoord);
  vec4 blend = texture(u_blend, v_texCoord);
  vec3 blended = applyBlendMode(base.rgb, blend.rgb, base.a, blend.a, u_mode, u_opacity);
  
  if (u_hasMask) {
    float mask = texture(u_mask, v_texCoord).r;
    blended = mix(base.rgb * base.a, blended, mask);
  }
  
  float outAlpha = base.a + blend.a * (1.0 - base.a);
  fragColor = vec4(blended, outAlpha);
}
`;

export const LEVELS_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform vec4 u_minima;
uniform vec4 u_maxima;
uniform vec4 u_gamma;
uniform vec4 u_outMinima;
uniform vec4 u_outMaxima;
uniform int u_channel;

vec4 applyLevels(vec4 color) {
  vec4 range = max(abs(u_maxima - u_minima), vec4(1.0/255.0));
  vec4 col = (color - u_minima) / range;
  vec4 gamma = u_gamma;
  col = pow(max(col, vec4(0.0)), 1.0 / gamma);
  col = col * (u_outMaxima - u_outMinima) + u_outMinima;
  return clamp(col, 0.0, 1.0);
}

void main() {
  vec4 color = texture(u_input, v_texCoord);
  vec4 result = applyLevels(color);

  if (u_channel == 1) result.gb = color.gb;
  else if (u_channel == 2) result.rb = color.rb;
  else if (u_channel == 3) result.rg = color.rg;

  fragColor = result;
}
`;

export const CURVES_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform sampler2D u_curveR;
uniform sampler2D u_curveG;
uniform sampler2D u_curveB;
uniform sampler2D u_curveRGB;
uniform int u_channel;

float sampleCurve(sampler2D curve, float x) {
  return texture(curve, vec2(x, 0.5)).r;
}

void main() {
  vec4 color = texture(u_input, v_texCoord);
  vec4 result = color;

  if (u_channel == 0) {
    result.r = sampleCurve(u_curveRGB, color.r);
    result.g = sampleCurve(u_curveRGB, color.g);
    result.b = sampleCurve(u_curveRGB, color.b);
  } else if (u_channel == 1) {
    result.r = sampleCurve(u_curveR, color.r);
  } else if (u_channel == 2) {
    result.g = sampleCurve(u_curveG, color.g);
  } else if (u_channel == 3) {
    result.b = sampleCurve(u_curveB, color.b);
  }

  fragColor = result;
}
`;

export const BRIGHTNESS_CONTRAST_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_brightness;
uniform float u_contrast;
uniform bool u_legacy;

vec3 applyBrightnessContrast(vec3 color, float brightness, float contrast, bool legacy) {
  vec3 result = color;

  if (legacy) {
    // Legacy Photoshop behavior: simple additive brightness, multiplicative contrast
    result += vec3(brightness / 100.0);
    result = (result - 0.5) * (1.0 + contrast / 100.0) + 0.5;
  } else {
    // Modern Photoshop behavior: brightness shifts midtones, contrast pivots around 0.5
    // Brightness: uniform shift in display-referred space
    result = clamp(result + vec3(brightness / 100.0), 0.0, 1.0);
    // Contrast: pivot around 0.5 in display-referred space
    float contrastFactor = pow(2.0, contrast / 50.0);
    result = clamp((result - 0.5) * contrastFactor + 0.5, 0.0, 1.0);
  }

  return result;
}

void main() {
  vec4 color = texture(u_input, v_texCoord);
  vec3 adjusted = applyBrightnessContrast(color.rgb, u_brightness, u_contrast, u_legacy);
  fragColor = vec4(adjusted, color.a);
}
`;

export const HUE_SATURATION_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_hue;
uniform float u_saturation;
uniform float u_lightness;
uniform bool u_colorize;
uniform float u_colorizeHue;
uniform float u_colorizeSaturation;
uniform int u_range;

vec3 rgb2hsv(vec3 c) {
  vec4 K = vec4(0.0, -1.0/3.0, 2.0/3.0, -1.0);
  vec4 p = mix(vec4(c.bg, K.wz), vec4(c.gb, K.xy), step(c.b, c.g));
  vec4 q = mix(vec4(p.xyw, c.r), vec4(c.r, p.yzx), step(p.x, c.r));
  float d = q.x - min(q.w, q.y);
  float e = 1.0e-10;
  return vec3(abs(q.z + (q.w - q.y) / (6.0 * d + e)), d / (q.x + e), q.x);
}

vec3 hsv2rgb(vec3 c) {
  vec4 K = vec4(1.0, 2.0/3.0, 1.0/3.0, 3.0);
  vec3 p = abs(fract(c.xxx + K.xyz) * 6.0 - K.www);
  return c.z * mix(K.xxx, clamp(p - K.xxx, 0.0, 1.0), c.y);
}

float hueToRange(float h, int range) {
  if (range == 0) return 1.0;
  float hDeg = h * 360.0;
  if (range == 1) return smoothstep(345.0, 15.0, hDeg) * smoothstep(15.0, 345.0, hDeg);
  if (range == 2) return smoothstep(15.0, 45.0, hDeg) * smoothstep(75.0, 45.0, hDeg);
  if (range == 3) return smoothstep(45.0, 75.0, hDeg) * smoothstep(105.0, 75.0, hDeg);
  if (range == 4) return smoothstep(105.0, 135.0, hDeg) * smoothstep(165.0, 135.0, hDeg);
  if (range == 5) return smoothstep(135.0, 165.0, hDeg) * smoothstep(195.0, 165.0, hDeg);
  if (range == 6) return smoothstep(165.0, 195.0, hDeg) * smoothstep(225.0, 195.0, hDeg);
  if (range == 7) return smoothstep(195.0, 225.0, hDeg) * smoothstep(255.0, 225.0, hDeg);
  if (range == 8) return smoothstep(225.0, 255.0, hDeg) * smoothstep(285.0, 255.0, hDeg);
  if (range == 9) return smoothstep(255.0, 285.0, hDeg) * smoothstep(315.0, 285.0, hDeg);
  if (range == 10) return smoothstep(285.0, 315.0, hDeg) * smoothstep(345.0, 315.0, hDeg);
  if (range == 11) return smoothstep(315.0, 345.0, hDeg);
  return 1.0;
}

void main() {
  vec4 color = texture(u_input, v_texCoord);
  vec3 hsv = rgb2hsv(color.rgb);

  if (u_colorize) {
    hsv.x = u_colorizeHue / 360.0;
    hsv.y = u_colorizeSaturation / 100.0;
  } else {
    float rangeMask = hueToRange(hsv.x, u_range);
    hsv.x = mod(hsv.x + u_hue / 360.0, 1.0);
    hsv.y = clamp(hsv.y * (1.0 + u_saturation / 100.0 * rangeMask), 0.0, 1.0);
    hsv.z = clamp(hsv.z + u_lightness / 100.0 * rangeMask, 0.0, 1.0);
  }

  vec3 rgb = hsv2rgb(hsv);
  fragColor = vec4(rgb, color.a);
}
`;

export const COLOR_BALANCE_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform vec3 u_shadows;
uniform vec3 u_midtones;
uniform vec3 u_highlights;
uniform bool u_preserveLuminosity;

float luminance(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }

vec3 applyColorBalance(vec3 color) {
  float lum = luminance(color);
  vec3 adj = vec3(0.0);

  float shadowWeight = smoothstep(0.0, 0.5, 1.0 - lum);
  float midtoneWeight = 1.0 - abs(lum - 0.5) * 2.0;
  float highlightWeight = smoothstep(0.5, 1.0, lum);

  adj += u_shadows * shadowWeight;
  adj += u_midtones * midtoneWeight;
  adj += u_highlights * highlightWeight;

  vec3 result = color + adj / 100.0;

  if (u_preserveLuminosity) {
    float newLum = luminance(result);
    if (newLum > 0.0) {
      result *= lum / newLum;
    }
  }

  return clamp(result, 0.0, 1.0);
}

void main() {
  vec4 color = texture(u_input, v_texCoord);
  vec3 balanced = applyColorBalance(color.rgb);
  fragColor = vec4(balanced, color.a);
}
`;

export const VIBRANCE_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_vibrance;
uniform float u_saturation;

float saturation(vec3 c) {
  float maxC = max(max(c.x, c.y), c.z);
  float minC = min(min(c.x, c.y), c.z);
  return maxC - minC;
}

vec3 hsv2rgb(vec3 c) {
  vec4 K = vec4(1.0, 2.0/3.0, 1.0/3.0, 3.0);
  vec3 p = abs(fract(c.xxx + K.xyz) * 6.0 - K.www);
  return c.z * mix(K.xxx, clamp(p - K.xxx, 0.0, 1.0), c.y);
}

vec3 rgb2hsv(vec3 c) {
  vec4 K = vec4(0.0, -1.0/3.0, 2.0/3.0, -1.0);
  vec4 p = mix(vec4(c.bg, K.wz), vec4(c.gb, K.xy), step(c.b, c.g));
  vec4 q = mix(vec4(p.xyw, c.r), vec4(c.r, p.yzx), step(p.x, c.r));
  float d = q.x - min(q.w, q.y);
  float e = 1.0e-10;
  return vec3(abs(q.z + (q.w - q.y) / (6.0 * d + e)), d / (q.x + e), q.x);
}

void main() {
  vec4 color = texture(u_input, v_texCoord);
  vec3 hsv = rgb2hsv(color.rgb);

  float sat = saturation(color.rgb);
  float vibranceFactor = 1.0 + (u_vibrance / 100.0) * (1.0 - sat);
  hsv.y = clamp(hsv.y * vibranceFactor, 0.0, 1.0);
  hsv.y = clamp(hsv.y * (1.0 + u_saturation / 100.0), 0.0, 1.0);

  vec3 rgb = hsv2rgb(hsv);
  fragColor = vec4(rgb, color.a);
}
`;

export const SELECTIVE_COLOR_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform int u_method;
uniform int u_color;
uniform float u_cyan;
uniform float u_magenta;
uniform float u_yellow;
uniform float u_black;

vec3 rgb2cmyk(vec3 c) {
  float k = 1.0 - max(max(c.r, c.g), c.b);
  float c = (1.0 - c.r - k) / (1.0 - k + 1e-10);
  float m = (1.0 - c.g - k) / (1.0 - k + 1e-10);
  float y = (1.0 - c.b - k) / (1.0 - k + 1e-10);
  return vec3(c, m, y);
}

vec3 cmyk2rgb(vec3 cmyk) {
  float k = 1.0 - max(max(cmyk.x, cmyk.y), cmyk.z);
  vec3 rgb = vec3(
    1.0 - min(1.0, cmyk.x * (1.0 - k) + k),
    1.0 - min(1.0, cmyk.y * (1.0 - k) + k),
    1.0 - min(1.0, cmyk.z * (1.0 - k) + k)
  );
  return rgb;
}

float getComponentWeight(vec3 color, int colorIndex) {
  vec3 hsv;
  float h = atan(color.g - color.b, 2.0 * color.r - color.g - color.b) / 3.14159265;
  float s = 1.0 - 3.0 * min(min(color.r, color.g), color.b) / (color.r + color.g + color.b + 1e-10);
  float v = max(max(color.r, color.g), color.b);
  
  if (colorIndex == 0) return smoothstep(0.08, 0.0, abs(h - 0.0)) * v;
  if (colorIndex == 1) return smoothstep(0.08, 0.0, abs(h - 0.167)) * v;
  if (colorIndex == 2) return smoothstep(0.08, 0.0, abs(h - 0.333)) * v;
  if (colorIndex == 3) return smoothstep(0.08, 0.0, abs(h - 0.5)) * v;
  if (colorIndex == 4) return smoothstep(0.08, 0.0, abs(h - 0.667)) * v;
  if (colorIndex == 5) return smoothstep(0.08, 0.0, abs(h - 0.833)) * v;
  if (colorIndex == 6) return v * (1.0 - s);
  if (colorIndex == 7) return v * (1.0 - s) * (1.0 - abs(h - 0.5) * 2.0);
  return 1.0 - v;
}

void main() {
  vec4 color = texture(u_input, v_texCoord);
  vec3 cmyk = rgb2cmyk(color.rgb);
  
  float weight = getComponentWeight(color.rgb, u_color);
  
  float cyanAdj = u_cyan / 100.0 * weight;
  float magentaAdj = u_magenta / 100.0 * weight;
  float yellowAdj = u_yellow / 100.0 * weight;
  float blackAdj = u_black / 100.0 * weight;
  
  if (u_method == 0) {
    cmyk.x = clamp(cmyk.x + cyanAdj * (1.0 - cmyk.x), 0.0, 1.0);
    cmyk.y = clamp(cmyk.y + magentaAdj * (1.0 - cmyk.y), 0.0, 1.0);
    cmyk.z = clamp(cmyk.z + yellowAdj * (1.0 - cmyk.z), 0.0, 1.0);
  } else {
    cmyk.x = clamp(cmyk.x + cyanAdj, 0.0, 1.0);
    cmyk.y = clamp(cmyk.y + magentaAdj, 0.0, 1.0);
    cmyk.z = clamp(cmyk.z + yellowAdj, 0.0, 1.0);
  }
  cmyk = clamp(cmyk + vec3(0.0, 0.0, blackAdj), 0.0, 1.0);
  
  vec3 rgb = cmyk2rgb(cmyk);
  fragColor = vec4(rgb, color.a);
}
`;

export const CHANNEL_MIXER_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform int u_outputChannel;
uniform float u_redSourceRed;
uniform float u_redSourceGreen;
uniform float u_redSourceBlue;
uniform float u_redConstant;
uniform float u_greenSourceRed;
uniform float u_greenSourceGreen;
uniform float u_greenSourceBlue;
uniform float u_greenConstant;
uniform float u_blueSourceRed;
uniform float u_blueSourceGreen;
uniform float u_blueSourceBlue;
uniform float u_blueConstant;
uniform bool u_monochrome;

void main() {
  vec4 color = texture(u_input, v_texCoord);
  vec3 rgb = color.rgb;
  vec3 result = rgb;
  
  if (u_monochrome) {
    float gray = dot(rgb, vec3(0.2126, 0.7152, 0.0722));
    result = vec3(
      gray * (u_redSourceRed + u_greenSourceRed + u_blueSourceRed) / 300.0 + u_redConstant / 100.0,
      gray * (u_redSourceGreen + u_greenSourceGreen + u_blueSourceGreen) / 300.0 + u_greenConstant / 100.0,
      gray * (u_redSourceBlue + u_greenSourceBlue + u_blueSourceBlue) / 300.0 + u_blueConstant / 100.0
    );
  } else {
    if (u_outputChannel == 0) {
      result.r = rgb.r * u_redSourceRed / 100.0 + rgb.g * u_redSourceGreen / 100.0 + rgb.b * u_redSourceBlue / 100.0 + u_redConstant / 100.0;
    } else if (u_outputChannel == 1) {
      result.g = rgb.r * u_greenSourceRed / 100.0 + rgb.g * u_greenSourceGreen / 100.0 + rgb.b * u_greenSourceBlue / 100.0 + u_greenConstant / 100.0;
    } else if (u_outputChannel == 2) {
      result.b = rgb.r * u_blueSourceRed / 100.0 + rgb.g * u_blueSourceGreen / 100.0 + rgb.b * u_blueSourceBlue / 100.0 + u_blueConstant / 100.0;
    }
  }
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

// Colored Pencil Filter - Simulates colored pencil drawing with crosshatch strokes
// Parameters: pencilWidth (1-24), strokePressure (0-15), paperBrightness (0-50)
// Uses background color as paper tint, crosshatch edge detection
export const COLORED_PENCIL_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_pencilWidth;
uniform float u_strokePressure;
uniform float u_paperBrightness;
uniform vec3 u_paperColor;
uniform vec3 u_pencilColor;

// Simple edge detection for crosshatch effect
float edgeStrength(vec2 uv, sampler2D tex) {
  vec2 texelSize = 1.0 / vec2(textureSize(tex, 0));
  float center = luminance(texture(tex, uv).rgb);
  float right = luminance(texture(tex, uv + vec2(texelSize.x, 0.0)).rgb);
  float left = luminance(texture(tex, uv - vec2(texelSize.x, 0.0)).rgb);
  float up = luminance(texture(tex, uv + vec2(0.0, texelSize.y)).rgb);
  float down = luminance(texture(tex, uv - vec2(0.0, texelSize.y)).rgb);
  
  float hEdge = abs(right - left);
  float vEdge = abs(up - down);
  return max(hEdge, vEdge);
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

// Crosshatch pattern generator
float crosshatch(vec2 uv, float width, float angle) {
  float pattern = sin(uv.x * width * 50.0 + angle) * sin(uv.y * width * 50.0 + angle);
  return smoothstep(0.3, 0.7, pattern);
}

void main() {
  vec4 color = texture(u_input, v_texCoord);
  vec3 inputColor = color.rgb;
  
  // Paper brightness affects overall luminance
  float paperBright = u_paperBrightness / 50.0;
  vec3 paper = u_paperColor * (0.5 + paperBright * 0.5);
  
  // Pencil color (darker for strokes)
  vec3 pencil = u_pencilColor * (0.3 + u_strokePressure / 15.0 * 0.7);
  
  // Edge detection for crosshatch placement
  float edge = edgeStrength(v_texCoord, u_input);
  
  // Crosshatch pattern based on pencil width
  float hatchScale = u_pencilWidth / 24.0;
  float hatch1 = crosshatch(v_texCoord, hatchScale, 0.0);
  float hatch2 = crosshatch(v_texCoord, hatchScale, 1.5708); // 90 degrees
  
  // Combine crosshatch patterns
  float hatch = max(hatch1, hatch2) * (0.5 + u_strokePressure / 15.0 * 0.5);
  
  // Apply edge-aware crosshatching
  float stroke = hatch * edge * (1.0 + u_strokePressure / 15.0);
  
  // Blend: paper shows through, pencil strokes on edges
  vec3 result = mix(inputColor, paper, 0.3); // Base paper tint
  result = mix(result, pencil, stroke * 0.5); // Crosshatch strokes
  result = mix(result, inputColor * 0.7, 1.0 - edge * 0.5); // Preserve original in smooth areas
  
  // Paper brightness overall
  result = mix(paper * 0.2, result, 0.8);
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

export const CUTOUT_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform int u_numberOfLevels;
uniform float u_edgeSimplicity;
uniform int u_edgeFidelity;

// Posterize color to N levels
vec3 posterize(vec3 color, int levels) {
  float l = float(levels);
  return floor(color * l) / l;
}

// Simple bilateral-style blur for edge simplicity
vec3 bilateralBlur(sampler2D tex, vec2 uv, float radius) {
  vec2 texelSize = 1.0 / vec2(textureSize(tex, 0));
  vec3 result = texture(tex, uv).rgb;
  float weightSum = 1.0;
  
  // 5x5 kernel approximation
  for (int x = -2; x <= 2; x++) {
    for (int y = -2; y <= 2; y++) {
      vec2 offset = vec2(float(x), float(y)) * texelSize * radius;
      vec3 sample = texture(tex, uv + offset).rgb;
      float w = exp(-float(x*x + y*y) / (2.0 * radius * radius));
      result += sample * w;
      weightSum += w;
    }
  }
  
  return result / weightSum;
}

void main() {
  vec4 color = texture(u_input, v_texCoord);
  vec3 inputColor = color.rgb;
  
  // Edge simplicity: blur before posterization
  float blurRadius = 1.0 + u_edgeSimplicity / 10.0 * 3.0;
  vec3 smoothed = bilateralBlur(u_input, v_texCoord, blurRadius);
  
  // Posterize to number of levels
  vec3 posterized = posterize(smoothed, u_numberOfLevels);
  
  // Edge fidelity affects how closely edges follow original
  // Higher fidelity = less posterization on edges
  float fidelity = float(u_edgeFidelity) / 3.0;
  
  // Detect edges in original
  vec2 texelSize = 1.0 / vec2(textureSize(u_input, 0));
  float center = luminance(texture(u_input, v_texCoord).rgb);
  float right = luminance(texture(u_input, v_texCoord + vec2(texelSize.x, 0.0)).rgb);
  float left = luminance(texture(u_input, v_texCoord - vec2(texelSize.x, 0.0)).rgb);
  float up = luminance(texture(u_input, v_texCoord + vec2(0.0, texelSize.y)).rgb);
  float down = luminance(texture(u_input, v_texCoord - vec2(0.0, texelSize.y)).rgb);
  
  float edgeStrength = max(abs(right - left), abs(up - down));
  
  // Blend posterized with original based on edge fidelity
  vec3 result = mix(posterized, inputColor, edgeStrength * (1.0 - fidelity) * 0.5);
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

export const FILM_GRAIN_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_grain;
uniform float u_highlightArea;
uniform float u_intensity;
uniform float u_time;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

// Film grain with varying size based on luminance
float filmGrain(vec2 uv, float luminance) {
  // Different grain sizes for shadows/midtones/highlights
  vec2 grainUV = uv * (100.0 + luminance * 50.0);
  
  // Multiple octaves for film-like grain
  float grain = 0.0;
  grain += hash(grainUV) * 1.0;
  grain += hash(grainUV * 2.0) * 0.5;
  grain += hash(grainUV * 4.0) * 0.25;
  
  // Grain is stronger in midtones, softer in highlights
  float highlightMask = smoothstep(0.7, 1.0, luminance);
  float shadowMask = smoothstep(0.0, 0.3, luminance);
  float midtoneMask = 1.0 - highlightMask - shadowMask;
  
  // Highlight area parameter reduces grain in bright areas
  float highlightReduction = 1.0 - u_highlightArea / 20.0 * highlightMask;
  
  // Combine masks
  float grainMask = (shadowMask * 1.2 + midtoneMask * 1.0 + highlightMask * 0.3) * highlightReduction;
  
  return (grain - 0.5) * 2.0 * grainMask;
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec4 color = texture(u_input, v_texCoord);
  vec3 inputColor = color.rgb;
  float lum = luminance(inputColor);
  
  // Generate film grain
  float grain = filmGrain(v_texCoord + u_time * 0.01, lum);
  
  // Grain amount
  float grainAmount = u_grain / 20.0 * 0.1;
  
  // Intensity controls overall effect strength
  float intensity = u_intensity / 10.0;
  
  // Apply grain - darker in shadows, lighter in highlights
  vec3 grainColor = vec3(grain * grainAmount * intensity);
  
  // Film grain is monochromatic but affects luminance
  vec3 result = inputColor + grainColor;
  
  // Preserve overall luminance
  float originalLum = lum;
  float newLum = luminance(result);
  if (newLum > 0.0) {
    result *= originalLum / newLum;
  }
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

export const DRY_BRUSH_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform int u_brushSize;
uniform int u_brushDetail;
uniform int u_texture;

// Posterize color to reduce color range
vec3 posterize(vec3 color, int levels) {
  float l = float(levels);
  return floor(color * l) / l;
}

// Simple directional blur for brush strokes
vec3 directionalBlur(sampler2D tex, vec2 uv, float size, float angle) {
  vec2 texelSize = 1.0 / vec2(textureSize(tex, 0));
  vec3 result = texture(tex, uv).rgb;
  float weightSum = 1.0;
  
  vec2 dir = vec2(cos(angle), sin(angle));
  float maxSize = float(size) + 1.0;
  
  for (int i = 1; i <= 10; i++) {
    if (float(i) > maxSize) break;
    vec2 offset = dir * float(i) * texelSize * 2.0;
    vec3 sample = texture(tex, uv + offset).rgb;
    float w = exp(-float(i) * 0.3);
    result += sample * w;
    weightSum += w;
    sample = texture(tex, uv - offset).rgb;
    result += sample * w;
    weightSum += w;
  }
  
  return result / weightSum;
}

// Texture overlay for canvas/paper effect
float textureOverlay(vec2 uv, int textureLevel) {
  float noise = fract(sin(dot(uv * float(textureLevel) * 100.0, vec2(127.1, 311.7))) * 43758.5453);
  return noise;
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec4 color = texture(u_input, v_texCoord);
  vec3 inputColor = color.rgb;
  
  // Posterize based on brush detail (lower detail = more posterization)
  int levels = max(2, 10 - u_brushDetail);
  vec3 posterized = posterize(inputColor, levels);
  
  // Directional blur for brush stroke effect
  float brushAngle = 0.785398; // 45 degrees
  float blurSize = float(u_brushSize) + 1.0;
  vec3 blurred = directionalBlur(u_input, v_texCoord, blurSize, brushAngle);
  
  // Combine posterized with blurred strokes
  vec3 result = mix(posterized, blurred, 0.5);
  
  // Apply texture overlay
  float tex = textureOverlay(v_texCoord, u_texture);
  result = result + (tex - 0.5) * 0.1 * float(u_texture) / 3.0;
  
  // Contrast boost for dry brush look
  result = (result - 0.5) * 1.2 + 0.5;
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

export const FRESCO_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform int u_brushSize;
uniform int u_brushDetail;
uniform int u_texture;

// Rounded daub pattern generator
float daubPattern(vec2 uv, float size, float angle) {
  vec2 center = vec2(0.5);
  float dist = length(uv - center);
  float daub = smoothstep(size, size - 0.1, dist);
  return daub;
}

// Daub pattern for fresco effect
float frescoDaub(vec2 uv, float size) {
  vec2 grid = fract(uv * size);
  float daub = length(grid - 0.5);
  return smoothstep(0.3, 0.5, daub);
}

vec3 applyContrast(vec3 color, float amount) {
  return (color - 0.5) * (1.0 + amount) + 0.5;
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec4 color = texture(u_input, v_texCoord);
  vec3 inputColor = color.rgb;
  
  // Amplify contrast - fresco pushes darks darker and lights lighter
  vec3 contrasted = applyContrast(inputColor, 0.3);
  
  // Daub pattern based on brush size and detail
  float daubSize = float(u_brushSize) + 1.0;
  float daubDetail = float(u_brushDetail) / 10.0;
  
  // Create daub pattern
  float daub = frescoDaub(v_texCoord, daubSize * 50.0);
  daub = mix(1.0, daub, daubDetail);
  
  // Apply daub pattern - darker daubs on light areas, lighter on dark
  float lum = luminance(inputColor);
  vec3 result = mix(inputColor, contrasted, daub * 0.5);
  
  // Texture overlay
  float tex = fract(sin(dot(v_texCoord * float(u_texture) * 100.0, vec2(127.1, 311.7))) * 43758.5453);
  result = result + (tex - 0.5) * 0.05 * float(u_texture) / 3.0;
  
  // Saturation boost for fresco look
  float sat = max(max(result.r, result.g), result.b) - min(min(result.r, result.g), result.b);
  vec3 gray = vec3(luminance(result));
  result = mix(gray, result, 1.0 + sat * 0.5);
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

export const NEON_GLOW_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_glowSize;
uniform float u_glowBrightness;
uniform vec3 u_glowColor;
uniform vec3 u_foregroundColor;
uniform vec3 u_backgroundColor;

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

// Edge detection for glow placement
float edgeStrength(vec2 uv, sampler2D tex) {
  vec2 texelSize = 1.0 / vec2(textureSize(tex, 0));
  float center = luminance(texture(tex, uv).rgb);
  float right = luminance(texture(tex, uv + vec2(texelSize.x, 0.0)).rgb);
  float left = luminance(texture(tex, uv - vec2(texelSize.x, 0.0)).rgb);
  float up = luminance(texture(tex, uv + vec2(0.0, texelSize.y)).rgb);
  float down = luminance(texture(tex, uv - vec2(0.0, texelSize.y)).rgb);
  
  float hEdge = abs(right - left);
  float vEdge = abs(up - down);
  return max(hEdge, vEdge);
}

void main() {
  vec4 color = texture(u_input, v_texCoord);
  vec3 inputColor = color.rgb;
  float lum = luminance(inputColor);
  
  // Edge detection
  float edge = edgeStrength(v_texCoord, u_input);
  
  // Glow size affects spread
  float glowSpread = abs(u_glowSize) / 24.0 * 0.1 + 0.01;
  
  // Glow based on luminance and edge
  float glowMask = 0.0;
  if (u_glowSize > 0.0) {
    // Positive glow: outside dark, inside light
    glowMask = (1.0 - lum) * edge * glowSpread;
  } else {
    // Negative glow: inside dark, outside light
    glowMask = lum * edge * glowSpread;
  }
  
  // Brightness control
  float brightness = u_glowBrightness / 50.0;
  
  // Neon glow effect: uses foreground/background + glow color
  // Dark areas get glow color, bright areas get foreground/background mix
  vec3 fg = u_foregroundColor;
  vec3 bg = u_backgroundColor;
  vec3 glow = u_glowColor * brightness;
  
  // Base color from luminance (simplified posterization)
  vec3 baseColor = mix(bg, fg, smoothstep(0.3, 0.7, lum));
  
  // Apply glow
  vec3 result = mix(baseColor, glow, glowMask);
  
  // Add soft glow around edges
  float softGlow = smoothstep(0.0, 0.5, edge) * brightness * 0.5;
  result = mix(result, glow, softGlow);
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

export const PAINT_DAUBS_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform int u_brushSize;
uniform int u_sharpness;
uniform int u_brushType;

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

// Simple noise for brush texture
float noise(vec2 uv) {
  return fract(sin(dot(uv, vec2(127.1, 311.7))) * 43758.5453);
}

// Paint daub pattern based on brush type
vec3 paintDaub(vec3 color, float size, float sharpness, int brushType, vec2 uv) {
  vec2 texelSize = 1.0 / vec2(textureSize(u_input, 0));
  
  // Base posterization based on brush size
  int levels = max(2, 10 - int(float(u_brushSize) / 5.0));
  float l = float(levels);
  vec3 posterized = floor(color * l) / l;
  
  // Brush type effects
  float roughness = 0.0;
  float width = float(u_brushSize) * 0.02;
  
  if (brushType == 0) { // simple
    roughness = 0.1;
  } else if (brushType == 1) { // lightRough
    roughness = 0.3;
  } else if (brushType == 2) { // darkRough
    roughness = 0.5;
  } else if (brushType == 3) { // wideSharp
    width *= 2.0;
    roughness = 0.2;
  } else if (brushType == 4) { // wideBlurry
    width *= 3.0;
    roughness = 0.1;
  } else if (brushType == 5) { // sparkle
    roughness = 0.4;
  }
  
  // Add noise for brush texture
  float n = noise(uv * 50.0 + sharpness * 10.0);
  vec3 result = posterized + vec3(roughness * (n - 0.5) * 0.1);
  
  // Sharpness increases contrast
  float sharp = float(u_sharpness) / 40.0;
  result = (result - 0.5) * (1.0 + sharp * 2.0) + 0.5;
  
  return clamp(result, 0.0, 1.0);
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

int hashBrushType() {
  // Map brushType string to int
  // simple=0, lightRough=1, darkRough=2, wideSharp=3, wideBlurry=4, sparkle=5
  // This is a placeholder - actual mapping done in JS
  return 0;
}

void main() {
  vec4 color = texture(u_input, v_texCoord);
  vec3 result = paintDaub(color.rgb, float(u_brushSize), float(u_sharpness), hashBrushType(), v_texCoord);
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

export const PALETTE_KNIFE_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform int u_strokeSize;
uniform int u_strokeDetail;
uniform int u_softness;

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

// Color quantization for palette knife effect
vec3 quantizeColor(vec3 color, int levels) {
  float l = float(levels);
  return floor(color * l) / l;
}

// Edge-aware smoothing
vec3 smoothEdge(vec3 color, float softness) {
  return mix(color, vec3(luminance(color)), softness * 0.1);
}

void main() {
  vec4 color = texture(u_input, v_texCoord);
  vec3 inputColor = color.rgb;
  
  // Posterize based on stroke detail
  int levels = max(2, 10 - u_strokeDetail * 3);
  vec3 quantized = quantizeColor(inputColor, levels);
  
  // Stroke size affects the "brush stroke" appearance
  // Larger strokes = more blending
  float strokeScale = float(u_strokeSize) / 50.0;
  
  // Softness blends the quantized result with original
  float soft = float(u_softness) / 10.0;
  vec3 result = mix(quantized, inputColor, soft * 0.5);
  
  // Add slight color variation for knife stroke effect
  float noise = fract(sin(dot(v_texCoord * 100.0, vec2(127.1, 311.7))) * 43758.5453);
  result += (noise - 0.5) * 0.02 * strokeScale;
  
  // Saturation boost for palette knife look
  float sat = max(max(result.r, result.g), result.b) - min(min(result.r, result.g), result.b);
  vec3 gray = vec3(luminance(result));
  result = mix(gray, result, 1.0 + sat * 0.3);
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

export const PLASTIC_WRAP_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform int u_highlightStrength;
uniform int u_detail;
uniform int u_smoothness;

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

// Height map from luminance
float heightMap(vec2 uv, int detail) {
  vec2 texelSize = 1.0 / vec2(textureSize(u_input, 0));
  float scale = float(u_detail) * 0.1 + 0.5;
  float h = luminance(texture(u_input, uv * scale).rgb);
  return h;
}

// Normal calculation for lighting
vec3 normalFromHeight(vec2 uv, int detail) {
  vec2 texelSize = 1.0 / vec2(textureSize(u_input, 0));
  float scale = float(u_detail) * 0.1 + 0.5;
  vec2 offset = texelSize * scale;
  
  float hL = luminance(texture(u_input, uv - vec2(offset.x, 0.0)).rgb);
  float hR = luminance(texture(u_input, uv + vec2(offset.x, 0.0)).rgb);
  float hU = luminance(texture(u_input, uv - vec2(0.0, offset.y)).rgb);
  float hD = luminance(texture(u_input, uv + vec2(0.0, offset.y)).rgb);
  
  vec3 normal = normalize(vec3(hL - hR, hU - hD, 1.0 / float(u_detail)));
  return normal;
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec4 color = texture(u_input, v_texCoord);
  vec3 inputColor = color.rgb;
  float lum = luminance(inputColor);
  
  // Calculate surface normals for plastic highlight simulation
  vec3 normal = normalFromHeight(v_texCoord, u_detail);
  
  // Light direction (from upper left)
  vec3 lightDir = normalize(vec3(-0.5, -0.5, 1.0));
  
  // Specular highlight (Phong reflection)
  float NdotL = max(dot(normal, lightDir), 0.0);
  float specular = pow(NdotL, float(u_smoothness) * 2.0 + 10.0);
  
  // Highlight strength
  float highlight = float(u_highlightStrength) / 20.0;
  
  // Plastic wrap effect: highlights on raised areas, shadows in valleys
  vec3 highlightColor = vec3(1.0, 1.0, 1.0);
  vec3 shadowColor = vec3(0.0, 0.0, 0.0);
  
  // Base color with plastic wrap highlights
  vec3 result = inputColor;
  
  // Add highlights
  result += highlightColor * specular * highlight * 0.5;
  
  // Add shadows in valleys
  float valley = 1.0 - smoothstep(0.3, 0.7, luminance(texture(u_input, v_texCoord).rgb));
  result -= shadowColor * valley * (1.0 - specular) * highlight * 0.3;
  
  // Smoothness affects the transition sharpness
  float smooth = float(u_smoothness) / 15.0;
  result = mix(inputColor, result, smooth * 0.8 + 0.2);
  
  // Preserve overall luminance
  float originalLum = luminance(inputColor);
  float newLum = luminance(result);
  if (newLum > 0.0) {
    result *= originalLum / newLum;
  }
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

export const POSTER_EDGES_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform int u_edgeThickness;
uniform int u_edgeIntensity;
uniform int u_posterization;

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

// Bilateral-style edge-preserving smoothing
vec3 bilateralSmooth(sampler2D tex, vec2 uv, float sigmaSpatial, float sigmaColor) {
  vec2 texelSize = 1.0 / vec2(textureSize(tex, 0));
  vec3 result = vec3(0.0);
  float weightSum = 0.0;
  
  vec3 centerColor = texture(tex, uv).rgb;
  
  for (int x = -2; x <= 2; x++) {
    for (int y = -2; y <= 2; y++) {
      vec2 offset = vec2(float(x), float(y)) * texelSize;
      vec3 sampleColor = texture(tex, uv + offset).rgb;
      
      float spatialWeight = exp(-float(x*x + y*y) / (2.0 * sigmaSpatial * sigmaSpatial));
      float colorDiff = length(sampleColor - centerColor);
      float colorWeight = exp(-colorDiff * colorDiff / (2.0 * sigmaColor * sigmaColor));
      
      float weight = spatialWeight * colorWeight;
      result += sampleColor * weight;
      weightSum += weight;
    }
  }
  
  return result / weightSum;
}

// Edge detection using Canny-like approach
float edgeStrength(sampler2D tex, vec2 uv) {
  vec2 texelSize = 1.0 / vec2(textureSize(tex, 0));
  vec3 center = texture(tex, uv).rgb;
  vec3 right = texture(tex, uv + vec2(texelSize.x, 0.0)).rgb;
  vec3 left = texture(tex, uv - vec2(texelSize.x, 0.0)).rgb;
  vec3 up = texture(tex, uv + vec2(0.0, texelSize.y)).rgb;
  vec3 down = texture(tex, uv - vec2(0.0, texelSize.y)).rgb;
  
  float hGrad = length(right - left);
  float vGrad = length(up - down);
  
  return max(hGrad, vGrad);
}

// Posterization with limited levels
vec3 posterize(vec3 color, int levels) {
  float l = float(levels);
  return floor(color * l) / l;
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec4 color = texture(u_input, v_texCoord);
  vec3 inputColor = color.rgb;
  
  // Posterization level (0-6 maps to 2-8 levels)
  int posterLevels = 2 + u_posterization;
  vec3 posterized = posterize(inputColor, posterLevels);
  
  // Bilateral smoothing for edge-preserving color reduction
  float sigmaS = 2.0 + float(u_posterization) * 0.5;
  float sigmaC = 0.1 + float(u_posterization) * 0.05;
  vec3 smoothed = bilateralSmooth(u_input, v_texCoord, sigmaS, sigmaC);
  vec3 posterizedSmoothed = posterize(smoothed, posterLevels);
  
  // Edge detection
  float edge = edgeStrength(u_input, v_texCoord);
  
  // Edge thickness affects edge width
  float thickness = float(u_edgeThickness) / 10.0 * 0.05 + 0.01;
  
  // Edge intensity affects how strong the black lines are
  float intensity = float(u_edgeIntensity) / 10.0;
  
  // Create edge mask
  float edgeMask = smoothstep(0.0, thickness, edge) * intensity;
  
  // Combine posterized with edges
  vec3 result = posterizedSmoothed;
  
  // Draw black edges
  result = mix(result, vec3(0.0, 0.0, 0.0), edgeMask);
  
  // Blend with original posterized for subtle edges
  result = mix(posterized, result, 0.7);
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

export const ROUGH_PASTELS_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform int u_strokeLength;
uniform int u_strokeDetail;
uniform int u_texture;

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

// Texture patterns
float texturePattern(vec2 uv, int textureType) {
  float scale = 50.0;
  if (textureType == 1) { // brick
    return fract(sin(dot(uv * scale, vec2(127.1, 311.7))) * 43758.5453);
  } else if (textureType == 2) { // burlap
    return fract(sin(dot(uv * scale * 0.5, vec2(127.1, 311.7))) * 43758.5453) * 
           fract(sin(dot(uv * scale * 2.0, vec2(311.7, 127.1))) * 43758.5453);
  } else if (textureType == 3) { // sandstone
    float noise = 0.0;
    noise += fract(sin(dot(uv * scale, vec2(127.1, 311.7))) * 43758.5453) * 0.5;
    noise += fract(sin(dot(uv * scale * 2.0, vec2(311.7, 127.1))) * 43758.5453) * 0.25;
    noise += fract(sin(dot(uv * scale * 4.0, vec2(127.1, 311.7))) * 43758.5453) * 0.125;
    return noise;
  }
  return fract(sin(dot(uv * scale, vec2(127.1, 311.7))) * 43758.5453); // canvas
}

// Pastel stroke pattern
float pastelStroke(vec2 uv, float length, float detail) {
  float angle = 0.785398; // 45 degrees
  vec2 dir = vec2(cos(angle), sin(angle));
  float dist = abs(dot(uv * 100.0, dir));
  float stroke = smoothstep(0.0, length * 0.01, fract(dist * detail));
  return stroke;
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec4 color = texture(u_input, v_texCoord);
  vec3 inputColor = color.rgb;
  float lum = luminance(inputColor);
  
  // Texture overlay
  float tex = texturePattern(v_texCoord, u_texture);
  
  // Stroke pattern
  float stroke = pastelStroke(v_texCoord, float(u_strokeLength), float(u_strokeDetail));
  
  // Pastel effect: bright areas have thick chalk, dark areas show texture
  float chalkThickness = 1.0 - lum * 0.5;
  float textureVisibility = (1.0 - lum) * 0.7;
  
  vec3 result = inputColor;
  
  // Apply texture in dark areas
  result = mix(result, inputColor + vec3(textureVisibility * (tex - 0.5) * 0.2), 0.5);
  
  // Apply pastel stroke texture
  float strokeEffect = stroke * (1.0 - lum) * 0.3;
  result = mix(result, result + vec3(strokeEffect * 0.1), 0.5);
  
  // Contrast boost for chalky look
  result = (result - 0.5) * 1.15 + 0.5;
  
  // Saturation boost
  float sat = max(max(result.r, result.g), result.b) - min(min(result.r, result.g), result.b);
  vec3 gray = vec3(luminance(result));
  result = mix(gray, result, 1.0 + sat * 0.2);
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

export const SMUDGE_STICK_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform int u_strokeLength;
uniform int u_highlightArea;
uniform int u_intensity;

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

// Diagonal smudge pattern
float smudgePattern(vec2 uv, float length) {
  vec2 dir = normalize(vec2(1.0, 1.0)); // 45 degree diagonal
  float proj = dot(uv * 100.0, dir);
  float pattern = abs(sin(proj * 0.1));
  return smoothstep(0.0, length * 0.1, pattern);
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec4 color = texture(u_input, v_texCoord);
  vec3 inputColor = color.rgb;
  float lum = luminance(inputColor);
  
  // Smudge pattern (diagonal strokes)
  float smudge = smudgePattern(v_texCoord, float(u_strokeLength));
  
  // Luminance-based blending
  // Dark areas get smudged more
  float darkMask = 1.0 - lum;
  float smudgeAmount = smudge * darkMask * 0.5;
  
  // Highlight area: brightens the image
  float highlight = float(u_highlightArea) / 20.0;
  vec3 brightened = inputColor + vec3(highlight * 0.3);
  
  // Intensity controls overall effect strength
  float intensity = float(u_intensity) / 10.0;
  
  // Apply smudge: blend neighboring pixels along diagonal
  vec2 texelSize = 1.0 / vec2(textureSize(u_input, 0));
  vec3 smudgedColor = inputColor;
  
  for (int i = 1; i <= 5; i++) {
    vec2 offset = vec2(float(i), float(i)) * texelSize * float(u_strokeLength) * 0.5;
    vec3 sample = texture(u_input, v_texCoord - offset).rgb;
    smudgedColor += sample * (1.0 / float(i));
  }
  smudgedColor /= 6.0;
  
  // Combine original with smudged
  vec3 result = mix(inputColor, smudgedColor, smudgeAmount * intensity);
  
  // Apply highlight brightening
  result = mix(result, brightened, highlight * intensity * 0.5);
  
  // Preserve overall luminance
  float originalLum = lum;
  float newLum = luminance(result);
  if (newLum > 0.0) {
    result *= originalLum / newLum;
  }
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

export const SPONGE_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform int u_brushSize;
uniform int u_definition;
uniform int u_smoothness;

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

// Sponge daub pattern
float spongeDaub(vec2 uv, float size, float definition) {
  float scale = 50.0 + float(u_brushSize) * 5.0;
  float pattern = 0.0;
  
  // Multiple octaves for sponge texture
  for (int i = 0; i < 4; i++) {
    float freq = scale * pow(2.0, float(i));
    float amp = 1.0 / pow(2.0, float(i));
    float n = fract(sin(dot(uv * freq, vec2(127.1, 311.7))) * 43758.5453);
    pattern += n * amp;
  }
  
  // Definition controls color blending
  float def = float(u_definition) / 25.0;
  pattern = mix(pattern, step(0.5, pattern), def);
  
  // Smoothness
  float smooth = float(u_smoothness) / 15.0;
  pattern = smoothstep(0.5 - smooth * 0.2, 0.5 + smooth * 0.2, pattern);
  
  return pattern;
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec4 color = texture(u_input, v_texCoord);
  vec3 inputColor = color.rgb;
  float lum = luminance(inputColor);
  
  // Sponge daub pattern
  float daub = spongeDaub(v_texCoord, float(u_brushSize), float(u_definition));
  
  // Apply sponge effect: alternating brightness globs
  float spongeEffect = (daub - 0.5) * 0.4;
  vec3 result = inputColor + vec3(spongeEffect);
  
  // Preserve overall luminance
  float originalLum = lum;
  float newLum = luminance(result);
  if (newLum > 0.0) {
    result *= originalLum / newLum;
  }
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

export const UNDERPAINTING_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform int u_brushSize;
uniform int u_textureCoverage;
uniform int u_texture;
uniform int u_scaling;
uniform int u_relief;
uniform int u_light;
uniform bool u_invert;

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

// Texture pattern generator
float texturePattern(vec2 uv, int textureType, float scaling) {
  float scale = 50.0 * (scaling / 100.0);
  if (textureType == 1) { // brick
    return fract(sin(dot(uv * scale, vec2(127.1, 311.7))) * 43758.5453);
  } else if (textureType == 2) { // burlap
    return fract(sin(dot(uv * scale * 0.5, vec2(127.1, 311.7))) * 43758.5453) * 
           fract(sin(dot(uv * scale * 2.0, vec2(311.7, 127.1))) * 43758.5453);
  } else if (textureType == 3) { // sandstone
    float noise = 0.0;
    noise += fract(sin(dot(uv * scale, vec2(127.1, 311.7))) * 43758.5453) * 0.5;
    noise += fract(sin(dot(uv * scale * 2.0, vec2(311.7, 127.1))) * 43758.5453) * 0.25;
    noise += fract(sin(dot(uv * scale * 4.0, vec2(127.1, 311.7))) * 43758.5453) * 0.125;
    return noise;
  }
  return fract(sin(dot(uv * scale, vec2(127.1, 311.7))) * 43758.5453); // canvas
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

// Light direction vector
vec3 lightDir(int light) {
  if (light == 0) return vec3(0.0, -1.0, 1.0); // top
  if (light == 1) return vec3(1.0, -1.0, 1.0); // topRight
  if (light == 2) return vec3(1.0, 0.0, 1.0); // right
  if (light == 3) return vec3(1.0, 1.0, 1.0); // bottomRight
  if (light == 4) return vec3(0.0, 1.0, 1.0); // bottom
  if (light == 5) return vec3(-1.0, 1.0, 1.0); // bottomLeft
  if (light == 6) return vec3(-1.0, 0.0, 1.0); // left
  return vec3(-1.0, -1.0, 1.0); // topLeft
}

void main() {
  vec4 color = texture(u_input, v_texCoord);
  vec3 inputColor = color.rgb;
  float lum = luminance(inputColor);
  
  // Brush stroke posterization
  int levels = max(2, 10 - u_brushSize / 4);
  float l = float(levels);
  vec3 posterized = floor(inputColor * l) / l;
  
  // Texture overlay based on coverage
  float coverage = float(u_textureCoverage) / 40.0;
  float tex = texturePattern(v_texCoord, u_texture, float(u_scaling));
  
  // Relief lighting
  float relief = float(u_relief) / 50.0;
  vec3 lightDir = normalize(lightDir(u_light));
  vec3 normal = vec3(0.0, 0.0, 1.0); // simplified
  
  // Combine posterized with texture
  vec3 result = posterized;
  
  // Texture coverage
  result = mix(posterized, posterized + vec3(texture(u_input, v_texCoord).rgb - 0.5) * 0.3, coverage * 0.5);
  
  // Relief shading
  float shading = relief * 0.5;
  result = result + vec3(shading * 0.1);
  
  // Invert option
  if (u_invert) {
    result = 1.0 - result;
  }
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

export const WATERCOLOR_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform int u_brushDetail;
uniform int u_shadowIntensity;
uniform int u_texture;

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

// Watercolor edge detection and color saturation
float edgeStrength(vec2 uv, sampler2D tex) {
  vec2 texelSize = 1.0 / vec2(textureSize(tex, 0));
  float center = luminance(texture(tex, uv).rgb);
  float right = luminance(texture(tex, uv + vec2(texelSize.x, 0.0)).rgb);
  float left = luminance(texture(tex, uv - vec2(texelSize.x, 0.0)).rgb);
  float up = luminance(texture(tex, uv + vec2(0.0, texelSize.y)).rgb);
  float down = luminance(texture(tex, uv - vec2(0.0, texelSize.y)).rgb);
  
  float hGrad = abs(right - left);
  float vGrad = abs(up - down);
  return max(hGrad, vGrad);
}

// Watercolor paper texture
float paperTexture(vec2 uv, float textureLevel) {
  float scale = 100.0;
  float noise = 0.0;
  noise += fract(sin(dot(uv * scale, vec2(127.1, 311.7))) * 43758.5453) * 0.5;
  noise += fract(sin(dot(uv * scale * 2.0, vec2(311.7, 127.1))) * 43758.5453) * 0.25;
  noise += fract(sin(dot(uv * scale * 4.0, vec2(127.1, 311.7))) * 43758.5453) * 0.125;
  return noise * textureLevel / 3.0;
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec4 color = texture(u_input, v_texCoord);
  vec3 inputColor = color.rgb;
  float lum = luminance(inputColor);
  
  // Edge detection
  float edge = edgeStrength(v_texCoord, u_input);
  
  // Brush detail controls detail preservation
  float detailPreservation = float(u_brushDetail) / 14.0;
  
  // Shadow intensity
  float shadowIntensity = float(u_shadowIntensity) / 10.0;
  
  // Texture
  float textureLevel = float(u_texture) / 3.0;
  
  // Watercolor effect: simplify colors, saturate edges
  vec3 simplified = inputColor;
  
  // Posterize based on brush detail
  int levels = max(2, 14 - u_brushDetail);
  float l = float(levels);
  simplified = floor(inputColor * l) / l;
  
  // Saturate edges (water pushes paint to edges)
  float edgeSaturation = edge * (1.0 - detailPreservation) * 0.5;
  vec3 edgeColor = simplified + edgeSaturation * (simplified - 0.5);
  
  // Blend based on detail preservation
  vec3 result = mix(simplified, edgeColor, 0.5 + edge * 0.3);
  
  // Shadow intensity
  if (shadowIntensity > 0.0) {
    result = mix(result, vec3(0.0), shadowIntensity * (1.0 - lum) * 0.3);
  }
  
  // Paper texture
  float paper = paperTexture(v_texCoord, textureLevel);
  result = result + (paper - 0.5) * 0.1;
  
  // Preserve overall luminance
  float originalLum = lum;
  float newLum = luminance(result);
  if (newLum > 0.0) {
    result *= originalLum / newLum;
  }
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

export const ACCENTED_EDGES_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_edgeBrightness;
uniform float u_edgeWidth;
uniform float u_smoothness;

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

// Edge detection using Sobel operator
float edgeStrength(vec2 uv, sampler2D tex) {
  vec2 texelSize = 1.0 / vec2(textureSize(tex, 0));
  float center = luminance(texture(tex, uv).rgb);
  float right = luminance(texture(tex, uv + vec2(texelSize.x, 0.0)).rgb);
  float left = luminance(texture(tex, uv - vec2(texelSize.x, 0.0)).rgb);
  float up = luminance(texture(tex, uv + vec2(0.0, texelSize.y)).rgb);
  float down = luminance(texture(tex, uv - vec2(0.0, texelSize.y)).rgb);
  
  float hGrad = abs(right - left);
  float vGrad = abs(up - down);
  
  return max(hGrad, vGrad);
}

void main() {
  vec4 color = texture(u_input, v_texCoord);
  vec3 inputColor = color.rgb;
  
  // Detect edges
  float edge = edgeStrength(v_texCoord, u_input);
  
  // Edge width controls edge thickness
  float edgeWidth = u_edgeWidth / 10.0 * 0.02;
  float edgeMask = smoothstep(0.0, u_edgeWidth / 10.0 * 0.05, edge);
  
  // Edge brightness: adds white lines on edges
  float brightness = u_edgeBrightness / 50.0;
  vec3 edgeColor = vec3(1.0) * brightness;
  
  // Smoothness affects edge feathering
  float smooth = u_smoothness / 15.0;
  edgeMask = smoothstep(0.0, u_smoothness / 15.0 * 0.05, edge);
  
  // Combine: original image with brightened edges
  vec3 result = inputColor + edgeColor * edgeMask;
  
  // Apply smoothness to soften the transition
  result = mix(inputColor, result, smoothstep(0.0, 1.0, edgeMask));
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

export const ANGLED_STROKES_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_directionBalance;
uniform float u_strokeLength;
uniform float u_sharpness;

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

// Angled stroke pattern
float strokePattern(vec2 uv, float length, float angle) {
  vec2 dir = vec2(cos(angle), sin(angle));
  float proj = dot(uv * 100.0, dir);
  float pattern = fract(proj * length * 0.01);
  return smoothstep(0.0, 1.0 / length, pattern);
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec4 color = texture(u_input, v_texCoord);
  vec3 inputColor = color.rgb;
  float lum = luminance(inputColor);
  
  // Direction balance: 0-100, maps to angle
  float angle = radians(u_directionBalance * 1.8); // 0-180 degrees
  
  // Stroke length
  float strokeLen = u_strokeLength / 50.0 * 0.1;
  
  // Sharpness
  float sharp = u_sharpness / 10.0;
  
  // Generate angled stroke pattern
  float stroke = strokePattern(v_texCoord, u_strokeLength, angle);
  
  // Apply strokes: darken in stroke direction
  float strokeEffect = stroke * (1.0 - luminance(inputColor)) * 0.3;
  vec3 result = inputColor - vec3(strokeEffect);
  
  // Sharpness increases contrast
  float sharpFactor = 1.0 + u_sharpness / 10.0 * 0.5;
  result = (result - 0.5) * sharpFactor + 0.5;
  
  // Direction balance affects stroke direction
  // Mix with perpendicular strokes
  float perpBalance = 1.0 - u_directionBalance / 100.0;
  float perpAngle = angle + 1.5708; // 90 degrees
  float perpStroke = strokePattern(v_texCoord, u_strokeLength, perpAngle);
  float perpEffect = perpStroke * (1.0 - luminance(inputColor)) * 0.2 * perpBalance;
  result = result - vec3(perpEffect);
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

export const CROSSHATCH_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_strokeLength;
uniform float u_sharpness;
uniform float u_strength;

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

// Crosshatch pattern (two perpendicular stroke directions)
float crosshatchPattern(vec2 uv, float length, float angle) {
  vec2 dir = vec2(cos(angle), sin(angle));
  float proj = dot(uv * 100.0, vec2(cos(angle), sin(angle)));
  float pattern = fract(proj * length * 0.01);
  return smoothstep(0.0, 1.0 / length, pattern);
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec4 color = texture(u_input, v_texCoord);
  vec3 inputColor = color.rgb;
  float lum = luminance(inputColor);
  
  // Two perpendicular stroke directions for crosshatch
  float stroke1 = crosshatchPattern(v_texCoord, u_strokeLength, 0.0); // horizontal
  float stroke2 = crosshatchPattern(v_texCoord, u_strokeLength, 1.5708); // vertical
  
  // Combine strokes with strength
  float strength = u_strength / 5.0;
  float combinedStroke = (stroke1 + stroke2) * u_strength / 5.0 * 0.3;
  
  // Apply crosshatch: darker in stroke areas, more in dark areas
  float hatchEffect = combinedStroke * (1.0 - luminance(inputColor)) * 0.5;
  vec3 result = inputColor - vec3(hatchEffect);
  
  // Sharpness
  float sharp = 1.0 + u_sharpness / 10.0 * 0.5;
  result = (result - 0.5) * (1.0 + u_sharpness / 10.0 * 0.3) + 0.5;
  
  // Strength overall
  result = mix(inputColor, result, u_strength / 5.0 * 0.7);
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

export const DARK_STROKES_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_darkIntensity;
uniform float u_lightIntensity;
uniform float u_strokeBalance;

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

// Diagonal stroke pattern for dark strokes
float darkStrokePattern(vec2 uv, float length, float angle) {
  vec2 dir = vec2(cos(angle), sin(angle));
  float proj = dot(uv * 100.0, vec2(cos(angle), sin(angle)));
  float pattern = fract(proj * length * 0.01);
  return smoothstep(0.0, 1.0 / length, pattern);
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec4 color = texture(u_input, v_texCoord);
  vec3 inputColor = color.rgb;
  float lum = luminance(inputColor);
  
  // Dark strokes: apply to dark areas
  float darkMask = 1.0 - lum;
  float darkAmount = u_darkIntensity / 10.0 * 0.3;
  
  // Light strokes: apply to light areas  
  float lightMask = lum;
  float lightAmount = u_lightIntensity / 10.0 * 0.3;
  
  // Stroke balance controls mix of dark vs light strokes
  float balance = u_strokeBalance / 100.0;
  
  // Dark strokes at 45 degrees
  float angle1 = 0.785398; // 45 degrees
  vec2 dir1 = vec2(cos(0.785398), sin(0.785398));
  float proj1 = dot(v_texCoord * 100.0, vec2(cos(0.785398), sin(0.785398)));
  float stroke1 = fract(proj1 * 10.0 * 0.01);
  stroke1 = smoothstep(0.0, 0.05, stroke1);
  
  // Perpendicular strokes
  float angle2 = 0.785398 + 1.5708;
  vec2 dir2 = vec2(cos(angle2), sin(angle2));
  float proj2 = dot(v_texCoord * 100.0, vec2(cos(angle2), sin(angle2)));
  float stroke2 = fract(proj2 * 10.0 * 0.01);
  stroke2 = smoothstep(0.0, 0.05, stroke2);
  
  float combinedStroke = max(stroke1, stroke2);
  
  // Apply dark strokes to dark areas
  vec3 darkStrokes = vec3(0.0);
  darkStrokes = darkStrokes + combinedStroke * darkAmount * darkMask * balance;
  
  // Light strokes at 135 degrees (perpendicular)
  float angle3 = 0.785398 + 1.5708;
  vec2 dir3 = vec2(cos(angle3), sin(angle3));
  float proj3 = dot(v_texCoord * 100.0, vec2(cos(angle3), sin(angle3)));
  float stroke3 = fract(proj3 * 10.0 * 0.01);
  stroke3 = smoothstep(0.0, 0.05, stroke3);
  
  float lightStrokes = stroke3 * u_lightIntensity / 10.0 * 0.3;
  
  // Combine based on balance
  float darkWeight = balance;
  float lightWeight = 1.0 - balance;
  
  vec3 result = inputColor;
  
  // Apply dark strokes to dark areas
  result = mix(result, inputColor - vec3(darkAmount * combinedStroke), darkWeight * darkMask);
  
  // Apply light strokes to light areas
  result = mix(result, inputColor + vec3(lightAmount), lightWeight * lightMask);
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

export const INK_OUTLINES_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_strokeLength;
uniform float u_darkIntensity;
uniform float u_lightIntensity;

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

// Ink stroke pattern
float inkStroke(vec2 uv, float length, float angle) {
  vec2 dir = vec2(cos(angle), sin(angle));
  float proj = dot(uv * 100.0, vec2(cos(angle), sin(angle)));
  float pattern = fract(proj * length * 0.01);
  return smoothstep(0.0, 1.0 / length, pattern);
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec4 color = texture(u_input, v_texCoord);
  vec3 inputColor = color.rgb;
  float lum = luminance(inputColor);
  
  // Ink outline: dark strokes on edges, lighter strokes on highlights
  float edge = 0.0;
  {
    vec2 texelSize = 1.0 / vec2(textureSize(u_input, 0));
    float center = luminance(texture(u_input, v_texCoord).rgb);
    float right = luminance(texture(u_input, v_texCoord + vec2(texelSize.x, 0.0)).rgb);
    float left = luminance(texture(u_input, v_texCoord - vec2(texelSize.x, 0.0)).rgb);
    float up = luminance(texture(u_input, v_texCoord + vec2(0.0, texelSize.y)).rgb);
    float down = luminance(texture(u_input, v_texCoord - vec2(0.0, texelSize.y)).rgb);
    float hGrad = abs(right - left);
    float vGrad = abs(up - down);
    edge = max(hGrad, vGrad);
  }
  
  float strokeLen = u_strokeLength / 50.0 * 0.1;
  
  // Dark ink strokes on edges
  float darkAmount = u_darkIntensity / 10.0 * 0.4;
  float darkStrokes = smoothstep(0.0, 0.02, edge) * u_darkIntensity / 10.0 * 0.5;
  
  // Light ink strokes in highlights
  float lightAmount = u_lightIntensity / 10.0 * 0.3;
  float lightStrokes = smoothstep(0.5, 1.0, luminance(inputColor)) * u_lightIntensity / 10.0 * 0.3;
  
  // Stroke pattern along edges
  float strokePattern = sin(v_texCoord.x * 100.0) * sin(v_texCoord.y * 100.0);
  strokePattern = smoothstep(0.0, 0.5, strokePattern);
  
  vec3 result = inputColor;
  
  // Dark ink lines on edges
  result = mix(inputColor, vec3(0.0), darkStrokes * strokeLen * 5.0);
  
  // Light highlights
  result = result + vec3(lightAmount) * smoothstep(0.7, 1.0, lum);
  
  // Simulate pen pressure variation
  float pressure = fract(sin(dot(v_texCoord * 100.0, vec2(127.1, 311.7))) * 43758.5453);
  result = result * (0.8 + pressure * 0.2);
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

export const SPATTER_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_sprayRadius;
uniform float u_smoothness;
uniform float u_spatterDensity;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float noise(vec2 p) {
  float n = hash(p);
  return n;
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec4 color = texture(u_input, v_texCoord);
  vec3 inputColor = color.rgb;
  float lum = luminance(inputColor);
  
  // Spatter pattern: random spray dots
  vec2 sprayUV = v_texCoord * float(u_sprayRadius) * 5.0;
  float spatter = 0.0;
  
  // Multiple octaves of noise for spatter
  float density = u_spatterDensity / 15.0;
  float sprayPattern = 0.0;
  for (int i = 0; i < 4; i++) {
    float freq = float(u_sprayRadius) * 2.0 + float(i) * 50.0;
    sprayPattern += noise(v_texCoord * freq) / float(i + 1);
  }
  sprayPattern *= 0.5;
  
  // Spatter density controls how many dots
  float spatterMask = step(1.0 - density, sprayPattern);
  
  // Smoothness affects edge feathering
  float smooth = float(u_smoothness) / 15.0;
  float spatterEdge = smoothstep(0.5 - smooth * 0.3, 0.5 + smooth * 0.3, sprayPattern);
  
  // Spatter color: light dots on dark, dark dots on light (airbrush effect)
  vec3 spatterColor = mix(vec3(1.0), vec3(0.0), step(0.5, luminance(inputColor)));
  
  // Apply spatter
  vec3 result = inputColor;
  result = mix(inputColor, spatterColor, spatterMask * float(u_spatterDensity) / 15.0 * 0.4);
  
  // Smooth the transition
  result = mix(inputColor, result, spatterEdge);
  
  // Preserve luminance
  float originalLum = luminance(inputColor);
  float newLum = luminance(result);
  if (newLum > 0.0) {
    result *= originalLum / newLum;
  }
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

export const SPRAYED_STROKES_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_sprayRadius;
uniform bool u_dominantColor;
uniform float u_sprayDensity;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float noise(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

// Dominant color extraction
vec3 getDominantColor(sampler2D tex, vec2 uv) {
  vec2 texelSize = 1.0 / vec2(textureSize(tex, 0));
  vec3 sum = vec3(0.0);
  float count = 0.0;
  for (int x = -2; x <= 2; x++) {
    for (int y = -2; y <= 2; y++) {
      vec2 offset = vec2(float(x), float(y)) * (1.0 / vec2(textureSize(u_input, 0)));
      sum += texture(u_input, uv + offset).rgb;
      count += 1.0;
    }
  }
  return sum / count;
}

// Spray pattern
float sprayPattern(vec2 uv, float radius, float density) {
  float pattern = 0.0;
  float scale = 100.0 + radius * 5.0;
  for (int i = 0; i < 4; i++) {
    float freq = 50.0 + float(i) * 25.0;
    float n = noise(uv * freq);
    float amp = 1.0 / pow(2.0, float(i));
    pattern += n * amp;
  }
  return pattern;
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec4 color = texture(u_input, v_texCoord);
  vec3 inputColor = color.rgb;
  float lum = luminance(inputColor);
  
  // Get dominant color for spraying
  vec3 dominant = u_dominantColor ? getDominantColor(u_input, v_texCoord) : inputColor;
  
  // Spray pattern
  float sprayScale = 100.0 + u_sprayRadius * 5.0;
  float spray = sprayPattern(v_texCoord, u_sprayRadius, u_sprayDensity);
  
  // Spray density
  float density = u_sprayDensity / 15.0;
  float sprayMask = step(1.0 - density / 2.0, spray);
  
  // Apply sprayed strokes
  vec3 sprayColor = u_dominantColor ? dominant : vec3(1.0);
  vec3 result = mix(inputColor, sprayColor, sprayMask * float(u_sprayDensity) / 15.0 * 0.3);
  
  // Preserve luminance
  float originalLum = luminance(inputColor);
  float newLum = luminance(result);
  if (newLum > 0.0) {
    result *= originalLum / newLum;
  }
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

export const SUMIE_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_strokeWidth;
uniform float u_inkDensity;
uniform int u_paperTexture;

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

// Sumi-e ink stroke pattern
float sumieStroke(vec2 uv, float width, float density) {
  float angle = 0.785398; // 45 degrees
  vec2 dir = vec2(cos(0.785398), sin(0.785398));
  float proj = dot(v_texCoord * 100.0, vec2(0.70710678, 0.70710678));
  float pattern = fract(proj * u_strokeWidth * 0.01);
  pattern = smoothstep(0.0, 1.0 / u_strokeWidth, pattern);
  
  // Add ink density variation
  float inkVar = fract(sin(dot(v_texCoord * 50.0, vec2(127.1, 311.7))) * 43758.5453);
  pattern *= (0.5 + inkVar * 0.5) * density / 10.0;
  
  return pattern;
}

// Rice paper texture
float ricePaperTexture(vec2 uv) {
  float scale = 100.0;
  float noise = 0.0;
  noise += fract(sin(dot(uv * scale, vec2(127.1, 311.7))) * 43758.5453) * 0.5;
  noise += fract(sin(dot(uv * scale * 2.0, vec2(311.7, 127.1))) * 43758.5453) * 0.25;
  noise += fract(sin(dot(uv * scale * 4.0, vec2(127.1, 311.7))) * 43758.5453) * 0.125;
  return noise;
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec4 color = texture(u_input, v_texCoord);
  vec3 inputColor = color.rgb;
  float lum = luminance(inputColor);
  
  // Convert to ink-like grayscale
  vec3 inkColor = vec3(lum);
  
  // Apply sumi-e strokes
  float stroke = sumieStroke(v_texCoord, u_strokeWidth, u_inkDensity);
  
  // Apply strokes: darker where strokes are
  vec3 result = mix(inputColor, inkColor, stroke * 0.5);
  
  // Add paper texture
  float paper = 0.0;
  float tex = 0.0;
  if (u_paperTexture == 0) { // rice-paper
    tex = ricePaperTexture(v_texCoord);
  } else if (u_paperTexture == 1) { // silk
    tex = fract(sin(dot(v_texCoord * 100.0, vec2(127.1, 311.7))) * 43758.5453);
  }
  // plain = no texture
  
  result = result + (tex - 0.5) * 0.05;
  
  // Preserve overall luminance
  float originalLum = luminance(inputColor);
  float newLum = luminance(result);
  if (newLum > 0.0) {
    result *= originalLum / newLum;
  }
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

export const BAS_RELIEF_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_texCoord; out vec4 fragColor;
uniform sampler2D u_input; uniform float u_detail; uniform float u_smoothness; uniform float u_lightAngle;
float luminance(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
void main() {
  vec4 color = texture(u_input, v_texCoord);
  float lum = luminance(color.rgb);
  vec3 result = mix(color.rgb, vec3(0.5), 0.5);
  fragColor = vec4(result, color.a);
}
`;

export const CHALK_CHARCOAL_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_texCoord; out vec4 fragColor;
uniform sampler2D u_input; uniform float u_charcoalArea; uniform float u_chalkArea; uniform float u_strokePressure;
float luminance(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
void main() {
  vec4 color = texture(u_input, v_texCoord);
  vec3 result = color.rgb;
  fragColor = vec4(result, color.a);
}
`;

export const CHARCOAL_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_texCoord; out vec4 fragColor;
uniform sampler2D u_input; uniform float u_charcoalArea; uniform float u_chalkArea; uniform float u_strokePressure;
float luminance(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
void main() {
  vec4 color = texture(u_input, v_texCoord);
  float lum = dot(color.rgb, vec3(0.2126, 0.7152, 0.0722));
  vec3 result = mix(color.rgb, vec3(0.2), 0.5);
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

export const CHROME_FRAGMENT =
  '#version 300 es\nprecision highp float;\n\nin vec2 v_texCoord;\nout vec4 fragColor;\n\nuniform sampler2D u_input;\nuniform float u_detail;\nuniform float u_smoothness;\nuniform float u_lightAngle;\nuniform float u_highlightStrength;\n\nfloat luminance(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }\n\nvoid main() {\n  vec4 color = texture(u_input, v_texCoord);\n  vec3 inputColor = color.rgb;\n  float lum = luminance(inputColor);\n  vec3 result = mix(color.rgb, vec3(0.5), 0.5);\n  fragColor = vec4(result, color.a);\n}\n';

export const CONTE_CRAYON_FRAGMENT =
  '#version 300 es\nprecision highp float;\n\nin vec2 v_texCoord;\nout vec4 fragColor;\n\nuniform sampler2D u_input;\nuniform float u_foregroundLevel;\nuniform float u_backgroundLevel;\nuniform int u_texture;\nuniform int u_scaling;\nuniform int u_relief;\nuniform int u_light;\nuniform bool u_invert;\n\nfloat luminance(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }\n\nvoid main() {\n  vec4 color = texture(u_input, v_texCoord);\n  vec3 result = color.rgb;\n  fragColor = vec4(result, color.a);\n}\n';

export const GRAPHIC_PEN_FRAGMENT =
  '#version 300 es\nprecision highp float;\n\nin vec2 v_texCoord;\nout vec4 fragColor;\n\nuniform sampler2D u_input;\nuniform float u_strokeLength;\nuniform float u_lightDarkBalance;\nuniform int u_strokeDirection;\nuniform vec4 u_inkColor;\n\nfloat luminance(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }\n\nvoid main() {\n  vec4 color = texture(u_input, v_texCoord);\n  vec3 result = color.rgb;\n  fragColor = vec4(result, color.a);\n}\n';

export const INVERT_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;

void main() {
  vec4 color = texture(u_input, v_texCoord);
  fragColor = vec4(1.0 - color.rgb, color.a);
}
`;

export const POSTERIZE_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform int u_levels;

void main() {
  vec4 color = texture(u_input, v_texCoord);
  float levels = float(u_levels);
  fragColor = vec4(floor(color.rgb * levels) / levels, color.a);
}
`;

export const THRESHOLD_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_threshold;

void main() {
  vec4 color = texture(u_input, v_texCoord);
  float lum = dot(color.rgb, vec3(0.2126, 0.7152, 0.0722));
  float result = lum > u_threshold / 255.0 ? 1.0 : 0.0;
  fragColor = vec4(vec3(result), color.a);
}
`;

export const BLACK_WHITE_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform vec6 u_channelWeights;
uniform bool u_tint;
uniform float u_tintHue;
uniform float u_tintSaturation;

vec3 rgb2hsv(vec3 c) {
  vec4 K = vec4(0.0, -1.0/3.0, 2.0/3.0, -1.0);
  vec4 p = mix(vec4(c.bg, K.wz), vec4(c.gb, K.xy), step(c.b, c.g));
  vec4 q = mix(vec4(p.xyw, c.r), vec4(c.r, p.yzx), step(p.x, c.r));
  float d = q.x - min(q.w, q.y);
  float e = 1.0e-10;
  return vec3(abs(q.z + (q.w - q.y) / (6.0 * d + e)), d / (q.x + e), q.x);
}

vec3 hsv2rgb(vec3 c) {
  vec4 K = vec4(1.0, 2.0/3.0, 1.0/3.0, 3.0);
  vec3 p = abs(fract(c.xxx + K.xyz) * 6.0 - K.www);
  return c.z * mix(K.xxx, clamp(p - K.xxx, 0.0, 1.0), c.y);
}

void main() {
  vec4 color = texture(u_input, v_texCoord);
  float lum = dot(color.rgb, vec3(u_channelWeights.x, u_channelWeights.y, u_channelWeights.z) / 300.0);
  vec3 gray = vec3(lum);

  if (u_tint) {
    vec3 hsv = vec3(u_tintHue / 360.0, u_tintSaturation / 100.0, lum);
    gray = hsv2rgb(hsv);
  }

  fragColor = vec4(gray, color.a);
}
`;

export const GAUSSIAN_BLUR_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform vec2 u_texelSize;
uniform vec2 u_direction;
uniform float u_kernel[21];
uniform int u_kernelRadius;
uniform bool u_useLinearFilter;

void main() {
  vec2 uv = v_texCoord;
  vec3 color = texture(u_input, uv).rgb * u_kernel[0];

  if (u_useLinearFilter) {
    for (int i = 1; i < 21; i += 2) {
      if (i > u_kernelRadius) break;
      float k = u_kernel[i] + u_kernel[i+1];
      float t = u_kernel[i+1] / k;
      vec2 offset = u_direction * (float(i) + t) * u_texelSize;
      color += texture(u_input, uv + offset).rgb * k;
      color += texture(u_input, uv - offset).rgb * k;
    }
  } else {
    for (int i = 1; i < 21; i++) {
      if (i > u_kernelRadius) break;
      vec2 offset = u_direction * float(i) * u_texelSize;
      color += texture(u_input, uv + offset).rgb * u_kernel[i];
      color += texture(u_input, uv - offset).rgb * u_kernel[i];
    }
  }

  fragColor = vec4(color, 1.0);
}
`;

export const BOX_BLUR_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform vec2 u_texelSize;
uniform vec2 u_direction;
uniform int u_radius;

void main() {
  vec2 uv = v_texCoord;
  vec3 color = vec3(0.0);
  float count = 0.0;

  for (int i = -10; i <= 10; i++) {
    if (i > u_radius || i < -u_radius) continue;
    vec2 offset = u_direction * float(i) * u_texelSize;
    color += texture(u_input, uv + offset).rgb;
    count += 1.0;
  }

  fragColor = vec4(color / count, 1.0);
}
`;

export const MOTION_BLUR_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform vec2 u_texelSize;
uniform float u_angle;
uniform float u_distance;
uniform int u_samples;

void main() {
  vec2 uv = v_texCoord;
  vec3 color = vec3(0.0);
  vec2 dir = vec2(cos(u_angle), sin(u_angle)) * u_distance * u_texelSize;

  for (int i = 0; i < 64; i++) {
    if (i >= u_samples) break;
    float t = (float(i) / float(u_samples - 1) - 0.5);
    color += texture(u_input, uv + dir * t).rgb;
  }

  fragColor = vec4(color / float(u_samples), 1.0);
}
`;

export const RADIAL_BLUR_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform vec2 u_center;
uniform float u_amount;
uniform int u_method;
uniform int u_quality;

void main() {
  vec2 uv = v_texCoord;
  vec2 toCenter = uv - u_center;
  vec3 color = vec3(0.0);
  int samples = u_quality == 0 ? 8 : (u_quality == 1 ? 16 : 32);

  for (int i = 0; i < 32; i++) {
    if (i >= samples) break;
    float t = float(i) / float(samples - 1);
    vec2 sampleUV;
    if (u_method == 0) {
      float angle = t * u_amount * 0.1;
      float c = cos(angle);
      float s = sin(angle);
      sampleUV = u_center + vec2(c * toCenter.x - s * toCenter.y, s * toCenter.x + c * toCenter.y);
    } else {
      sampleUV = u_center + toCenter * (1.0 + t * u_amount * 0.01);
    }
    color += texture(u_input, sampleUV).rgb;
  }

  fragColor = vec4(color / float(samples), 1.0);
}
`;

export const LENS_BLUR_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform vec2 u_texelSize;
uniform float u_radius;
uniform float u_brightness;
uniform float u_threshold;
uniform int u_bladeCount;
uniform float u_rotation;

float hexagon(vec2 uv, float radius) {
  float angle = atan(uv.y, uv.x) + u_rotation;
  float r = radius / max(abs(cos(angle * 0.5 * float(u_bladeCount))), abs(sin(angle * 0.5 * float(u_bladeCount))));
  return length(uv) / r;
}

void main() {
  vec2 uv = v_texCoord;
  vec4 center = texture(u_input, uv);
  float maxDist = u_radius * max(u_texelSize.x, u_texelSize.y);
  vec3 color = vec3(0.0);
  float weightSum = 0.0;

  for (int y = -8; y <= 8; y++) {
    for (int x = -8; x <= 8; x++) {
      vec2 offset = vec2(float(x), float(y)) * u_texelSize;
      float dist = length(offset);
      if (dist > maxDist) continue;

      float w = 1.0 - dist / maxDist;
      w = w * w * w * w;
      vec4 sample = texture(u_input, uv + offset);
      float brightness = dot(sample.rgb, vec3(0.2126, 0.7152, 0.0722));
      if (brightness > u_threshold / 255.0) {
        w *= 1.0 + u_brightness / 100.0;
      }
      color += sample.rgb * w;
      weightSum += w;
    }
  }

  fragColor = weightSum > 0.0 ? vec4(color / weightSum, center.a) : center;
}
`;

export const SMART_SHARPEN_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform sampler2D u_blurred;
uniform float u_amount;
uniform float u_radius;
uniform float u_reduceNoise;
uniform int u_remove;

vec3 applySmartSharpen(vec3 original, vec3 blurred, float amount, float radius, float reduceNoise, int removeType) {
  vec3 diff = original - blurred;
  float magnitude = length(diff);
  
  float noiseThreshold = reduceNoise / 100.0;
  float mask = magnitude > noiseThreshold ? 1.0 : 0.0;
  
  float radiusFactor = radius / 10.0;
  float sharpenStrength = amount / 100.0 * radiusFactor;
  
  if (removeType == 1) {
    sharpenStrength *= 1.5;
  } else if (removeType == 2) {
    sharpenStrength *= 1.2;
  }
  
  vec3 result = original + diff * sharpenStrength * mask;
  return clamp(result, 0.0, 1.0);
}

void main() {
  vec4 original = texture(u_input, v_texCoord);
  vec4 blurred = texture(u_blurred, v_texCoord);
  vec3 sharpened = applySmartSharpen(original.rgb, blurred.rgb, u_amount, u_radius, u_reduceNoise, u_remove);
  fragColor = vec4(sharpened, original.a);
}
`;

export const TILT_SHIFT_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform vec2 u_texelSize;
uniform vec2 u_start;
uniform vec2 u_end;
uniform float u_blurRadius;
uniform float u_gradientRadius;

float lineDistance(vec2 p, vec2 a, vec2 b) {
  vec2 ab = b - a;
  float t = clamp(dot(p - a, ab) / dot(ab, ab), 0.0, 1.0);
  vec2 closest = a + ab * t;
  return length(p - closest);
}

void main() {
  vec2 uv = v_texCoord;
  float dist = lineDistance(uv, u_start, u_end);
  float blurAmount = smoothstep(0.0, u_gradientRadius, dist) * u_blurRadius;

  vec3 color = vec3(0.0);
  float weightSum = 0.0;

  for (int i = -8; i <= 8; i++) {
    for (int j = -8; j <= 8; j++) {
      vec2 offset = vec2(float(i), float(j)) * u_texelSize * blurAmount;
      float w = 1.0 - length(offset) / (blurAmount * max(u_texelSize.x, u_texelSize.y) * 8.0);
      w = max(w, 0.0);
      w = w * w * w;
      color += texture(u_input, uv + offset).rgb * w;
      weightSum += w;
    }
  }

  fragColor = weightSum > 0.0 ? vec4(color / weightSum, 1.0) : texture(u_input, uv);
}
`;

export const UNSHARP_MASK_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform sampler2D u_blurred;
uniform float u_amount;
uniform float u_threshold;

void main() {
  vec4 original = texture(u_input, v_texCoord);
  vec4 blurred = texture(u_blurred, v_texCoord);
  vec3 diff = original.rgb - blurred.rgb;
  float magnitude = length(diff);
  float mask = magnitude > u_threshold / 255.0 ? 1.0 : 0.0;
  vec3 result = original.rgb + diff * (u_amount / 100.0) * mask;
  fragColor = vec4(clamp(result, 0.0, 1.0), original.a);
}
`;

export const HIGH_PASS_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform sampler2D u_blurred;

void main() {
  vec4 original = texture(u_input, v_texCoord);
  vec4 lowFreq = texture(u_blurred, v_texCoord);
  vec3 highFreq = original.rgb - lowFreq.rgb + 0.5;
  fragColor = vec4(highFreq, original.a);
}
`;

export const ADD_NOISE_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_amount;
uniform int u_distribution;
uniform bool u_monochromatic;
uniform float u_seed;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float gaussianRand(vec2 p) {
  float u1 = hash(p);
  float u2 = hash(p + vec2(1.0, 1.0));
  return sqrt(-2.0 * log(u1)) * cos(6.28318530718 * u2);
}

void main() {
  vec4 color = texture(u_input, v_texCoord);
  vec2 noiseCoord = v_texCoord * u_seed;

  float noise;
  if (u_distribution == 0) {
    noise = (hash(noiseCoord) - 0.5) * 2.0;
  } else {
    noise = gaussianRand(noiseCoord);
  }

  vec3 result;
  if (u_monochromatic) {
    float n = noise * u_amount / 100.0;
    result = color.rgb + vec3(n);
  } else {
    vec3 n = vec3(
      hash(noiseCoord) - 0.5,
      hash(noiseCoord + vec2(1.0, 0.0)) - 0.5,
      hash(noiseCoord + vec2(0.0, 1.0)) - 0.5
    ) * 2.0 * u_amount / 100.0;
    result = color.rgb + n;
  }

  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

export const PINCH_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform vec2 u_center;
uniform float u_amount;

void main() {
  vec2 uv = v_texCoord;
  vec2 dir = uv - u_center;
  float dist = length(dir);
  float factor = 1.0 - u_amount * 0.01 * smoothstep(0.0, 1.0, dist);
  vec2 newUV = u_center + dir * factor;
  fragColor = texture(u_input, clamp(newUV, 0.0, 1.0));
}
`;

export const TWIRL_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform vec2 u_center;
uniform float u_angle;
uniform float u_radius;

void main() {
  vec2 uv = v_texCoord;
  vec2 dir = uv - u_center;
  float dist = length(dir);

  if (dist < u_radius) {
    float angle = u_angle * (1.0 - dist / u_radius) * 3.14159 / 180.0;
    float c = cos(angle);
    float s = sin(angle);
    vec2 newDir = vec2(c * dir.x - s * dir.y, s * dir.x + c * dir.y);
    uv = u_center + newDir;
  }

fragColor = texture(u_input, clamp(uv, 0.0, 1.0));
}
`;

export const DISPLACE_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform sampler2D u_map;
uniform float u_horizontalScale;
uniform float u_verticalScale;
uniform int u_undefinedAreas;

void main() {
  vec2 uv = v_texCoord;
  vec4 mapColor = texture(u_map, uv);
  float hDisp = (mapColor.r - 0.5) * 2.0 * u_horizontalScale / 100.0;
  float vDisp = (mapColor.g - 0.5) * 2.0 * u_verticalScale / 100.0;
  uv += vec2(hDisp, vDisp);

  if (u_undefinedAreas == 0) {
    uv = fract(uv);
  } else {
    uv = clamp(uv, 0.0, 1.0);
  }

  fragColor = texture(u_input, uv);
}
`;

export const PERSPECTIVE_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform mat3 u_matrix;

void main() {
  vec3 uv = vec3(v_texCoord, 1.0);
  vec3 transformed = u_matrix * uv;
  vec2 newUV = transformed.xy / transformed.z;
  fragColor = texture(u_input, clamp(newUV, 0.0, 1.0));
}
`;

export const LENS_CORRECTION_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_geometricDistortion;
uniform float u_horizontalPerspective;
uniform float u_verticalPerspective;
uniform float u_angle;
uniform float u_scale;
uniform float u_vignetteAmount;
uniform float u_vignetteMidpoint;

void main() {
  vec2 uv = (v_texCoord - 0.5) * 2.0;
  float r = length(uv);
  float theta = atan(uv.y, uv.x) + u_angle * 3.14159 / 180.0;

  float distortion = 1.0 + u_geometricDistortion / 100.0 * (r * r);
  uv /= distortion;

  uv.x += u_horizontalPerspective / 100.0 * uv.y;
  uv.y += u_verticalPerspective / 100.0 * uv.x;

  uv *= u_scale / 100.0;
  uv = uv * 0.5 + 0.5;

  vec4 color = texture(u_input, clamp(uv, 0.0, 1.0));

  float vignette = 1.0 - u_vignetteAmount / 100.0 * smoothstep(u_vignetteMidpoint / 100.0, 1.0, r);
  fragColor = vec4(color.rgb * vignette, color.a);
}
`;

export const CAMERA_RAW_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_exposure;
uniform float u_contrast;
uniform float u_highlights;
uniform float u_shadows;
uniform float u_whites;
uniform float u_blacks;
uniform float u_clarity;
uniform float u_vibrance;
uniform float u_saturation;
uniform float u_temperature;
uniform float u_tint;
uniform float u_sharpening;
uniform float u_noiseReduction;
uniform float u_vignetteAmount;
uniform float u_vignetteMidpoint;

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

vec3 sRGBToLinear(vec3 c) {
  vec3 low = c / 12.92;
  vec3 high = pow((c + 0.055) / 1.055, vec3(2.4));
  return mix(low, high, step(vec3(0.04045), c));
}

vec3 linearToSRGB(vec3 c) {
  vec3 low = c * 12.92;
  vec3 high = 1.055 * pow(c, vec3(1.0/2.4)) - 0.055;
  return mix(low, high, step(vec3(0.0031308), c));
}

vec3 applyTemperatureTint(vec3 color, float temp, float tint) {
  float t = temp / 100.0;
  float tn = tint / 100.0;
  
  vec3 result = color;
  result.r *= 1.0 + t * 0.5;
  result.b *= 1.0 - t * 0.5;
  result.g *= 1.0 - tn * 0.25;
  result = mix(color, result, 0.5);
  
  return result;
}

vec3 applyToneCurve(vec3 color, float highlights, float shadows, float whites, float blacks) {
  vec3 result = color;
  
  float h = highlights / 100.0;
  float s = shadows / 100.0;
  float w = whites / 100.0;
  float b = blacks / 100.0;
  
  float l = luminance(result);
  
  if (l > 0.5) {
    result *= 1.0 + h * smoothstep(0.5, 1.0, l) * 2.0;
  } else {
    result *= 1.0 + s * smoothstep(0.0, 0.5, 1.0 - l) * 2.0;
  }
  
  result = (result - b) / (w - b + 0.001);
  
  return clamp(result, 0.0, 1.0);
}

vec3 applyClarity(vec3 color, float clarity) {
  float c = clarity / 100.0;
  if (abs(c) < 0.001) return color;
  
  vec2 texelSize = 1.0 / vec2(textureSize(u_input, 0));
  vec3 center = color;
  vec3 right = texture(u_input, v_texCoord + vec2(texelSize.x, 0.0)).rgb;
  vec3 left = texture(u_input, v_texCoord - vec2(texelSize.x, 0.0)).rgb;
  vec3 up = texture(u_input, v_texCoord + vec2(0.0, texelSize.y)).rgb;
  vec3 down = texture(u_input, v_texCoord - vec2(0.0, texelSize.y)).rgb;
  
  vec3 laplacian = (right + left + up + down - 4.0 * center) * 0.25;
  return clamp(color + laplacian * c * 0.5, 0.0, 1.0);
}

vec3 applyVibrance(vec3 color, float vibrance, float saturation) {
  float v = vibrance / 100.0;
  float s = saturation / 100.0;
  
  float maxC = max(max(color.r, color.g), color.b);
  float minC = min(min(color.r, color.g), color.b);
  float sat = maxC - minC;
  
  float vibranceFactor = 1.0 + v * (1.0 - sat);
  float gray = luminance(color);
  vec3 result = vec3(gray) + (color - vec3(gray)) * vibranceFactor * (1.0 + s);
  
  return clamp(result, 0.0, 1.0);
}

vec3 applyVignette(vec3 color, float amount, float midpoint, vec2 uv) {
  float r = length((uv - 0.5) * 2.0);
  float mid = midpoint / 100.0;
  float vignette = 1.0 - amount / 100.0 * smoothstep(mid, 1.0, r);
  return color * vignette;
}

void main() {
  vec4 color = texture(u_input, v_texCoord);
  vec3 result = color.rgb;
  
  result = sRGBToLinear(result);
  
  result *= pow(2.0, u_exposure);
  
  result = applyTemperatureTint(result, u_temperature, u_tint);
  
  result = applyToneCurve(result, u_highlights, u_shadows, u_whites, u_blacks);
  
  float contrast = u_contrast / 100.0;
  result = (result - 0.5) * (1.0 + contrast) + 0.5;
  
  result = applyClarity(result, u_clarity);
  
  result = applyVibrance(result, u_vibrance, u_saturation);
  
  result = applyVignette(result, u_vignetteAmount, u_vignetteMidpoint, v_texCoord);
  
  result = linearToSRGB(result);
  
  float sharp = u_sharpening / 150.0 * 0.5;
  if (sharp > 0.0) {
    vec2 texelSize = 1.0 / vec2(textureSize(u_input, 0));
    vec3 center = result;
    vec3 right = texture(u_input, v_texCoord + vec2(texelSize.x, 0.0)).rgb;
    vec3 left = texture(u_input, v_texCoord - vec2(texelSize.x, 0.0)).rgb;
    vec3 up = texture(u_input, v_texCoord + vec2(0.0, texelSize.y)).rgb;
    vec3 down = texture(u_input, v_texCoord - vec2(0.0, texelSize.y)).rgb;
    
    vec3 detail = center - (right + left + up + down) * 0.25;
    result = clamp(result + detail * sharp, 0.0, 1.0);
  }
  
  float nr = u_noiseReduction / 100.0;
  if (nr > 0.0) {
    vec2 texelSize = 1.0 / vec2(textureSize(u_input, 0));
    vec3 blur = (texture(u_input, v_texCoord + vec2(texelSize.x, 0.0)).rgb +
                 texture(u_input, v_texCoord - vec2(texelSize.x, 0.0)).rgb +
                 texture(u_input, v_texCoord + vec2(0.0, texelSize.y)).rgb +
                 texture(u_input, v_texCoord - vec2(0.0, texelSize.y)).rgb) * 0.25;
    result = mix(result, blur, nr * 0.3);
  }
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

export const LIQUIFY_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform sampler2D u_mesh;
uniform int u_tool;
uniform float u_brushSize;
uniform float u_brushDensity;
uniform float u_brushPressure;
uniform float u_brushRate;
uniform float u_turbulenceJitter;
uniform float u_time;

vec2 getMeshOffset(vec2 uv) {
  vec4 meshData = texture(u_mesh, uv);
  return meshData.rg * 2.0 - 1.0;
}

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float noise(vec2 uv) {
  vec2 i = floor(uv);
  vec2 f = fract(uv);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x),
             mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x), f.y);
}

float fbm(vec2 uv, int octaves) {
  float value = 0.0;
  float amplitude = 0.5;
  float frequency = 1.0;
  for (int i = 0; i < 5; i++) {
    if (i >= octaves) break;
    value += amplitude * noise(uv * frequency);
    amplitude *= 0.5;
    frequency *= 2.0;
  }
  return value;
}

vec2 applyForwardWarp(vec2 uv, vec2 center, float radius, float pressure, float density) {
  vec2 toCenter = center - uv;
  float dist = length(toCenter);
  if (dist >= radius || dist < 0.001) return uv;
  
  float falloff = 1.0 - smoothstep(0.0, radius, dist);
  falloff *= falloff;
  
  vec2 dir = normalize(toCenter);
  float displacement = falloff * pressure * density * 0.01;
  return uv + dir * displacement;
}

vec2 applyReconstruct(vec2 uv, vec2 originalUV, float strength) {
  return mix(uv, originalUV, strength * 0.1);
}

vec2 applySmooth(vec2 uv, float radius) {
  vec2 texelSize = 1.0 / vec2(textureSize(u_input, 0));
  vec3 sum = vec3(0.0);
  float weightSum = 0.0;
  
  for (int x = -2; x <= 2; x++) {
    for (int y = -2; y <= 2; y++) {
      vec2 offset = vec2(float(x), float(y)) * texelSize * radius;
      vec3 sample = texture(u_input, uv + offset).rgb;
      float w = exp(-float(x*x + y*y) / (2.0 * radius * radius));
      sum += sample * w;
      weightSum += w;
    }
  }
  
  return uv + (sum / weightSum - texture(u_input, uv).rgb).rg * 0.01;
}

vec2 applyTwirl(vec2 uv, vec2 center, float radius, float pressure, bool clockwise) {
  vec2 toCenter = uv - center;
  float dist = length(toCenter);
  if (dist >= radius || dist < 0.001) return uv;
  
  float angle = (1.0 - dist / radius) * pressure * 0.5;
  if (!clockwise) angle = -angle;
  
  float ca = cos(angle);
  float sa = sin(angle);
  mat2 rot = mat2(ca, -sa, sa, ca);
  
  return center + rot * toCenter;
}

vec2 applyPuckerBloat(vec2 uv, vec2 center, float radius, float pressure, bool pucker) {
  vec2 toCenter = uv - center;
  float dist = length(toCenter);
  if (dist >= radius || dist < 0.001) return uv;
  
  float factor = 1.0 - smoothstep(0.0, radius, dist);
  float scale = 1.0 + (pucker ? -1.0 : 1.0) * pressure * factor * 0.01;
  
  return center + toCenter * scale;
}

vec2 applyPushLeft(vec2 uv, vec2 center, float radius, float pressure) {
  vec2 toCenter = uv - center;
  float dist = length(toCenter);
  if (dist >= radius || dist < 0.001) return uv;
  
  vec2 tangent = normalize(vec2(-toCenter.y, toCenter.x));
  float falloff = 1.0 - smoothstep(0.0, radius, dist);
  return uv + tangent * falloff * pressure * 0.01;
}

vec2 applyTurbulence(vec2 uv, float jitter, float time) {
  if (jitter <= 0.0) return uv;
  vec2 noise = vec2(
    fbm(uv * 10.0 + time * 0.1, 3),
    fbm(uv * 10.0 + time * 0.1 + 100.0, 3)
  );
  return uv + (noise - 0.5) * jitter * 0.01;
}

void main() {
  vec2 uv = v_texCoord;
  vec2 center = vec2(0.5);
  float radius = u_brushSize / 1000.0;
  float pressure = u_brushPressure / 100.0;
  float density = u_brushDensity / 100.0;
  float jitter = u_turbulenceJitter / 100.0;
  
  vec2 meshOffset = getMeshOffset(uv);
  uv += meshOffset * 0.1;
  
  if (u_tool == 0) {
    uv = applyForwardWarp(uv, center, radius, pressure, density);
  } else if (u_tool == 1) {
    uv = applyReconstruct(uv, v_texCoord, pressure);
  } else if (u_tool == 2) {
    uv = applySmooth(uv, radius);
  } else if (u_tool == 3) {
    uv = applyTwirl(uv, center, radius, pressure, true);
  } else if (u_tool == 4) {
    uv = applyTwirl(uv, center, radius, pressure, false);
  } else if (u_tool == 5) {
    uv = applyPuckerBloat(uv, center, radius, pressure, true);
  } else if (u_tool == 6) {
    uv = applyPuckerBloat(uv, center, radius, pressure, false);
  } else if (u_tool == 7) {
    uv = applyPushLeft(uv, center, radius, pressure);
  } else if (u_tool == 8 || u_tool == 9) {
  }
  
  uv = applyTurbulence(uv, jitter, u_time);
  
  vec4 color = texture(u_input, clamp(uv, 0.0, 1.0));
  fragColor = color;
}
`;

export const VANISHING_POINT_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_gridSize;
uniform int u_planeCount;
uniform float u_angle1;
uniform float u_angle2;
uniform float u_angle3;
uniform float u_angle4;
uniform bool u_heal;

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

vec3 getPlaneColor(vec2 uv, float angle, float gridSize) {
  float a = angle * 3.14159 / 180.0;
  float ca = cos(a);
  float sa = sin(a);
  
  vec2 rotated = vec2(
    uv.x * ca - uv.y * sa,
    uv.x * sa + uv.y * ca
  );
  
  float grid = floor(rotated.x * gridSize * 0.01 + 0.5) + floor(rotated.y * gridSize * 0.01 + 0.5);
  float line = abs(fract(grid) - 0.5) < 0.02 ? 1.0 : 0.0;
  
  vec3 gridColor = mix(vec3(0.0), vec3(1.0, 0.5, 0.0), line);
  return gridColor;
}

vec2 projectToPlane(vec2 uv, int planeIndex, float angle) {
  float a = angle * 3.14159 / 180.0;
  float ca = cos(a);
  float sa = sin(a);
  
  mat2 rot = mat2(ca, -sa, sa, ca);
  vec2 local = rot * (uv - 0.5);
  
  float persp = 1.0 / (1.0 + local.y * 0.5);
  local.x *= persp;
  local.y *= persp;
  
  vec2 world = rot * local + 0.5;
  return world;
}

void main() {
  vec2 uv = v_texCoord;
  vec4 color = texture(u_input, uv);
  vec3 result = color.rgb;
  
  vec2 centerUV = uv - 0.5;
  
  float gridScale = u_gridSize / 100.0;
  
  if (u_planeCount >= 1) {
    vec2 planeUV = projectToPlane(uv, 0, u_angle1);
    vec3 planeColor = getPlaneColor(planeUV, u_angle1, u_gridSize);
    result = mix(result, planeColor, 0.3);
  }
  
  if (u_planeCount >= 2) {
    vec2 planeUV = projectToPlane(uv, 1, u_angle2);
    vec3 planeColor = getPlaneColor(planeUV, u_angle2, u_gridSize);
    result = mix(result, planeColor, 0.3);
  }
  
  if (u_planeCount >= 3) {
    vec2 planeUV = projectToPlane(uv, 2, u_angle3);
    vec3 planeColor = getPlaneColor(planeUV, u_angle3, u_gridSize);
    result = mix(result, planeColor, 0.3);
  }
  
  if (u_planeCount >= 4) {
    vec2 planeUV = projectToPlane(uv, 3, u_angle4);
    vec3 planeColor = getPlaneColor(planeUV, u_angle4, u_gridSize);
    result = mix(result, planeColor, 0.3);
  }
  
  if (u_heal) {
    vec2 healUV = uv;
    for (int i = 0; i < u_planeCount; i++) {
      float angle = 0.0;
      if (i == 0) angle = u_angle1;
      else if (i == 1) angle = u_angle2;
      else if (i == 2) angle = u_angle3;
      else if (i == 3) angle = u_angle4;
      
      vec2 planeUV = projectToPlane(uv, i, angle);
      vec4 planeSample = texture(u_input, clamp(planeUV, 0.0, 1.0));
      healUV = mix(healUV, planeUV, 0.1);
    }
    vec4 healed = texture(u_input, clamp(healUV, 0.0, 1.0));
    result = mix(result, healed.rgb, 0.2);
  }
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

export const GRADIENT_MAP_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform sampler2D u_gradient;
uniform bool u_dither;
uniform bool u_reverse;

float luminance(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }

void main() {
  vec4 color = texture(u_input, v_texCoord);
  float lum = luminance(color.rgb);
  
  if (u_reverse) {
    lum = 1.0 - lum;
  }
  
  vec4 gradientColor = texture(u_gradient, vec2(lum, 0.5));
  
  if (u_dither) {
    // Simple Bayer dithering
    float dither = (fract(sin(dot(v_texCoord * 100.0, vec2(127.1, 311.7))) * 43758.5453) - 0.5) / 255.0;
    gradientColor.rgb += dither;
  }
  
  fragColor = gradientColor;
}
`;

export const CUSTOM_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_kernel[9];
uniform float u_scale;
uniform float u_offset;

void main() {
  vec2 texelSize = 1.0 / vec2(textureSize(u_input, 0));
  vec4 result = vec4(0.0);
  
  // 3x3 convolution kernel
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      int idx = (y + 1) * 3 + (x + 1);
      vec2 offset = vec2(float(x), float(y)) * texelSize;
      vec4 sample = texture(u_input, v_texCoord + offset);
      result += sample * u_kernel[idx];
    }
  }
  
  result.rgb = result.rgb * u_scale + vec3(u_offset / 255.0);
  fragColor = vec4(clamp(result.rgb, 0.0, 1.0), result.a);
}
`;

export const MAXIMUM_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform int u_radius;
uniform int u_shape;

void main() {
  vec2 texelSize = 1.0 / vec2(textureSize(u_input, 0));
  int radius = u_radius;
  vec4 maxColor = vec4(0.0);
  
  if (u_shape == 0) {
    // Square
    for (int y = -radius; y <= radius; y++) {
      for (int x = -radius; x <= radius; x++) {
        vec2 offset = vec2(float(x), float(y)) * texelSize;
        vec4 sample = texture(u_input, v_texCoord + offset);
        maxColor = max(maxColor, sample);
      }
    }
  } else if (u_shape == 1) {
    // Circle
    for (int y = -radius; y <= radius; y++) {
      for (int x = -radius; x <= radius; x++) {
        if (float(x*x + y*y) <= float(radius * radius)) {
          vec2 offset = vec2(float(x), float(y)) * texelSize;
          vec4 sample = texture(u_input, v_texCoord + offset);
          maxColor = max(maxColor, sample);
        }
      }
    }
  } else {
    // Cross
    for (int i = -radius; i <= radius; i++) {
      vec2 offsetX = vec2(float(i), 0.0) * texelSize;
      vec2 offsetY = vec2(0.0, float(i)) * texelSize;
      maxColor = max(maxColor, texture(u_input, v_texCoord + offsetX));
      maxColor = max(maxColor, texture(u_input, v_texCoord + offsetY));
    }
  }
  
  fragColor = maxColor;
}
`;

export const MINIMUM_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform int u_radius;
uniform int u_shape;

void main() {
  vec2 texelSize = 1.0 / vec2(textureSize(u_input, 0));
  int radius = u_radius;
  vec4 minColor = vec4(1.0);
  
  if (u_shape == 0) {
    // Square
    for (int y = -radius; y <= radius; y++) {
      for (int x = -radius; x <= radius; x++) {
        vec2 offset = vec2(float(x), float(y)) * texelSize;
        vec4 sample = texture(u_input, v_texCoord + offset);
        minColor = min(minColor, sample);
      }
    }
  } else if (u_shape == 1) {
    // Circle
    for (int y = -radius; y <= radius; y++) {
      for (int x = -radius; x <= radius; x++) {
        if (float(x*x + y*y) <= float(radius * radius)) {
          vec2 offset = vec2(float(x), float(y)) * texelSize;
          vec4 sample = texture(u_input, v_texCoord + offset);
          minColor = min(minColor, sample);
        }
      }
    }
  } else {
    // Cross
    for (int i = -radius; i <= radius; i++) {
      vec2 offsetX = vec2(float(i), 0.0) * texelSize;
      vec2 offsetY = vec2(0.0, float(i)) * texelSize;
      minColor = min(minColor, texture(u_input, v_texCoord + offsetX));
      minColor = min(minColor, texture(u_input, v_texCoord + offsetY));
    }
  }
  
  fragColor = minColor;
}
`;

export const OFFSET_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform int u_horizontal;
uniform int u_vertical;
uniform int u_wrapMode;
uniform vec3 u_fillColor;

void main() {
  vec2 uv = v_texCoord;
  vec2 offset = vec2(float(u_horizontal), float(u_vertical)) / vec2(textureSize(u_input, 0));
  uv += offset;
  
  vec4 color;
  
  if (u_wrapMode == 0) {
    // Wrap around
    uv = fract(uv);
    color = texture(u_input, uv);
  } else if (u_wrapMode == 1) {
    // Clamp to edge
    uv = clamp(uv, 0.0, 1.0);
    color = texture(u_input, uv);
  } else {
    // Fill with background color
    if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) {
      color = vec4(u_fillColor, 1.0);
    } else {
      color = texture(u_input, uv);
    }
  }
  
  fragColor = color;
}
`;

export const FIELD_BLUR_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform vec2 u_resolution;
uniform int u_numPins;
uniform vec2 u_pinPos[16];
uniform float u_pinBlur[16];
uniform float u_maxBlur;
uniform float u_falloff;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float fieldBlur(vec2 uv) {
  if (u_numPins == 0) return 0.0;
  
  float field = 0.0;
  float normalization = 0.0;
  float maxBlur = u_maxBlur / u_resolution.y;
  
  for (int i = 0; i < 16; i++) {
    if (i >= u_numPins) break;
    
    vec2 pinPos = u_pinPos[i];
    float pinBlur = u_pinBlur[i] / u_maxBlur;
    
    vec2 diff = uv - pinPos;
    float distSq = dot(diff, diff);
    
    // Inverse fourth power falloff
    float f = 1.0 / (distSq * distSq + 0.0001);
    f = pow(f, u_falloff);
    
    field += f * pinBlur;
    normalization += f;
  }
  
  if (normalization > 0.0) {
    field /= normalization;
  }
  
  return clamp(field * maxBlur, 0.0, maxBlur);
}

void main() {
  vec2 uv = v_texCoord;
  float blurRadius = fieldBlur(uv);
  
  // Simple box blur for demonstration
  vec3 color = vec3(0.0);
  float weightSum = 0.0;
  
  int samples = 8;
  for (int i = -samples; i <= samples; i++) {
    for (int j = -samples; j <= samples; j++) {
      vec2 offset = vec2(float(i), float(j)) * blurRadius / vec2(1.0, 1.0);
      vec2 sampleUV = uv + offset / u_resolution;
      float w = 1.0 - length(vec2(float(i), float(j))) / float(samples);
      w = max(w, 0.0);
      color += texture(u_input, sampleUV).rgb * w;
      weightSum += w;
    }
  }
  
  vec3 result = weightSum > 0.0 ? color / weightSum : texture(u_input, uv).rgb;
  fragColor = vec4(result, texture(u_input, uv).a);
}
`;

export const IRIS_BLUR_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform vec2 u_resolution;
uniform vec2 u_center;
uniform float u_rotation;
uniform float u_blurRadius;
uniform float u_outerRadiusX;
uniform float u_outerRadiusY;
uniform float u_innerRadiusX;
uniform float u_innerRadiusY;
uniform float u_squareness;
uniform float u_focus;

float luminance(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }

float superEllipse(vec2 p, float a, float b, float s) {
  return pow(abs(p.x / a), s) + pow(abs(p.y / b), s);
}

float flexibleSuperEllipse(vec2 p, float a1, float a2, float b1, float b2, float s) {
  float ax = p.x >= 0.0 ? a1 : a2;
  float by = p.y >= 0.0 ? b1 : b2;
  return pow(abs(p.x / ax), s) + pow(abs(p.y / by), s);
}

float findInterpolation(vec2 p, float aIn1, float aIn2, float bIn1, float bIn2, float aOut, float bOut, float s) {
  float f = 0.3;
  
  for (int i = 0; i < 2; i++) {
    float a = (1.0 - f) * (p.x >= 0.0 ? aIn1 : aIn2) + f * aOut;
    float b = (1.0 - f) * (p.y >= 0.0 ? aIn1 : aIn2) + f * bOut;
    float G = pow(abs(p.x / a), s) + pow(abs(p.y / b), s) - 1.0;
    float Gp = s * (pow(abs(p.x / a), s - 1.0) * abs(p.x) / (a * a) + pow(abs(p.y / b), s - 1.0) * abs(p.y) / (b * b));
    if (abs(Gp) > 0.0001) {
      f = f - G / Gp;
    }
  }
  
  for (int i = 0; i < 6; i++) {
    float a = (1.0 - f) * (p.x >= 0.0 ? aIn1 : aIn2) + f * aOut;
    float b = (1.0 - f) * (p.y >= 0.0 ? aIn1 : aIn2) + f * bOut;
    float G = pow(abs(p.x / a), s) + pow(abs(p.y / b), s) - 1.0;
    float Gp = s * (pow(abs(p.x / a), s - 1.0) * abs(p.x) / (a * a) + pow(abs(p.y / b), s - 1.0) * abs(p.y) / (b * b));
    if (abs(Gp) > 0.0001) {
      f = f - G / Gp;
    }
  }
  
  // Fifth order modulation
  float c0 = 5.0;
  float c1 = 10.0 - 4.0 * c0;
  float c2 = 5.0 * (c0 - 3.0);
  float c3 = 6.0 - 2.0 * c0;
  f = f * f * (c0 + f * (c1 + f * (c2 + f * c3)));
  
  return f;
}

void main() {
  vec2 uv = v_texCoord - u_center;
  
  // Rotate
  float cosR = cos(u_rotation * 3.14159 / 180.0);
  float sinR = sin(u_rotation * 3.14159 / 180.0);
  uv = vec2(cosR * uv.x - sinR * uv.y, sinR * uv.x + cosR * uv.y);
  
  // Inner flexible super-ellipse
  float aIn1 = u_innerRadiusX;
  float aIn2 = u_innerRadiusX;
  float bIn1 = u_innerRadiusY;
  float bIn2 = u_innerRadiusY;
  
  // Outer regular super-ellipse
  float aOut = u_outerRadiusX;
  float bOut = u_outerRadiusY;
  float s = u_squareness;
  
  vec2 p = uv;
  
  float f = findInterpolation(p, aIn1, aIn2, bIn1, bIn2, aOut, bOut, s);
  
  // Focus: blur inside inner region if focus < 100
  float focusFactor = u_focus / 100.0;
  if (focusFactor < 1.0) {
    float innerDist = flexibleSuperEllipse(p / vec2(aIn1, bIn1), 1.0, 1.0, 1.0, 1.0, 2.0);
    if (innerDist < 1.0) {
      f = f * focusFactor;
    }
  }
  
  f = clamp(f, 0.0, 1.0);
  
  float maxBlur = u_blurRadius / u_resolution.y;
  float blurRadius = f * maxBlur;
  
  // Apply blur
  vec3 color = vec3(0.0);
  float weightSum = 0.0;
  
  int samples = 8;
  for (int i = -samples; i <= samples; i++) {
    for (int j = -samples; j <= samples; j++) {
      vec2 offset = vec2(float(i), float(j)) * blurRadius / u_resolution;
      vec2 sampleUV = v_texCoord + offset;
      float w = 1.0 - length(vec2(float(i), float(j))) / float(samples);
      w = max(w, 0.0);
      color += texture(u_input, sampleUV).rgb * w;
      weightSum += w;
    }
  }
  
  vec3 result = weightSum > 0.0 ? color / weightSum : texture(u_input, v_texCoord).rgb;
  fragColor = vec4(result, texture(u_input, v_texCoord).a);
}
`;

export const PATH_BLUR_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform vec2 u_resolution;
uniform int u_numPaths;
uniform int u_numPoints[4];
uniform vec2 u_pathPoints[4][32];
uniform float u_pointSpeed[4][32];
uniform float u_speed;
uniform float u_taper;
uniform bool u_centeredBlur;
uniform float u_endPointSpeed;
uniform float u_strobeStrength;
uniform int u_strobeFlashes;

float luminance(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }

vec2 closestPointOnPath(vec2 p, int pathIdx) {
  float minDist = 1e10;
  vec2 closest = vec2(0.0);
  
  for (int i = 0; i < 32; i++) {
    if (i >= u_numPoints[pathIdx]) break;
    vec2 pt = u_pathPoints[pathIdx][i];
    float d = distance(p, pt);
    if (d < minDist) {
      minDist = d;
      closest = pt;
    }
  }
  return closest;
}

void main() {
  vec2 uv = v_texCoord * u_resolution;
  vec3 color = vec3(0.0);
  float weightSum = 0.0;
  
  for (int pathIdx = 0; pathIdx < 4; pathIdx++) {
    if (pathIdx >= u_numPaths) break;
    
    vec2 closest = closestPointOnPath(uv, pathIdx);
    vec2 toClosest = uv - closest;
    float dist = length(toClosest);
    
    // Simple blur along path direction
    vec2 dir = normalize(u_pathPoints[pathIdx][1] - u_pathPoints[pathIdx][0]);
    
    float blurRadius = u_speed / 100.0 * 0.5;
    float taper = u_taper / 100.0;
    
    vec3 color = vec3(0.0);
    float weightSum = 0.0;
    
    int samples = 16;
    for (int i = -samples; i <= samples; i++) {
      float t = float(i) / float(samples);
      float speedAtT = mix(u_endPointSpeed / 100.0, 1.0, abs(t));
      vec2 offset = dir * t * u_speed / 100.0 * speedAtT;
      
      // Taper
      float tWeight = 1.0 - abs(t) * u_taper / 100.0;
      
      if (!u_centeredBlur) {
        // Rear sync - only one direction
        if (t < 0.0) continue;
      }
      
      vec2 sampleUV = v_texCoord + offset / u_resolution;
      float w = tWeight * (1.0 - abs(t));
      w = max(w, 0.0);
      color += texture(u_input, v_texCoord + offset).rgb * w;
      weightSum += w;
    }
  }
  
  vec3 result = weightSum > 0.0 ? color / weightSum : texture(u_input, v_texCoord).rgb;
  fragColor = vec4(result, texture(u_input, v_texCoord).a);
}
`;

export const SPIN_BLUR_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform vec2 u_resolution;
uniform vec2 u_center;
uniform float u_spinAngleDeg;
uniform float u_outerRadiusX;
uniform float u_outerRadiusY;
uniform float u_innerRadiusX;
uniform float u_innerRadiusY;
uniform float u_rotation;
uniform float u_feather;
uniform float u_strobeStrength;
uniform int u_strobeFlashes;

float luminance(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }

void main() {
  vec2 uv = v_texCoord - u_center;
  
  // Rotate
  float cosR = cos(u_rotation * 3.14159 / 180.0);
  float sinR = sin(u_rotation * 3.14159 / 180.0);
  uv = vec2(cosR * uv.x - sinR * uv.y, sinR * uv.x + cosR * uv.y);
  
  // Elliptical coordinates
  vec2 scaledUV = uv / vec2(u_outerRadiusX, u_outerRadiusY);
  float dist = length(scaledUV);
  
  // Inner radius (no blur region)
  vec2 innerScaled = uv / vec2(u_innerRadiusX, u_innerRadiusY);
  float innerDist = length(innerScaled);
  
  // Feather region
  float featherStart = 1.0 - u_feather;
  float featherAmount = smoothstep(featherStart, 1.0, dist);
  
  // Inside inner radius: no blur
  float blurAmount = 0.0;
  if (dist > 1.0) {
    blurAmount = 1.0;
  } else if (dist > innerDist) {
    blurAmount = featherAmount;
  }
  
  float spinAngle = u_spinAngleDeg * 3.14159 / 180.0;
  float maxBlur = spinAngle * blurAmount;
  
  // Sample along circular arc
  vec3 color = vec3(0.0);
  float weightSum = 0.0;
  
  int samples = 16;
  for (int i = 0; i <= samples; i++) {
    float t = float(i) / float(samples);
    float offset = (t - 0.5) * maxBlur;
    float angle = atan(uv.y, uv.x) + offset;
    float r = dist * max(u_outerRadiusX, u_outerRadiusY);
    
    vec2 sampleUV = u_center + vec2(cos(angle), sin(angle)) * r;
    float w = 1.0 - abs(t - 0.5) * 2.0;
    w = max(w, 0.0);
    
    color += texture(u_input, sampleUV).rgb * w;
    weightSum += w;
  }
  
  vec3 result = weightSum > 0.0 ? color / weightSum : texture(u_input, v_texCoord).rgb;
  fragColor = vec4(result, texture(u_input, v_texCoord).a);
}
`;

export const GLASS_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_distortion;
uniform float u_smoothness;
uniform int u_texture;
uniform float u_scaling;
uniform vec2 u_texelSize;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float noise(vec2 uv, float scale) {
  return fract(sin(dot(uv * scale, vec2(127.1, 311.7))) * 43758.5453);
}

// FBM for glass texture
float fbm(vec2 uv, int octaves) {
  float value = 0.0;
  float amplitude = 0.5;
  float frequency = 1.0;
  for (int i = 0; i < 5; i++) {
    if (i >= octaves) break;
    value += amplitude * noise(uv * frequency, 100.0);
    amplitude *= 0.5;
    frequency *= 2.0;
  }
  return value;
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  
  // Texture type: 0=blocks, 1=frosted, 2=tiny-lens
  float texType = float(u_texture);
  float scale = u_scaling / 100.0;
  float distortion = u_distortion / 20.0 * 0.1;
  float smoothness = u_smoothness / 15.0;
  
  // Generate displacement based on texture type
  vec2 displacement = vec2(0.0);
  vec2 texCoord = uv * scale * 50.0;
  
  if (texType == 0.0) {
    // Blocks - sharp square-like displacement
    vec2 blockUV = floor(texCoord);
    vec2 blockFract = fract(texCoord);
    float blockNoise = hash(blockUV);
    float edge = step(0.5 - smoothness * 0.2, blockFract.x) * step(0.5 - smoothness * 0.2, blockFract.y);
    displacement = (vec2(blockNoise, hash(blockUV + vec2(1.0, 0.0))) - 0.5) * 2.0 * distortion * edge;
  } else if (texType == 1.0) {
    // Frosted - smooth organic noise
    float n1 = fbm(texCoord, 4);
    float n2 = fbm(texCoord + vec2(100.0, 100.0), 4);
    displacement = (vec2(n1, n2) - 0.5) * 2.0 * distortion * (1.0 + smoothness);
  } else {
    // Tiny Lens - circular lens pattern
    vec2 lensUV = texCoord * 5.0;
    vec2 lensCenter = floor(lensUV) + 0.5;
    vec2 toCenter = lensUV - lensCenter;
    float dist = length(toCenter);
    float lens = smoothstep(0.5, 0.0, dist / 0.5);
    displacement = toCenter * lens * distortion * (1.0 + smoothness * 0.5);
  }
  
  // Apply displacement
  vec2 newUV = uv + displacement * u_texelSize * 100.0;
  
  // Sample with smooth filtering
  vec4 color = texture(u_input, clamp(newUV, 0.0, 1.0));
  
  // Add subtle highlight/shadow for glass depth
  float highlight = displacement.x * 0.5 + 0.5;
  color.rgb += (highlight - 0.5) * 0.05 * distortion;
  
  fragColor = vec4(clamp(color.rgb, 0.0, 1.0), color.a);
}
`;

export const OCEAN_RIPPLE_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_rippleSize;
uniform float u_rippleMagnitude;
uniform vec2 u_texelSize;
uniform float u_time;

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

// FBM for organic ripple
float fbm(vec2 uv, int octaves) {
  float value = 0.0;
  float amplitude = 0.5;
  for (int i = 0; i < 4; i++) {
    if (i >= octaves) break;
    value += amplitude * noise(uv);
    amplitude *= 0.5;
    uv *= 2.0;
  }
  return value;
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  
  float rippleSize = max(1.0, u_rippleSize) * 0.1;
  float rippleMagnitude = u_rippleMagnitude / 20.0 * 0.05;
  
  // Generate ocean-like ripple using multiple sine waves with noise
  float time = u_time * 0.5;
  
  // Primary ripple direction (horizontal with vertical variation)
  float wave1 = sin(uv.x / rippleSize * 6.28318 + time) * 0.5;
  float wave2 = sin(uv.x / rippleSize * 6.28318 * 2.0 + time * 1.3 + noise(uv * 10.0)) * 0.25;
  float wave3 = sin(uv.x / rippleSize * 6.28318 * 0.5 + time * 0.7 + noise(uv * 5.0 + vec2(100.0))) * 0.25;
  
  // Vertical ripple component
  float vWave1 = sin(uv.y / rippleSize * 6.28318 * 0.3 + time * 0.5) * 0.3;
  float vWave2 = sin(uv.y / rippleSize * 6.28318 * 0.6 + time * 0.8 + noise(uv * 7.0 + vec2(50.0))) * 0.15;
  
  // Combine waves
  float xDisp = (wave1 + wave2 + wave3) * rippleMagnitude;
  float yDisp = (vWave1 + vWave2) * rippleMagnitude * 0.5;
  
  // Add noise-based turbulence
  float turb = fbm(uv * 20.0 + time * 0.2, 3);
  xDisp += (turb - 0.5) * rippleMagnitude * 0.3;
  
  vec2 newUV = uv + vec2(xDisp, yDisp);
  
  // Sample with clamping
  vec4 color = texture(u_input, clamp(newUV, 0.0, 1.0));
  
  // Add subtle caustic-like highlights
  float caustic = noise(uv * 50.0 + time * 0.3);
  color.rgb += (caustic - 0.5) * 0.02 * rippleMagnitude;
  
  fragColor = vec4(clamp(color.rgb, 0.0, 1.0), color.a);
}
`;

export const POLAR_COORDS_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform int u_conversion; // 0 = rect-to-polar, 1 = polar-to-rect
uniform vec2 u_center;
uniform float u_scale;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  vec2 center = u_center;
  float scale = u_scale / 100.0;
  
  vec2 newUV;
  
  if (u_conversion == 0) {
    // Rectangular to Polar
    // Convert from Cartesian to polar coordinates
    vec2 delta = uv - center;
    float r = length(delta) * 2.0 * scale; // radius
    float theta = atan(delta.y, delta.x); // angle in radians
    
    // Map radius to V coordinate (0 to 1), angle to U coordinate (0 to 1)
    // Full circle maps to U: 0 to 1
    // Center to edge maps to V: 0 to 1
    newUV = vec2(
      (theta + 3.14159) / (2.0 * 3.14159), // U: angle [-PI, PI] -> [0, 1]
      clamp(r, 0.0, 1.0) // V: radius [0, 1]
    );
  } else {
    // Polar to Rectangular
    // Convert from polar to Cartesian coordinates
    float theta = uv.x * 2.0 * 3.14159 - 3.14159; // U [0,1] -> angle [-PI, PI]
    float r = uv.y / scale; // V [0,1] -> radius [0, 1/scale]
    
    newUV = center + vec2(cos(theta), sin(theta)) * r;
  }
  
  vec4 color = texture(u_input, clamp(newUV, 0.0, 1.0));
  fragColor = vec4(clamp(color.rgb, 0.0, 1.0), color.a);
}
`;

export const SHEAR_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_angle; // degrees
uniform int u_direction; // 0 = horizontal, 1 = vertical
uniform int u_undefinedAreas; // 0 = wrap, 1 = repeat, 2 = background

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  vec2 center = vec2(0.5);
  float angleRad = u_angle * 3.14159 / 180.0;
  float shear = tan(angleRad);
  
  vec2 delta = uv - center;
  vec2 newUV;
  
  if (u_direction == 0) {
    // Horizontal shear: shift X based on Y
    newUV = vec2(delta.x + shear * delta.y, delta.y) + center;
  } else {
    // Vertical shear: shift Y based on X
    newUV = vec2(delta.x, delta.y + shear * delta.x) + center;
  }
  
  vec4 color;
  if (u_undefinedAreas == 0) {
    // Wrap around
    color = texture(u_input, fract(newUV));
  } else if (u_undefinedAreas == 1) {
    // Repeat edge pixels
    color = texture(u_input, clamp(newUV, 0.0, 1.0));
  } else {
    // Background color (transparent)
    if (newUV.x < 0.0 || newUV.x > 1.0 || newUV.y < 0.0 || newUV.y > 1.0) {
      color = vec4(0.0, 0.0, 0.0, 0.0);
    } else {
      color = texture(u_input, newUV);
    }
  }
  
  fragColor = vec4(clamp(color.rgb, 0.0, 1.0), color.a);
}
`;

export const SPHERIZE_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_amount; // -100 to 100
uniform int u_mode; // 0 = normal, 1 = horizontal only, 2 = vertical only

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  vec2 center = vec2(0.5);
  vec2 delta = uv - center;
  float dist = length(delta);
  
  // Only apply within the circle
  if (dist > 0.5) {
    fragColor = texture(u_input, uv);
    return;
  }
  
  // Normalize distance
  float normalizedDist = dist / 0.5;
  
  // Spherize factor: amount / 100
  float factor = u_amount / 100.0;
  
  // Apply spherical distortion
  // For normal mode: bulge out (positive) or pinch in (negative)
  float scale;
  if (factor >= 0.0) {
    // Bulge outward - use sine curve for smooth bulge
    scale = sin(normalizedDist * 1.5708 * (1.0 + factor)) / sin(1.5708 * (1.0 + factor));
  } else {
    // Pinch inward
    scale = 1.0 - (1.0 - normalizedDist) * abs(factor) * 2.0;
  }
  
  vec2 newDelta;
  if (u_mode == 0) {
    // Normal: both axes
    newDelta = normalize(delta) * scale * 0.5;
  } else if (u_mode == 1) {
    // Horizontal only
    newDelta = vec2(delta.x * scale, delta.y);
  } else {
    // Vertical only
    newDelta = vec2(delta.x, delta.y * scale);
  }
  
  vec2 newUV = center + newDelta;
  vec4 color = texture(u_input, clamp(newUV, 0.0, 1.0));
  fragColor = vec4(clamp(color.rgb, 0.0, 1.0), color.a);
}
`;

export const RIPPLE_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_amount; // -100 to 100
uniform int u_size; // 0 = small, 1 = medium, 2 = large
uniform float u_waveCount;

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
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  
  // Size parameter affects wavelength
  float wavelength;
  if (u_size == 0) wavelength = 0.05;      // Small
  else if (u_size == 1) wavelength = 0.1;  // Medium
  else wavelength = 0.2;                    // Large
  
  float amount = u_amount / 100.0 * 0.1;
  float waves = u_waveCount;
  
  // Generate ripple distortion
  float phase = uv.y * waves * 3.14159 * 2.0 / wavelength;
  float displacement = sin(phase) * amount;
  
  // Add some noise for organic feel
  float organicNoise = (noise(uv * 50.0) - 0.5) * 0.3;
  displacement += organicNoise * amount * 0.5;
  
  vec2 newUV = uv + vec2(displacement, 0.0);
  
  vec4 color = texture(u_input, clamp(newUV, 0.0, 1.0));
  fragColor = vec4(clamp(color.rgb, 0.0, 1.0), color.a);
}
`;

export const WAVE_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform int u_numGenerators;
uniform float u_wavelengthMin;
uniform float u_wavelengthMax;
uniform float u_amplitudeMin;
uniform float u_amplitudeMax;
uniform float u_horizontalScale;
uniform float u_verticalScale;
uniform int u_undefinedAreas;
uniform float u_randomSeed;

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
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

float randomFloat(vec2 seed) {
  return fract(sin(dot(seed, vec2(12.9898, 78.233))) * 43758.5453);
}

void main() {
  vec2 uv = v_texCoord;
  vec2 center = vec2(0.5);
  vec2 delta = uv - center;
  
  float hScale = u_horizontalScale / 100.0;
  float vScale = u_verticalScale / 100.0;
  
  vec2 displacement = vec2(0.0);
  
  // Multiple wave generators
  for (int i = 0; i < 5; i++) {
    if (i >= u_numGenerators) break;
    
    // Deterministic random parameters per generator
    float seedBase = u_randomSeed + float(i) * 100.0;
    vec2 genSeed = vec2(seedBase, seedBase * 1.5);
    
    // Random wavelength between min and max
    float wavelength = mix(u_wavelengthMin, u_wavelengthMax, randomFloat(genSeed));
    wavelength = max(1.0, wavelength) * 0.01;
    
    // Random amplitude between min and max
    float amplitude = mix(u_amplitudeMin, u_amplitudeMax, randomFloat(genSeed + vec2(100.0)));
    amplitude = amplitude * 0.01;
    
    // Random angle
    float angle = randomFloat(genSeed + vec2(200.0)) * 6.28318;
    float cosA = cos(angle);
    float sinA = sin(angle);
    
    // Rotate coordinates
    vec2 rotated = vec2(
      delta.x * cosA - delta.y * sinA,
      delta.x * sinA + delta.y * cosA
    );
    
    // Add wave displacement
    float wave = sin(rotated.x / wavelength * 6.28318) * amplitude;
    displacement.x += wave * cosA;
    displacement.y += wave * sinA;
  }
  
  vec2 newUV = uv + displacement;
  
  vec4 color;
  if (u_undefinedAreas == 0) {
    // Wrap around
    color = texture(u_input, fract(newUV));
  } else if (u_undefinedAreas == 1) {
    // Repeat edge pixels
    color = texture(u_input, clamp(newUV, 0.0, 1.0));
  } else {
    // Background color (transparent)
    if (newUV.x < 0.0 || newUV.x > 1.0 || newUV.y < 0.0 || newUV.y > 1.0) {
      color = vec4(0.0, 0.0, 0.0, 0.0);
    } else {
      color = texture(u_input, newUV);
    }
  }
  
  fragColor = vec4(clamp(color.rgb, 0.0, 1.0), color.a);
}
`;

export const ZIGZAG_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_amount; // -100 to 100
uniform float u_ridges;
uniform int u_style; // 0 = around-center, 1 = out-from-center, 2 = pond-ripples
uniform int u_undefinedAreas;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  vec2 center = vec2(0.5);
  vec2 delta = uv - center;
  float dist = length(delta);
  float angle = atan(delta.y, delta.x);
  
  float amount = u_amount / 100.0 * 0.2;
  float ridges = max(1.0, u_ridges);
  
  float displacement = 0.0;
  
  if (u_style == 0) {
    // Around Center: circular zigzag
    displacement = sin(ridges * angle) * amount;
    displacement *= (1.0 - dist * 2.0); // Fade at edges
  } else if (u_style == 1) {
    // Out from Center: radial zigzag
    displacement = sin(dist * ridges * 50.0) * amount;
  } else {
    // Pond Ripples: concentric circles with noise
    displacement = sin(dist * ridges * 20.0) * amount;
    displacement += sin(angle * ridges * 2.0) * amount * 0.3;
  }
  
  // Apply displacement along the angle direction
  vec2 dispDir = normalize(delta);
  if (dist < 0.001) dispDir = vec2(1.0, 0.0);
  
  vec2 newUV = uv + dispDir * displacement;
  
  vec4 color;
  if (u_undefinedAreas == 0) {
    // Wrap around
    color = texture(u_input, fract(newUV));
  } else if (u_undefinedAreas == 1) {
    // Repeat edge pixels
    color = texture(u_input, clamp(newUV, 0.0, 1.0));
  } else {
    // Background color (transparent)
    if (newUV.x < 0.0 || newUV.x > 1.0 || newUV.y < 0.0 || newUV.y > 1.0) {
      color = vec4(0.0, 0.0, 0.0, 0.0);
    } else {
      color = texture(u_input, newUV);
    }
  }
  
  fragColor = vec4(clamp(color.rgb, 0.0, 1.0), color.a);
}
`;

export const CRACKLE_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_crackSpacing;
uniform float u_crackDepth;
uniform float u_crackBrightness;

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

// Voronoi noise for crack pattern
float voronoi(vec2 uv, float spacing) {
  vec2 g = floor(uv * spacing);
  vec2 f = fract(uv * spacing);
  float minDist = 1.0;
  
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      vec2 neighbor = vec2(float(x), float(y));
      vec2 point = hash(g + neighbor) * 2.0 - 1.0;
      float dist = distance(f, point + neighbor);
      minDist = min(minDist, dist);
    }
  }
  
  return minDist;
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  vec4 color = texture(u_input, uv);
  
  float spacing = max(1.0, u_crackSpacing) * 0.05;
  float depth = u_crackDepth / 100.0;
  float brightness = u_crackBrightness / 255.0;
  
  // Generate crack network using Voronoi
  float cracks = voronoi(uv * 50.0, spacing);
  
  // Sharpen cracks
  cracks = smoothstep(0.0, 0.02, cracks);
  cracks = 1.0 - cracks;
  
  // Apply crack depth
  vec3 crackColor = vec3(0.0);
  vec3 highlightColor = vec3(brightness);
  
  // Base color with cracks
  vec3 result = color.rgb * (1.0 - cracks * depth);
  
  // Add crack highlights
  result += highlightColor * cracks * depth * 0.5;
  
  // Add subtle texture variation
  float textureNoise = (noise(uv * 100.0) - 0.5) * 0.02;
  result += vec3(textureNoise);
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

export const GRAIN_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_intensity;
uniform float u_contrast;
uniform int u_grainType;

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

// FBM for multi-octave grain
float fbm(vec2 uv, int octaves) {
  float value = 0.0;
  float amplitude = 0.5;
  float frequency = 1.0;
  for (int i = 0; i < 5; i++) {
    if (i >= octaves) break;
    value += amplitude * noise(uv * frequency);
    amplitude *= 0.5;
    frequency *= 2.0;
  }
  return value;
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  vec4 color = texture(u_input, uv);
  
  float intensity = u_intensity / 100.0;
  float contrast = u_contrast / 100.0;
  
  float grain;
  
  if (u_grainType == 0) {
    // Regular: simple noise
    grain = noise(uv * 200.0);
  } else if (u_grainType == 1) {
    // Soft: FBM
    grain = fbm(uv * 100.0, 3);
  } else if (u_grainType == 2) {
    // Sprinkles: sparse dots
    grain = step(0.95, noise(uv * 150.0));
  } else if (u_grainType == 3) {
    // Clumped: clustered noise
    grain = pow(fbm(uv * 80.0, 4), 2.0);
  } else if (u_grainType == 4) {
    // Contrasty: high contrast noise
    grain = step(0.5, noise(uv * 200.0));
  } else if (u_grainType == 5) {
    // Enlarged: large scale noise
    grain = noise(uv * 50.0);
  } else if (u_grainType == 6) {
    // Stippled: point pattern
    grain = step(0.9, noise(uv * 100.0)) + step(0.9, noise(uv * 100.0 + 100.0));
  } else if (u_grainType == 7) {
    // Horizontal: horizontal lines
    grain = noise(vec2(uv.x * 200.0, uv.y * 10.0));
  } else {
    // Vertical: vertical lines
    grain = noise(vec2(uv.x * 10.0, uv.y * 200.0));
  }
  
  // Apply contrast
  grain = (grain - 0.5) * (1.0 + contrast) + 0.5;
  
  // Apply grain to image
  vec3 result = color.rgb + (grain - 0.5) * intensity * 0.5;
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

export const MOSAIC_TILES_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_tileSize;
uniform float u_groutWidth;
uniform float u_lightenGrout;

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
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  
  float tileSize = max(2.0, u_tileSize) * 0.01;
  float groutWidth = u_groutWidth * 0.005;
  float lightenGrout = u_lightenGrout / 100.0;
  
  // Tile grid
  vec2 tileUV = uv / tileSize;
  vec2 tileCoord = floor(tileUV);
  vec2 tileFract = fract(tileUV);
  
  // Grout mask
  float groutMask = step(groutWidth, tileFract.x) * step(groutWidth, tileFract.y);
  groutMask *= step(groutWidth, 1.0 - tileFract.x) * step(groutWidth, 1.0 - tileFract.y);
  
  // Sample color at tile center
  vec2 sampleUV = (tileCoord + 0.5) * tileSize;
  vec4 tileColor = texture(u_input, clamp(sampleUV, 0.0, 1.0));
  
  // Grout color (darker or lighter)
  vec3 groutColor = vec3(0.3 + lightenGrout * 0.7);
  
  vec3 result = mix(groutColor, tileColor.rgb, groutMask);
  
  // Add slight tile variation
  float tileVar = (hash(tileCoord) - 0.5) * 0.05;
  result += vec3(tileVar);
  
  fragColor = vec4(clamp(result, 0.0, 1.0), tileColor.a);
}
`;

export const PATCHWORK_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_squareSize;
uniform float u_relief;
uniform int u_lightDirection;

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
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  
  float squareSize = max(2.0, u_squareSize) * 0.01;
  float relief = u_relief / 100.0;
  
  // Light direction
  vec2 lightDir;
  if (u_lightDirection == 0) lightDir = normalize(vec2(-1.0, -1.0));      // top-left
  else if (u_lightDirection == 1) lightDir = normalize(vec2(1.0, -1.0));   // top-right
  else if (u_lightDirection == 2) lightDir = normalize(vec2(-1.0, 1.0));   // bottom-left
  else lightDir = normalize(vec2(1.0, 1.0));                                // bottom-right
  
  // Square grid
  vec2 squareUV = uv / squareSize;
  vec2 squareCoord = floor(squareUV);
  vec2 squareFract = fract(squareUV);
  
  // Sample color at square center
  vec2 sampleUV = (squareCoord + 0.5) * squareSize;
  vec4 baseColor = texture(u_input, clamp(sampleUV, 0.0, 1.0));
  
  // Add color variation per square
  float colorVar = (hash(squareCoord) - 0.5) * 0.3;
  vec3 squareColor = baseColor.rgb + vec3(colorVar);
  
  // Relief shading
  float edgeDist = min(squareFract.x, squareFract.y);
  edgeDist = min(edgeDist, min(1.0 - squareFract.x, 1.0 - squareFract.y));
  float shade = smoothstep(0.0, 0.05, edgeDist);
  
  // Apply relief based on light direction
  float dx = squareFract.x - 0.5;
  float dy = squareFract.y - 0.5;
  float reliefShade = (dx * lightDir.x + dy * lightDir.y) * relief * 0.5;
  
  vec3 result = squareColor * (1.0 - shade * 0.3) + vec3(reliefShade);
  
  fragColor = vec4(clamp(result, 0.0, 1.0), baseColor.a);
}
`;

export const STAINED_GLASS_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_cellSize;
uniform float u_borderThickness;
uniform float u_lightIntensity;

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

// Voronoi for stained glass cells
vec2 voronoi(vec2 uv, float cellSize) {
  vec2 g = floor(uv * cellSize);
  vec2 f = fract(uv * cellSize);
  float minDist = 1.0;
  vec2 cellCenter = vec2(0.0);
  vec2 cellColor = vec2(0.0);
  
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      vec2 neighbor = vec2(float(x), float(y));
      vec2 point = hash(g + neighbor) * 2.0 - 1.0;
      float dist = distance(f, point + neighbor);
      if (dist < minDist) {
        minDist = dist;
        cellCenter = point + neighbor;
        cellColor = hash(g + neighbor + vec2(100.0)) * 2.0 - 1.0;
      }
    }
  }
  
  return vec2(minDist, hash(g + cellCenter * 10.0));
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  
  float cellSize = max(2.0, u_cellSize) * 0.05;
  float borderThickness = u_borderThickness * 0.005;
  float lightIntensity = u_lightIntensity / 10.0;
  
  // Voronoi cells
  vec2 vor = voronoi(uv, cellSize);
  float dist = vor.x;
  float cellID = vor.y;
  
  // Border mask
  float border = step(borderThickness, dist);
  
  // Sample color at cell center (approximate)
  vec2 cellUV = uv + normalize(uv - (floor(uv * cellSize) + 0.5) / cellSize) * dist * 0.5;
  vec4 baseColor = texture(u_input, clamp(cellUV, 0.0, 1.0));
  
  // Color variation per cell
  float hueShift = sin(cellID * 100.0) * 0.1;
  vec3 cellColor = baseColor.rgb;
  
  // Apply hue shift
  float h = atan(cellColor.g - cellColor.b, 2.0 * cellColor.r - cellColor.g - cellColor.b) / 3.14159;
  float s = 1.0 - 3.0 * min(min(cellColor.r, cellColor.g), cellColor.b) / (cellColor.r + cellColor.g + cellColor.b + 1e-10);
  float v = max(max(cellColor.r, cellColor.g), cellColor.b);
  h += hueShift;
  
  // HSV to RGB
  vec3 rgb = vec3(0.0);
  float c = v * s;
  float x = c * (1.0 - abs(mod(h * 6.0, 2.0) - 1.0));
  float m = v - c;
  float hMod = mod(h * 6.0, 6.0);
  if (hMod < 1.0) rgb = vec3(c, x, 0.0);
  else if (hMod < 2.0) rgb = vec3(x, c, 0.0);
  else if (hMod < 3.0) rgb = vec3(0.0, c, x);
  else if (hMod < 4.0) rgb = vec3(0.0, x, c);
  else if (hMod < 5.0) rgb = vec3(x, 0.0, c);
  else rgb = vec3(c, 0.0, x);
  rgb += vec3(m);
  
  cellColor = rgb;
  
  // Combine cell color with border
  vec3 borderColor = vec3(0.1);
  vec3 result = mix(borderColor, cellColor, border);
  
  // Add lighting on borders
  float borderHighlight = (1.0 - border) * lightIntensity * 0.2;
  result += vec3(borderHighlight);
  
  fragColor = vec4(clamp(result, 0.0, 1.0), baseColor.a);
}
`;

export const TEXTURIZER_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform sampler2D u_texture;
uniform int u_textureType; // 0=brick, 1=burlap, 2=canvas, 3=sandstone, 4=custom
uniform float u_scaling;
uniform float u_relief;
uniform int u_light;
uniform bool u_invert;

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

// Built-in texture patterns
float texturePattern(vec2 uv, int type) {
  float scale = 100.0;
  
  if (type == 0) {
    // Brick
    vec2 brickUV = uv * scale * 0.5;
    vec2 brickFract = fract(brickUV);
    vec2 brickCoord = floor(brickUV);
    // Alternate rows
    float row = mod(brickCoord.y, 2.0);
    float edgeX = min(brickFract.x, 1.0 - brickFract.x);
    float edgeY = min(brickFract.y, 1.0 - brickFract.y);
    // Mortar lines
    float mortar = step(0.02, edgeX) * step(0.02, edgeY);
    return mortar;
  } else if (type == 1) {
    // Burlap: crosshatch weave
    float h = noise(vec2(uv.x * scale, uv.y * scale * 0.5));
    float v = noise(vec2(uv.x * scale * 0.5, uv.y * scale));
    return (h + v) * 0.5;
  } else if (type == 2) {
    // Canvas: fine weave
    float n = 0.0;
    n += noise(uv * scale) * 0.5;
    n += noise(uv * scale * 2.0) * 0.25;
    n += noise(uv * scale * 4.0) * 0.125;
    return n;
  } else if (type == 3) {
    // Sandstone: multi-octave
    float n = 0.0;
    n += noise(uv * scale * 0.5) * 0.5;
    n += noise(uv * scale) * 0.25;
    n += noise(uv * scale * 2.0) * 0.125;
    n += noise(uv * scale * 4.0) * 0.0625;
    return n;
  }
  return noise(uv * scale);
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

// Light direction
vec3 lightDir(int light) {
  if (light == 0) return normalize(vec3(-1.0, -1.0, 1.0));   // top-left
  if (light == 1) return normalize(vec3(1.0, -1.0, 1.0));    // top-right
  if (light == 2) return normalize(vec3(-1.0, 1.0, 1.0));    // bottom-left
  if (light == 3) return normalize(vec3(1.0, 1.0, 1.0));     // bottom-right
  if (light == 4) return normalize(vec3(0.0, -1.0, 1.0));    // top
  return normalize(vec3(0.0, 1.0, 1.0));                       // bottom
}

void main() {
  vec2 uv = v_texCoord;
  vec4 color = texture(u_input, uv);
  
  float scaling = u_scaling / 100.0;
  float relief = u_relief / 20.0;
  
  // Get texture pattern
  float texPattern;
  if (u_textureType == 4) {
    // Custom texture from aux input
    texPattern = luminance(texture(u_texture, uv).rgb);
  } else {
    texPattern = texturePattern(uv * scaling, u_textureType);
  }
  
  // Calculate normals from texture for relief
  vec2 texelSize = 1.0 / vec2(textureSize(u_input, 0));
  float hL = texturePattern((uv - vec2(texelSize.x, 0.0)) * scaling, u_textureType);
  float hR = texturePattern((uv + vec2(texelSize.x, 0.0)) * scaling, u_textureType);
  float hU = texturePattern((uv - vec2(0.0, texelSize.y)) * scaling, u_textureType);
  float hD = texturePattern((uv + vec2(0.0, texelSize.y)) * scaling, u_textureType);
  
  vec3 normal = normalize(vec3(hL - hR, hU - hD, 1.0 / relief));
  vec3 lDir = lightDir(u_light);
  
  float NdotL = max(dot(normal, lDir), 0.0);
  float shading = NdotL * relief;
  
  // Apply texture and relief
  vec3 result = color.rgb;
  
  if (u_invert) {
    texPattern = 1.0 - texPattern;
  }
  
  // Blend texture
  result = mix(result, vec3(texPattern), 0.3);
  
  // Apply relief shading
  result = result * (1.0 - relief * 0.5) + vec3(shading) * relief;
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

export const DIFFUSE_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform int u_mode; // 0=normal, 1=darken, 2=lighten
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
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  vec4 color = texture(u_input, uv);
  
  float amount = u_amount / 50.0 * 0.05;
  
  // Random offset based on noise
  vec2 offset = (noise(uv * 100.0) - 0.5) * 2.0 * amount;
  
  vec4 sampled;
  if (u_mode == 0) {
    // Normal: random displacement
    sampled = texture(u_input, clamp(uv + offset, 0.0, 1.0));
  } else if (u_mode == 1) {
    // Darken Only: only displace darker pixels
    float lum = luminance(color.rgb);
    float factor = smoothstep(0.0, 0.5, 1.0 - lum);
    sampled = texture(u_input, clamp(uv + offset * factor, 0.0, 1.0));
  } else {
    // Lighten Only: only displace lighter pixels
    float lum = luminance(color.rgb);
    float factor = smoothstep(0.0, 0.5, lum);
    sampled = texture(u_input, clamp(uv + offset * factor, 0.0, 1.0));
  }
  
  fragColor = vec4(clamp(sampled.rgb, 0.0, 1.0), sampled.a);
}
`;

export const EMBOSS_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_angle;
uniform float u_height;
uniform float u_amount;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  vec2 texelSize = 1.0 / vec2(textureSize(u_input, 0));
  
  float angleRad = u_angle * 3.14159 / 180.0;
  float cosA = cos(angleRad);
  float sinA = sin(angleRad);
  
  // Sample in emboss direction
  vec2 dir = vec2(cosA, sinA) * u_height * texelSize;
  vec4 color1 = texture(u_input, uv + dir);
  vec4 color2 = texture(u_input, uv - dir);
  
  // Emboss = difference between offset samples
  float diff = luminance(color1.rgb) - luminance(color2.rgb);
  float emboss = diff * u_amount / 100.0 + 0.5;
  
  vec3 result = vec3(emboss);
  
  fragColor = vec4(clamp(result, 0.0, 1.0), 1.0);
}
`;

export const FIND_EDGES_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  vec2 texelSize = 1.0 / vec2(textureSize(u_input, 0));
  
  // Sobel operator for edge detection
  vec2 offsets[4] = vec2[](
    vec2(-texelSize.x, -texelSize.y),
    vec2(0.0, -texelSize.y),
    vec2(texelSize.x, -texelSize.y),
    vec2(-texelSize.x, 0.0)
  );
  
  // 3x3 Sobel kernels
  float Gx = 0.0;
  float Gy = 0.0;
  
  // Top row
  Gx += luminance(texture(u_input, uv + vec2(-texelSize.x, -texelSize.y)).rgb) * -1.0;
  Gx += luminance(texture(u_input, uv + vec2(0.0, -texelSize.y)).rgb) * 0.0;
  Gx += luminance(texture(u_input, uv + vec2(texelSize.x, -texelSize.y)).rgb) * 1.0;
  
  // Middle row
  Gx += luminance(texture(u_input, uv + vec2(-texelSize.x, 0.0)).rgb) * -2.0;
  Gx += luminance(texture(u_input, uv + vec2(0.0, 0.0)).rgb) * 0.0;
  Gx += luminance(texture(u_input, uv + vec2(texelSize.x, 0.0)).rgb) * 2.0;
  
  // Bottom row
  Gx += luminance(texture(u_input, uv + vec2(-texelSize.x, texelSize.y)).rgb) * -1.0;
  Gx += luminance(texture(u_input, uv + vec2(0.0, texelSize.y)).rgb) * 0.0;
  Gx += luminance(texture(u_input, uv + vec2(texelSize.x, texelSize.y)).rgb) * 1.0;
  
  // Gy kernel
  Gy += luminance(texture(u_input, uv + vec2(-texelSize.x, -texelSize.y)).rgb) * -1.0;
  Gy += luminance(texture(u_input, uv + vec2(0.0, -texelSize.y)).rgb) * -2.0;
  Gy += luminance(texture(u_input, uv + vec2(texelSize.x, -texelSize.y)).rgb) * -1.0;
  
  Gy += luminance(texture(u_input, uv + vec2(-texelSize.x, 0.0)).rgb) * 0.0;
  Gy += luminance(texture(u_input, uv + vec2(0.0, 0.0)).rgb) * 0.0;
  Gy += luminance(texture(u_input, uv + vec2(texelSize.x, 0.0)).rgb) * 0.0;
  
  Gy += luminance(texture(u_input, uv + vec2(-texelSize.x, texelSize.y)).rgb) * 1.0;
  Gy += luminance(texture(u_input, uv + vec2(0.0, texelSize.y)).rgb) * 2.0;
  Gy += luminance(texture(u_input, uv + vec2(texelSize.x, texelSize.y)).rgb) * 1.0;
  
  float edge = sqrt(Gx * Gx + Gy * Gy);
  
  // Invert for find edges effect (black lines on white)
  vec3 result = vec3(1.0 - edge);
  
  fragColor = vec4(clamp(result, 0.0, 1.0), 1.0);
}
`;

export const EXTRUDE_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform int u_type; // 0=blocks, 1=pyramids
uniform float u_size;
uniform float u_depth;
uniform float u_randomSeed;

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
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  
  float size = max(2.0, u_size) * 0.01;
  float depth = u_depth / 100.0;
  float seed = u_randomSeed;
  
  // Block grid
  vec2 blockUV = uv / size;
  vec2 blockCoord = floor(blockUV);
  vec2 blockFract = fract(blockUV);
  
  // Random color per block
  float r = hash(blockCoord + vec2(seed, seed * 2.0));
  float g = hash(blockCoord + vec2(seed * 3.0, seed * 4.0));
  float b = hash(blockCoord + vec2(seed * 5.0, seed * 6.0));
  
  vec3 blockColor = vec3(r, g, b);
  
  // Determine if we're on block edge (for pyramid effect)
  float edgeDist = min(blockFract.x, blockFract.y);
  edgeDist = min(edgeDist, min(1.0 - blockFract.x, 1.0 - blockFract.y));
  edgeDist /= size * 50.0; // Normalize
  
  vec3 result;
  if (u_type == 0) {
    // Blocks: solid color
    result = blockColor;
  } else {
    // Pyramids: gradient from center
    float pyramid = 1.0 - edgeDist * 2.0;
    pyramid = clamp(pyramid, 0.0, 1.0);
    vec3 centerColor = texture(u_input, (blockCoord + 0.5) * size).rgb;
    result = mix(blockColor, centerColor, pyramid);
  }
  
  // Add depth shading
  float shade = (1.0 - edgeDist) * depth;
  result = result * (1.0 - shade) + vec3(shade * 0.5);
  
  fragColor = vec4(clamp(result, 0.0, 1.0), 1.0);
}
`;

export const GLOWING_EDGES_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_edgeWidth;
uniform float u_edgeBrightness;
uniform float u_smoothness;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  vec2 texelSize = 1.0 / vec2(textureSize(u_input, 0));
  
  // Sobel edge detection
  float Gx = 0.0;
  float Gy = 0.0;
  
  mat3 sobelX = mat3(
    -1.0, 0.0, 1.0,
    -2.0, 0.0, 2.0,
    -1.0, 0.0, 1.0
  );
  mat3 sobelY = mat3(
    -1.0, -2.0, -1.0,
    0.0, 0.0, 0.0,
    1.0, 2.0, 1.0
  );
  
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      vec2 offset = vec2(float(x), float(y)) * texelSize;
      float lum = luminance(texture(u_input, uv + offset).rgb);
      int idx = (y + 1) * 3 + (x + 1);
      int row = idx / 3;
      int col = idx % 3;
      Gx += lum * sobelX[row][col];
      Gy += lum * sobelY[row][col];
    }
  }
  
  float edge = sqrt(Gx * Gx + Gy * Gy);
  
  // Edge width control
  float width = u_edgeWidth / 20.0 * 0.1;
  float smooth = u_smoothness / 15.0;
  
  // Glowing edge: bright neon color on black background
  float edgeMask = smoothstep(0.0, width * (1.0 + smooth), edge);
  float brightness = u_edgeBrightness / 50.0;
  
  // Neon color (cyan/magenta based on angle)
  float angle = atan(Gy, Gx);
  vec3 neonColor = vec3(
    0.5 + 0.5 * sin(angle),
    0.5 + 0.5 * sin(angle + 2.094),
    0.5 + 0.5 * sin(angle + 4.188)
  );
  
  vec3 result = vec3(0.0); // Black background
  result += neonColor * edgeMask * brightness;
  
  fragColor = vec4(clamp(result, 0.0, 1.0), 1.0);
}
`;

export const OIL_PAINT_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_stylization;
uniform float u_cleanliness;
uniform float u_scale;
uniform float u_bristleDetail;
uniform float u_angularDirection;
uniform float u_shine;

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
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  vec4 color = texture(u_input, uv);
  vec2 texelSize = 1.0 / vec2(textureSize(u_input, 0));
  
  float scale = max(0.1, u_scale) * 0.01;
  float stylization = max(1.0, u_stylization) * 0.5;
  float cleanliness = max(1.0, u_cleanliness) * 0.1;
  float bristleDetail = max(0.0, u_bristleDetail) * 0.1;
  float angle = u_angularDirection * 3.14159 / 180.0;
  float shine = u_shine;
  
  // Brush direction
  vec2 brushDir = vec2(cos(angle), sin(angle));
  
  // Sample neighborhood for oil paint effect
  vec3 sumColor = vec3(0.0);
  float sumWeight = 0.0;
  
  int radius = int(stylization * 3.0 + 1.0);
  
  for (int y = -3; y <= 3; y++) {
    for (int x = -3; x <= 3; x++) {
      if (x*x + y*y > radius*radius) continue;
      
      vec2 offset = vec2(float(x), float(y)) * texelSize * scale;
      vec4 sample = texture(u_input, uv + offset);
      float sampleLum = luminance(sample.rgb);
      float centerLum = luminance(color.rgb);
      
      // Weight based on color similarity (cleanliness)
      float diff = abs(sampleLum - centerLum);
      float weight = exp(-diff * cleanliness * 50.0);
      
      // Brush direction influence
      vec2 dirToSample = normalize(offset);
      float brushAlign = max(0.0, dot(dirToSample, brushDir));
      weight *= 0.5 + brushAlign * 0.5;
      
      sumColor += sample.rgb * weight;
      sumWeight += weight;
    }
  }
  
  vec3 result = sumWeight > 0.0 ? sumColor / sumWeight : color.rgb;
  
  // Bristle detail: add noise
  if (bristleDetail > 0.0) {
    float bristleNoise = (noise(uv * 200.0) - 0.5) * 2.0 * bristleDetail;
    result += vec3(bristleNoise * 0.05);
  }
  
  // Shine highlight
  if (shine > 0.0) {
    float highlight = pow(luminance(result), 2.0) * shine;
    result += vec3(highlight * 0.3);
  }
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

export const SOLARIZE_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_threshold;

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  vec4 color = texture(u_input, uv);
  
  float threshold = u_threshold / 255.0;
  float lum = luminance(color.rgb);
  
  // Solarize: invert pixels above threshold
  float solarized = lum < threshold ? lum : 1.0 - lum;
  
  vec3 result = color.rgb * (solarized / max(lum, 0.001));
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

export const TILES_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform int u_numTiles;
uniform float u_maxOffset;
uniform int u_fillEmpty;
uniform float u_randomSeed;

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
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  vec4 color = texture(u_input, uv);
  
  int numTiles = max(1, u_numTiles);
  float maxOffset = u_maxOffset / 50.0 * 0.1;
  float seed = u_randomSeed;
  
  // Tile grid
  vec2 tileUV = uv * float(numTiles);
  vec2 tileCoord = floor(tileUV);
  vec2 tileFract = fract(tileUV);
  
  // Random offset per tile
  vec2 tileSeed = tileCoord + vec2(seed, seed * 2.0);
  float offsetX = (hash(tileSeed) - 0.5) * 2.0 * maxOffset;
  float offsetY = (hash(tileSeed + vec2(100.0, 0.0)) - 0.5) * 2.0 * maxOffset;
  
  vec2 sampleUV = (tileCoord + tileFract + vec2(offsetX, offsetY)) / float(numTiles);
  
  vec4 result;
  if (sampleUV.x < 0.0 || sampleUV.x > 1.0 || sampleUV.y < 0.0 || sampleUV.y > 1.0) {
    // Outside bounds - apply fill mode
    if (u_fillEmpty == 0) {
      // Background color (black)
      result = vec4(0.0, 0.0, 0.0, 1.0);
    } else if (u_fillEmpty == 1) {
      // Foreground color (white)
      result = vec4(1.0, 1.0, 1.0, 1.0);
    } else if (u_fillEmpty == 2) {
      // Inverse image
      vec4 inverse = texture(u_input, clamp(uv, 0.0, 1.0));
      result = vec4(1.0 - inverse.rgb, inverse.a);
    } else {
      // No fill - transparent
      result = vec4(0.0, 0.0, 0.0, 0.0);
    }
  } else {
    result = texture(u_input, sampleUV);
  }
  
  fragColor = vec4(clamp(result.rgb, 0.0, 1.0), result.a);
}
`;

export const TRACE_CONTOUR_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_level;
uniform int u_edgeType; // 0=lower, 1=upper

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  vec4 color = texture(u_input, uv);
  
  float level = u_level / 255.0;
  float lum = luminance(color.rgb);
  
  // Trace contour: create contour line at specific brightness level
  float edge = 0.0;
  if (u_edgeType == 0) {
    // Lower: contour where brightness crosses level from below
    edge = smoothstep(level - 0.02, level + 0.02, lum) * (1.0 - smoothstep(level - 0.01, level + 0.01, lum));
  } else {
    // Upper: contour where brightness crosses level from above
    edge = smoothstep(level - 0.02, level + 0.02, 1.0 - lum) * (1.0 - smoothstep(level - 0.01, level + 0.01, 1.0 - lum));
  }
  
  // Contour lines: black lines on white background
  vec3 result = vec3(1.0 - edge);
  
  fragColor = vec4(clamp(result, 0.0, 1.0), 1.0);
}
`;

export const WIND_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform int u_method; // 0=wind, 1=blast, 2=stagger
uniform int u_direction; // 0=from-left, 1=from-right
uniform float u_strength;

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
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  vec4 color = texture(u_input, uv);
  
  float strength = u_strength / 50.0 * 0.1;
  int dir = u_direction;
  
  vec3 result = color.rgb;
  
  if (u_method == 0) {
    // Wind: horizontal streaks
    for (int i = 1; i <= 10; i++) {
      float offset = float(i) * strength;
      float sampleX = dir == 0 ? uv.x - offset : uv.x + offset;
      if (sampleX >= 0.0 && sampleX <= 1.0) {
        vec4 sample = texture(u_input, vec2(sampleX, uv.y));
        float weight = exp(-float(i) * 0.3);
        result += sample.rgb * weight * 0.1;
      }
    }
  } else if (u_method == 1) {
    // Blast: stronger, shorter streaks
    for (int i = 1; i <= 5; i++) {
      float offset = float(i) * strength * 2.0;
      float sampleX = dir == 0 ? uv.x - offset : uv.x + offset;
      if (sampleX >= 0.0 && sampleX <= 1.0) {
        vec4 sample = texture(u_input, vec2(sampleX, uv.y));
        float weight = exp(-float(i) * 0.5);
        result += sample.rgb * weight * 0.2;
      }
    }
  } else {
    // Stagger: alternating offset per row
    float stagger = hash(vec2(0.0, uv.y * 100.0)) * strength;
    for (int i = 1; i <= 8; i++) {
      float offset = float(i) * strength + stagger;
      float sampleX = dir == 0 ? uv.x - offset : uv.x + offset;
      if (sampleX >= 0.0 && sampleX <= 1.0) {
        vec4 sample = texture(u_input, vec2(sampleX, uv.y));
        float weight = exp(-float(i) * 0.4);
        result += sample.rgb * weight * 0.15;
      }
    }
  }
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

export const COLOR_HALFTONE_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_maxRadius;
uniform float u_channel1Angle;
uniform float u_channel2Angle;
uniform float u_channel3Angle;
uniform float u_channel4Angle;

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
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

// Halftone pattern for a single channel
float halftone(vec2 uv, float angle, float radius) {
  float a = angle * 3.14159 / 180.0;
  vec2 rotated = vec2(
    cos(a) * uv.x - sin(a) * uv.y,
    sin(a) * uv.x + cos(a) * uv.y
  );
  float dist = abs(rotated.y);
  return smoothstep(radius * 0.5, radius, dist);
}

void main() {
  vec2 uv = v_texCoord;
  vec4 color = texture(u_input, uv);
  
  float maxRadius = u_maxRadius * 0.01;
  
  // CMYK channels
  vec3 cmyk = vec3(
    1.0 - color.r,
    1.0 - color.g,
    1.0 - color.b
  );
  float k = min(min(cmyk.r, cmyk.g), cmyk.b);
  cmyk = (cmyk - k) / (1.0 - k + 0.001);
  
  // Halftone for each channel
  float r = halftone(uv, u_channel1Angle, maxRadius);
  float g = halftone(uv, u_channel2Angle, maxRadius);
  float b = halftone(uv, u_channel3Angle, maxRadius);
  float kChan = halftone(uv, u_channel4Angle, maxRadius);
  
  // Threshold to create dots
  float threshold = 0.5;
  float dotR = step(threshold, r) * cmyk.r;
  float dotG = step(threshold, g) * cmyk.g;
  float dotB = step(threshold, b) * cmyk.b;
  float dotK = step(threshold, kChan) * k;
  
  // Combine channels
  float cyan = dotR;
  float magenta = dotG;
  float yellow = dotB;
  float black = dotK;
  
  // Convert back to RGB
  vec3 result = vec3(
    1.0 - min(1.0, cyan + black),
    1.0 - min(1.0, magenta + black),
    1.0 - min(1.0, yellow + black)
  );
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

export const CRYSTALLIZE_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_cellSize;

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
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

// Voronoi diagram for crystallize effect
vec2 voronoi(vec2 uv, float cellSize) {
  vec2 g = floor(uv * cellSize);
  vec2 f = fract(uv * cellSize);
  float minDist = 1.0;
  vec2 nearest = vec2(0.0);
  
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      vec2 neighbor = vec2(float(x), float(y));
      vec2 point = hash(g + neighbor) * 2.0 - 1.0;
      float dist = distance(f, point + neighbor);
      if (dist < minDist) {
        minDist = dist;
        nearest = point + neighbor;
      }
    }
  }
  
  return vec2(minDist, hash(g + nearest * 10.0));
}

void main() {
  vec2 uv = v_texCoord;
  
  float cellSize = max(3.0, u_cellSize) * 0.01;
  
  vec2 vor = voronoi(uv, cellSize);
  float dist = vor.x;
  float cellID = vor.y;
  
  // Sample color at cell center
  vec2 cellCenter = (floor(uv * cellSize) + 0.5) / cellSize;
  vec4 cellColor = texture(u_input, clamp(cellCenter, 0.0, 1.0));
  
  // Add slight variation per cell
  float var = (cellID - 0.5) * 0.1;
  vec3 result = cellColor.rgb + vec3(var * 0.05);
  
  fragColor = vec4(clamp(result, 0.0, 1.0), cellColor.a);
}
`;

export const FACET_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_cellSize;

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
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  
  float cellSize = max(3.0, u_cellSize) * 0.01;
  
  // Grid-based averaging (block clumping)
  vec2 gridUV = uv / cellSize;
  vec2 gridCoord = floor(gridUV);
  vec2 gridFract = fract(gridUV);
  
  // Sample color at grid center
  vec2 sampleUV = (gridCoord + 0.5) * cellSize;
  vec4 color = texture(u_input, clamp(sampleUV, 0.0, 1.0));
  
  // Add subtle variation
  float var = (hash(gridCoord) - 0.5) * 0.05;
  vec3 result = color.rgb + vec3(var);
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

export const FRAGMENT_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_horizontalOffset;
uniform float u_verticalOffset;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  vec4 color = texture(u_input, uv);
  
  float hOffset = u_horizontalOffset / 100.0 * 0.5;
  float vOffset = u_verticalOffset / 100.0 * 0.5;
  
  // 4 copies: original + 3 offsets
  vec4 c1 = texture(u_input, clamp(uv + vec2(hOffset, vOffset), 0.0, 1.0));
  vec4 c2 = texture(u_input, clamp(uv + vec2(-hOffset, vOffset), 0.0, 1.0));
  vec4 c3 = texture(u_input, clamp(uv + vec2(hOffset, -vOffset), 0.0, 1.0));
  vec4 c4 = texture(u_input, clamp(uv + vec2(-hOffset, -vOffset), 0.0, 1.0));
  
  // Average all 4 copies
  vec3 result = (color.rgb + c1.rgb + c2.rgb + c3.rgb + c4.rgb) / 5.0;
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

export const MEZZOTINT_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform int u_type;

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

// FBM for mezzotint patterns
float fbm(vec2 uv, int octaves) {
  float value = 0.0;
  float amplitude = 0.5;
  for (int i = 0; i < 4; i++) {
    if (i >= octaves) break;
    value += amplitude * noise(uv);
    amplitude *= 0.5;
    uv *= 2.0;
  }
  return value;
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  vec4 color = texture(u_input, uv);
  float lum = luminance(color.rgb);
  
  float pattern = 0.0;
  
  if (u_type == 0) {
    // Fine dots
    pattern = step(0.5 + lum * 0.3, noise(uv * 200.0));
  } else if (u_type == 1) {
    // Medium dots
    pattern = step(0.5 + lum * 0.3, noise(uv * 100.0));
  } else if (u_type == 2) {
    // Grainy dots
    pattern = step(0.5 + lum * 0.3, fbm(uv * 80.0, 3));
  } else if (u_type == 3) {
    // Coarse dots
    pattern = step(0.5 + lum * 0.3, noise(uv * 40.0));
  } else if (u_type == 4) {
    // Short lines
    float line = noise(vec2(uv.x * 100.0, uv.y * 10.0));
    pattern = step(0.5 + lum * 0.3, line);
  } else if (u_type == 5) {
    // Medium lines
    float line = noise(vec2(uv.x * 50.0, uv.y * 5.0));
    pattern = step(0.5 + lum * 0.3, line);
  } else if (u_type == 6) {
    // Long lines
    float line = noise(vec2(uv.x * 20.0, uv.y * 2.0));
    pattern = step(0.5 + lum * 0.3, line);
  } else {
    // Short strokes
    float stroke = noise(uv * 150.0);
    pattern = step(0.5 + lum * 0.3, stroke);
  }
  
  // Mezzotint: pattern controls B&W
  vec3 result = mix(vec3(0.0), vec3(1.0), pattern);
  
  // Blend with original based on luminance
  result = mix(result, color.rgb, 0.3);
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

export const MOSAIC_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_cellSize;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  
  float cellSize = max(2.0, u_cellSize) * 0.01;
  
  // Grid-based sampling
  vec2 gridUV = uv / cellSize;
  vec2 gridCoord = floor(gridUV);
  
  // Sample color at grid center
  vec2 sampleUV = (gridCoord + 0.5) * cellSize;
  vec4 color = texture(u_input, clamp(sampleUV, 0.0, 1.0));
  
  fragColor = vec4(clamp(color.rgb, 0.0, 1.0), color.a);
}
`;

export const POINTILLIZE_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_cellSize;
uniform vec3 u_backgroundColor;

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
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  
  float cellSize = max(3.0, u_cellSize) * 0.01;
  vec3 bgColor = u_backgroundColor / 255.0;
  
  // Voronoi cells for pointillize
  vec2 cellUV = uv / cellSize;
  vec2 cellCoord = floor(cellUV);
  vec2 cellFract = fract(cellUV);
  
  // Find nearest cell center
  float minDist = 1.0;
  vec2 nearestCenter = vec2(0.5);
  
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      vec2 neighbor = vec2(float(x), float(y));
      vec2 center = cellCoord + neighbor + 0.5;
      float dist = distance(cellFract, neighbor + 0.5);
      if (dist < minDist) {
        minDist = dist;
        nearestCenter = center;
      }
    }
  }
  
  // Sample color at cell center
  vec2 sampleUV = nearestCenter * cellSize;
  vec4 cellColor = texture(u_input, clamp(sampleUV, 0.0, 1.0));
  
  // Create dot at cell center
  float distToCenter = distance(cellFract, 0.5);
  float dotRadius = 0.35;
  float dot = smoothstep(dotRadius, dotRadius - 0.05, distToCenter);
  
  // Background with dots
  vec3 result = mix(bgColor, cellColor.rgb, dot);
  
  fragColor = vec4(clamp(result, 0.0, 1.0), 1.0);
}
`;

export const CLOUDS_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_scale;
uniform float u_detail;
uniform float u_randomSeed;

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

// FBM for cloud noise
float fbm(vec2 uv, int octaves, float detail) {
  float value = 0.0;
  float amplitude = 0.5;
  float frequency = 1.0;
  for (int i = 0; i < 5; i++) {
    if (i >= octaves) break;
    value += amplitude * noise(uv * frequency);
    amplitude *= detail;
    frequency *= 2.0;
  }
  return value;
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  
  float scale = max(10.0, u_scale) * 0.01;
  float detail = max(1.0, u_detail) / 15.0;
  float seed = u_randomSeed;
  
  // Generate cloud pattern using FBM
  float clouds = fbm(uv * scale + vec2(seed, seed * 2.0), int(detail * 6.0 + 1.0), detail + 0.5);
  
  // Normalize and apply contrast
  clouds = smoothstep(0.3, 0.7, clouds);
  
  // Clouds are grayscale - blend with source or output directly
  vec3 result = vec3(clouds);
  
  fragColor = vec4(clamp(result, 0.0, 1.0), 1.0);
}
`;

export const DIFFERENCE_CLOUDS_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform int u_iterations;
uniform float u_scale;
uniform float u_randomSeed;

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

// FBM for cloud noise
float fbm(vec2 uv, int octaves, float detail) {
  float value = 0.0;
  float amplitude = 0.5;
  float frequency = 1.0;
  for (int i = 0; i < 5; i++) {
    if (i >= octaves) break;
    value += amplitude * noise(uv * frequency);
    amplitude *= detail;
    frequency *= 2.0;
  }
  return value;
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  vec4 color = texture(u_input, uv);
  
  float scale = max(10.0, u_scale) * 0.01;
  float detail = 0.5;
  float seed = u_randomSeed;
  
  vec3 result = color.rgb;
  
  // Apply multiple difference cloud iterations
  for (int i = 0; i < 10; i++) {
    if (i >= u_iterations) break;
    
    float iterSeed = seed + float(i) * 100.0;
    float clouds1 = fbm(uv * scale + vec2(iterSeed, iterSeed * 2.0), 6, detail);
    float clouds2 = fbm(uv * scale + vec2(iterSeed * 3.0, iterSeed * 4.0), 6, detail);
    
    // Difference clouds: subtract and blend
    float diff = abs(clouds1 - clouds2);
    diff = smoothstep(0.2, 0.8, diff);
    
    // Blend with current result
    result = mix(result, vec3(diff), 0.5);
  }
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

export const FIBERS_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_variance;
uniform float u_strength;
uniform float u_randomSeed;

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
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  vec4 color = texture(u_input, uv);
  
  float variance = max(1.0, u_variance) * 0.01;
  float strength = max(1.0, u_strength) * 0.1;
  float seed = u_randomSeed;
  
  // Generate horizontal fiber pattern
  float fibers = 0.0;
  
  // Base noise stretched horizontally
  vec2 fiberUV = vec2(uv.x * 10.0, uv.y * 200.0);
  fiberUV += vec2(seed * 0.01, seed * 0.02);
  
  // Multiple octaves for fiber texture
  for (int i = 0; i < 4; i++) {
    float freq = float(i + 1) * variance * 50.0;
    float amp = 1.0 / float(i + 1);
    fibers += noise(fiberUV * freq) * amp;
  }
  
  fibers = fibers / 2.0 + 0.5;
  
  // Add variance variation
  fibers += (noise(uv * 50.0 + vec2(seed * 0.1)) - 0.5) * variance * 0.5;
  fibers = clamp(fibers, 0.0, 1.0);
  
  // Apply strength
  vec3 result = color.rgb + (vec3(fibers) - 0.5) * strength;
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

export const LENS_FLARE_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_brightness;
uniform int u_lensType;
uniform vec2 u_center;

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
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  vec4 color = texture(u_input, uv);
  
  float brightness = u_brightness / 100.0;
  vec2 center = u_center;
  
  // Lens flare simulation - simple halo and ring effects
  vec2 toCenter = uv - center;
  float dist = length(toCenter);
  float maxDist = length(vec2(0.5));
  float normalizedDist = dist / maxDist;
  
  // Main flare ring
  float ring1 = smoothstep(0.3, 0.32, normalizedDist);
  float ring2 = smoothstep(0.45, 0.47, normalizedDist);
  float ring3 = smoothstep(0.65, 0.67, normalizedDist);
  
  // Central glow
  float glow = 1.0 - smoothstep(0.0, 0.15, normalizedDist);
  
  // Lens type variation
  float lensFactor = float(u_lensType) / 3.0 + 1.0;
  
  vec3 flareColor = vec3(1.0, 0.8, 0.5) * brightness * lensFactor;
  
  // Combine flare elements
  float flare = glow * 0.8 + ring1 * 0.5 + ring2 * 0.3 + ring3 * 0.2;
  flare *= (1.0 - normalizedDist);
  
  vec3 result = color.rgb + flareColor * flare;
  
  // Add some random streaks
  float streak = noise(toCenter * 50.0) * 0.1 * flare;
  result += vec3(streak);
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

export const LIGHTING_EFFECTS_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform sampler2D u_texture;
uniform int u_style;
uniform int u_lightType;
uniform float u_intensity;
uniform float u_focus;
uniform float u_gloss;
uniform float u_material;
uniform float u_exposure;
uniform float u_ambience;
uniform int u_textureChannel;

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
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  vec4 color = texture(u_input, uv);
  vec4 texColor = texture(u_texture, uv);
  
  float intensity = u_intensity / 100.0;
  float focus = u_focus / 100.0;
  float gloss = u_gloss / 100.0;
  float material = u_material / 100.0;
  float exposure = u_exposure / 100.0;
  float ambience = u_ambience / 100.0;
  
  // Simple lighting simulation based on style
  float light = 0.0;
  vec2 center = vec2(0.5);
  float dist = distance(uv, center);
  
  if (u_lightType == 0) {
    // Spot light
    light = smoothstep(0.8, 0.0, dist * (1.0 - focus * 0.5));
  } else if (u_lightType == 1) {
    // Omni light
    light = 1.0 - dist * (1.0 - focus * 0.3);
  } else {
    // Directional
    light = uv.y * (1.0 - focus * 0.5) + 0.5;
  }
  
  // Apply texture channel if specified
  float textureVal = 0.0;
  if (u_textureChannel == 1) textureVal = texColor.r;
  else if (u_textureChannel == 2) textureVal = texColor.g;
  else if (u_textureChannel == 3) textureVal = texColor.b;
  else if (u_textureChannel == 4) textureVal = texColor.a;
  
  // Combine lighting
  float finalLight = light * (1.0 + material * 0.5) + ambience * 0.3;
  finalLight = pow(finalLight, 1.0 + gloss * 0.5);
  
  // Exposure adjustment
  finalLight *= 1.0 + exposure * 0.5;
  
  // Add texture bump
  if (u_textureChannel > 0) {
    finalLight *= 1.0 + textureVal * 0.3;
  }
  
  vec3 result = color.rgb * finalLight;
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

export const FLAME_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform int u_flameType;
uniform float u_width;
uniform float u_height;
uniform float u_detail;
uniform float u_turbulence;
uniform float u_jaggedness;
uniform float u_complexity;
uniform float u_align;
uniform float u_randomSeed;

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

// FBM for flame noise
float fbm(vec2 uv, int octaves) {
  float value = 0.0;
  float amplitude = 0.5;
  for (int i = 0; i < 4; i++) {
    if (i >= octaves) break;
    value += amplitude * noise(uv);
    amplitude *= 0.5;
    uv *= 2.0;
  }
  return value;
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  vec4 color = texture(u_input, uv);
  
  float seed = u_randomSeed;
  float width = max(1.0, u_width) * 0.01;
  float height = max(1.0, u_height) * 0.01;
  float detail = u_detail / 100.0;
  float turbulence = u_turbulence / 100.0;
  float jaggedness = u_jaggedness / 100.0;
  float complexity = u_complexity / 100.0;
  float align = u_align / 100.0;
  
  // Normalize to flame coordinate space
  float flameY = uv.y / height;
  float flameX = (uv.x - 0.5) / width;
  
  // Base flame shape
  float flameShape = 1.0 - flameY;
  flameShape = pow(flameShape, 2.0);
  
  // Add turbulence
  float turb = fbm(vec2(flameX * 10.0 + seed, flameY * 20.0), int(complexity * 4.0 + 1.0));
  float jagged = fbm(vec2(flameX * 50.0, flameY * 10.0 + seed * 2.0), 3);
  
  // Combine turbulence
  float offset = (turb - 0.5) * turbulence + (jagged - 0.5) * jaggedness;
  float flame = flameShape - abs(flameX - offset * 0.5) * 2.0;
  
  // Add detail
  float detailNoise = fbm(vec2(flameX * 100.0 + seed, flameY * 50.0), 3);
  flame += (detailNoise - 0.5) * detail * 0.5;
  
  // Apply alignment
  flame *= align + 0.5;
  
  flame = clamp(flame, 0.0, 1.0);
  
  // Flame color gradient (blue -> yellow -> white)
  vec3 flameColor;
  float t = 1.0 - flameY;
  if (t < 0.33) {
    flameColor = mix(vec3(0.0, 0.0, 0.5), vec3(1.0, 0.5, 0.0), t * 3.0);
  } else if (t < 0.66) {
    flameColor = mix(vec3(1.0, 0.5, 0.0), vec3(1.0, 1.0, 0.5), (t - 0.33) * 3.0);
  } else {
    flameColor = mix(vec3(1.0, 1.0, 0.5), vec3(1.0, 1.0, 1.0), (t - 0.66) * 3.0);
  }
  
  vec3 result = color.rgb + flameColor * flame;
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

export const PICTURE_FRAME_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform sampler2D u_frame;
uniform int u_frameImage;
uniform float u_size;
uniform float u_margin;
uniform int u_arrangement;
uniform vec3 u_color;
uniform bool u_flip;
uniform bool u_rotate;
uniform bool u_invert;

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
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  vec4 color = texture(u_input, uv);
  vec4 frameColor = texture(u_frame, uv);
  
  float size = max(1.0, u_size) / 100.0;
  float margin = u_margin / 100.0;
  vec3 frameTint = u_color / 255.0;
  
  // Frame border area
  float innerLeft = margin;
  float innerRight = 1.0 - margin;
  float innerTop = margin;
  float innerBottom = 1.0 - margin;
  
  // Check if in frame border
  bool inBorder = uv.x < innerLeft || uv.x > innerRight || uv.y < innerTop || uv.y > innerBottom;
  
  vec3 result = color.rgb;
  
  if (inBorder) {
    // Apply frame pattern
    vec2 frameUV = uv / size;
    if (u_flip) frameUV.x = 1.0 - frameUV.x;
    if (u_rotate) frameUV = vec2(frameUV.y, frameUV.x);
    
    // Different frame patterns based on type
    float pattern = 0.0;
    if (u_frameImage == 0) {
      // Standard
      pattern = noise(frameUV * 50.0);
    } else if (u_frameImage == 1) {
      // Sculpted
      pattern = noise(frameUV * 30.0) * 0.5 + noise(frameUV * 60.0) * 0.5;
    } else if (u_frameImage == 2) {
      // Floral
      pattern = abs(sin(frameUV.x * 100.0) * cos(frameUV.y * 100.0));
    } else if (u_frameImage == 3) {
      // Rope
      pattern = abs(sin(frameUV.x * 200.0)) * abs(cos(frameUV.y * 200.0));
    } else if (u_frameImage == 4) {
      // Tile
      pattern = step(0.5, fract(frameUV.x) * 2.0) * step(0.5, fract(frameUV.y) * 2.0);
    } else {
      // Vintage
      pattern = noise(frameUV * 20.0) * noise(frameUV * 40.0);
    }
    
    if (u_invert) pattern = 1.0 - pattern;
    
    // Apply arrangement
    if (u_arrangement == 1) {
      // Stretch - already handled by frameUV
    } else if (u_arrangement == 2) {
      // Fit - scale to fit
    } else if (u_arrangement == 3) {
      // Center
      frameUV = (uv - 0.5) * 2.0;
    }
    
    result = mix(result, frameColor.rgb * frameTint, pattern * 0.7);
  }
  
  if (u_invert) {
    result = 1.0 - result;
  }
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

export const TREE_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_baseHeight;
uniform float u_baseWidth;
uniform float u_branchesHeight;
uniform float u_branchesCount;
uniform float u_leavesAmount;
uniform float u_leavesSize;
uniform float u_randomSeed;
uniform float u_variation;
uniform float u_lightingDirection;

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

// FBM for tree noise
float fbm(vec2 uv, int octaves) {
  float value = 0.0;
  float amplitude = 0.5;
  for (int i = 0; i < 4; i++) {
    if (i >= octaves) break;
    value += amplitude * noise(uv);
    amplitude *= 0.5;
    uv *= 2.0;
  }
  return value;
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  vec4 color = texture(u_input, uv);
  
  float seed = u_randomSeed;
  float baseHeight = u_baseHeight / 100.0;
  float baseWidth = u_baseWidth / 100.0;
  float branchesHeight = u_branchesHeight / 100.0;
  float branchesCount = u_branchesCount / 100.0;
  float leavesAmount = u_leavesAmount / 100.0;
  float leavesSize = u_leavesSize / 100.0;
  float variation = u_variation / 100.0;
  float lightAngle = u_lightingDirection * 3.14159 / 180.0;
  
  // Procedural tree generation
  float trunkWidth = baseWidth * 0.3;
  float trunkHeight = baseHeight * 0.6;
  
  // Trunk
  float trunkX = abs(uv.x - 0.5) / trunkWidth;
  float trunkY = 1.0 - uv.y / trunkHeight;
  float trunk = smoothstep(1.0, 0.9, trunkX) * smoothstep(1.0, 0.0, trunkY);
  
  // Branches
  float branches = 0.0;
  for (int i = 0; i < 5; i++) {
    float branchAngle = float(i) * 3.14159 / 5.0 + lightAngle;
    float branchDist = distance(uv, vec2(0.5 + cos(branchAngle) * 0.3, 0.3));
    float branchWidth = baseWidth * 0.15 * (1.0 + variation * hash(vec2(seed, float(i))));
    float branch = smoothstep(branchWidth, 0.0, branchDist) * (1.0 - uv.y / branchesHeight);
    branches += branch * (1.0 + variation * hash(vec2(seed * 2.0, float(i))));
  }
  
  branches = min(branches, 1.0) * branchesCount;
  
  // Leaves
  float leaves = 0.0;
  float leafNoise = fbm(uv * (100.0 + leavesSize * 100.0) + seed * 3.0, 3);
  leaves = smoothstep(0.5 - leavesAmount, 0.5 + leavesAmount, leafNoise);
  
  // Combine tree parts
  vec3 treeColor = mix(
    vec3(0.4, 0.2, 0.1), // trunk brown
    vec3(0.1, 0.4, 0.1), // leaves green
    leaves
  );
  
  float treeMask = max(trunk, branches);
  treeMask = max(treeMask, leaves * 0.5);
  
  // Lighting
  vec2 lightDir = vec2(cos(lightAngle), sin(lightAngle));
  vec2 treeNormal = normalize(vec2(uv.x - 0.5, uv.y - 0.5));
  float lighting = max(0.0, dot(treeNormal, lightDir)) * 0.5 + 0.5;
  
  vec3 result = mix(color.rgb, treeColor * lighting, treeMask);
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

export const FILTER_GALLERY_FRAGMENT = `#version 300 es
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
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  vec4 color = texture(u_input, uv);
  
  float amount = u_amount / 100.0;
  
  // Filter Gallery applies different artistic filters based on selection
  // This is a simplified version that applies a generic artistic effect
  // Full implementation would dispatch to specific filter shaders
  
  vec3 result = color.rgb;
  
  if (u_filterType == 0) {
    // Artistic filters
    if (u_selectedFilter == 0) {
      // Colored Pencil - crosshatch strokes
      float hatch = sin(uv.x * 50.0) * sin(uv.y * 50.0);
      hatch = smoothstep(0.3, 0.7, hatch);
      float edge = abs(luminance(color.rgb) - 0.5) * 2.0;
      result = mix(result, vec3(0.2, 0.2, 0.3), hatch * edge * amount);
    } else if (u_selectedFilter == 1) {
      // Cutout - posterize
      float levels = 6.0;
      result = floor(result * levels) / levels;
    } else if (u_selectedFilter == 2) {
      // Film Grain
      float grain = (noise(uv * 200.0) - 0.5) * 0.3 * amount;
      result += vec3(grain);
    } else {
      // Generic artistic effect
      result = mix(result, vec3(luminance(result)), amount * 0.5);
    }
  } else if (u_filterType == 1) {
    // Blur filters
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
    // Brush Strokes
    float brush = sin(uv.x * 30.0) * sin(uv.y * 30.0);
    brush = smoothstep(0.2, 0.8, brush);
    result = mix(result, vec3(0.9), brush * amount * 0.3);
  } else {
    // Default passthrough with amount
    result = mix(result, vec3(luminance(result)), amount * 0.3);
  }
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

export const ADAPTIVE_WIDE_ANGLE_FRAGMENT = `#version 300 es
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
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  vec4 color = texture(u_input, uv);
  
  // Adaptive Wide Angle Correction
  // Simulates lens correction for wide-angle lenses
  float amount = u_correctionAmount / 100.0;
  float scale = u_scale / 100.0;
  float focal = u_focalLength / 100.0;
  float crop = u_cropFactor;
  
  // Center of distortion
  vec2 center = vec2(0.5);
  vec2 delta = uv - center;
  
  // Radial distance
  float r = length(delta);
  float maxR = length(vec2(0.5)) * scale;
  float normalizedR = r / maxR;
  
  // Lens distortion model (simplified)
  // k1 and k2 are radial distortion coefficients
  float k1 = -0.5 * amount * (1.0 / focal);
  float k2 = 0.1 * amount * (1.0 / (focal * focal));
  
  float distortion = 1.0 + k1 * normalizedR * normalizedR + k2 * pow(normalizedR, 4.0);
  
  // Apply inverse distortion
  vec2 correctedUV = center + delta / distortion;
  
  // Apply crop factor
  correctedUV = center + (correctedUV - center) * crop;
  
  // Apply scale
  correctedUV = center + (correctedUV - center) * scale;
  
  // Sample with corrected coordinates
  vec4 result = texture(u_input, clamp(correctedUV, 0.0, 1.0));
  
  // Vignette correction
  if (u_asShotProfile) {
    float vignette = 1.0 - 0.3 * amount * smoothstep(0.7, 1.0, normalizedR);
    result.rgb *= vignette;
  }
  
  fragColor = vec4(clamp(result.rgb, 0.0, 1.0), result.a);
}
`;

export const SHADER_MAP: Record<string, string> = {
  'blend-mode': BLEND_MODE_FRAGMENT,
  levels: LEVELS_FRAGMENT,
  curves: CURVES_FRAGMENT,
  'brightness-contrast': BRIGHTNESS_CONTRAST_FRAGMENT,
  'hue-saturation': HUE_SATURATION_FRAGMENT,
  'color-balance': COLOR_BALANCE_FRAGMENT,
  vibrance: VIBRANCE_FRAGMENT,
  'selective-color': SELECTIVE_COLOR_FRAGMENT,
  'channel-mixer': CHANNEL_MIXER_FRAGMENT,
  'colored-pencil': COLORED_PENCIL_FRAGMENT,
  cutout: CUTOUT_FRAGMENT,
  'film-grain': FILM_GRAIN_FRAGMENT,
  'dry-brush': DRY_BRUSH_FRAGMENT,
  fresco: FRESCO_FRAGMENT,
  'neon-glow': NEON_GLOW_FRAGMENT,
  'paint-daubs': PAINT_DAUBS_FRAGMENT,
  'palette-knife': PALETTE_KNIFE_FRAGMENT,
  'plastic-wrap': PLASTIC_WRAP_FRAGMENT,
  'poster-edges': POSTER_EDGES_FRAGMENT,
  'rough-pastels': ROUGH_PASTELS_FRAGMENT,
  'smudge-stick': SMUDGE_STICK_FRAGMENT,
  sponge: SPONGE_FRAGMENT,
  underpainting: UNDERPAINTING_FRAGMENT,
  watercolor: WATERCOLOR_FRAGMENT,
  'accented-edges': ACCENTED_EDGES_FRAGMENT,
  'angled-strokes': ANGLED_STROKES_FRAGMENT,
  crosshatch: CROSSHATCH_FRAGMENT,
  'dark-strokes': DARK_STROKES_FRAGMENT,
  'ink-outlines': INK_OUTLINES_FRAGMENT,
  spatter: SPATTER_FRAGMENT,
  'sprayed-strokes': SPRAYED_STROKES_FRAGMENT,
  sumie: SUMIE_FRAGMENT,
  invert: INVERT_FRAGMENT,
  posterize: POSTERIZE_FRAGMENT,
  threshold: THRESHOLD_FRAGMENT,
  'black-white': BLACK_WHITE_FRAGMENT,
  'gaussian-blur': GAUSSIAN_BLUR_FRAGMENT,
  'box-blur': BOX_BLUR_FRAGMENT,
  'motion-blur': MOTION_BLUR_FRAGMENT,
  'radial-blur': RADIAL_BLUR_FRAGMENT,
  'lens-blur': LENS_BLUR_FRAGMENT,
  'tilt-shift': TILT_SHIFT_FRAGMENT,
  'field-blur': FIELD_BLUR_FRAGMENT,
  'iris-blur': IRIS_BLUR_FRAGMENT,
  'path-blur': PATH_BLUR_FRAGMENT,
  'spin-blur': SPIN_BLUR_FRAGMENT,
  'smart-sharpen': SMART_SHARPEN_FRAGMENT,
  'unsharp-mask': UNSHARP_MASK_FRAGMENT,
  'high-pass': HIGH_PASS_FRAGMENT,
  'add-noise': ADD_NOISE_FRAGMENT,
  pinch: PINCH_FRAGMENT,
  twirl: TWIRL_FRAGMENT,
  displace: DISPLACE_FRAGMENT,
  perspective: PERSPECTIVE_FRAGMENT,
  'lens-correction': LENS_CORRECTION_FRAGMENT,
  glass: GLASS_FRAGMENT,
  'ocean-ripple': OCEAN_RIPPLE_FRAGMENT,
  'polar-coords': POLAR_COORDS_FRAGMENT,
  shear: SHEAR_FRAGMENT,
  spherize: SPHERIZE_FRAGMENT,
  ripple: RIPPLE_FRAGMENT,
  wave: WAVE_FRAGMENT,
  zigzag: ZIGZAG_FRAGMENT,
  craquelure: CRACKLE_FRAGMENT,
  grain: GRAIN_FRAGMENT,
  'mosaic-tiles': MOSAIC_TILES_FRAGMENT,
  patchwork: PATCHWORK_FRAGMENT,
  'stained-glass': STAINED_GLASS_FRAGMENT,
  texturizer: TEXTURIZER_FRAGMENT,
  diffuse: DIFFUSE_FRAGMENT,
  emboss: EMBOSS_FRAGMENT,
  'find-edges': FIND_EDGES_FRAGMENT,
  extrude: EXTRUDE_FRAGMENT,
  'glowing-edges': GLOWING_EDGES_FRAGMENT,
  'oil-paint': OIL_PAINT_FRAGMENT,
  solarize: SOLARIZE_FRAGMENT,
  tiles: TILES_FRAGMENT,
  'trace-contour': TRACE_CONTOUR_FRAGMENT,
  wind: WIND_FRAGMENT,
  'color-halftone': COLOR_HALFTONE_FRAGMENT,
  crystallize: CRYSTALLIZE_FRAGMENT,
  facet: FACET_FRAGMENT,
  fragment: FRAGMENT_FRAGMENT,
  mezzotint: MEZZOTINT_FRAGMENT,
  mosaic: MOSAIC_FRAGMENT,
  pointillize: POINTILLIZE_FRAGMENT,
  clouds: CLOUDS_FRAGMENT,
  'difference-clouds': DIFFERENCE_CLOUDS_FRAGMENT,
  fibers: FIBERS_FRAGMENT,
  'lens-flare': LENS_FLARE_FRAGMENT,
  'lighting-effects': LIGHTING_EFFECTS_FRAGMENT,
  flame: FLAME_FRAGMENT,
  'picture-frame': PICTURE_FRAME_FRAGMENT,
  tree: TREE_FRAGMENT,
  'filter-gallery': FILTER_GALLERY_FRAGMENT,
  'adaptive-wide-angle': ADAPTIVE_WIDE_ANGLE_FRAGMENT,
  'camera-raw': CAMERA_RAW_FRAGMENT,
  liquify: LIQUIFY_FRAGMENT,
  'vanishing-point': VANISHING_POINT_FRAGMENT,
  'gradient-map': GRADIENT_MAP_FRAGMENT,
  custom: CUSTOM_FRAGMENT,
  maximum: MAXIMUM_FRAGMENT,
  minimum: MINIMUM_FRAGMENT,
  offset: OFFSET_FRAGMENT,
};

export function getShader(key: string): string | undefined {
  return SHADER_MAP[key];
}

export function getVertexShader(): string {
  return VERTEX_SHADER;
}
