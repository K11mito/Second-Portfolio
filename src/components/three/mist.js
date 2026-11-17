import * as THREE from 'three'

// The mist that lies on the cloud sea. Whatever stands in the cloud (the foot
// of the rock, a monastery's lower walls) pales into the cloud's colour toward
// the cloud tops, so the cloud does not end at a line drawn round it.
//
// The cloud's top runs between about 142 and 200 (see CloudSea): the mist is
// full at the level of the billows and gone by the highest of them (the
// library's terrace stands just there: its foundations are in the mist, its
// walls clear of it).
export const MIST = {
  uniforms: { uMist: { value: new THREE.Color('#d6dde8') } },
  // how much mist there is at a height y (GLSL), from 0 (clear) to its most
  glsl: (y) => `((1.0 - smoothstep(160.0, 206.0, ${y})) * 0.58)`,
}

/**
 * Give a standard material the mist too. (It keeps any shader changes of its
 * own: this wraps them.)
 * @param {THREE.MeshStandardMaterial} material
 */
export function withMist(material) {
  const before = material.onBeforeCompile
  const key = material.customProgramCacheKey
  material.onBeforeCompile = (shader, renderer) => {
    before?.call(material, shader, renderer)
    shader.uniforms.uMist = MIST.uniforms.uMist
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying float vMistY;')
      .replace('#include <project_vertex>', '#include <project_vertex>\nvMistY = (modelMatrix * vec4(transformed, 1.0)).y;')
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform vec3 uMist;\nvarying float vMistY;')
      .replace('#include <opaque_fragment>', `outgoingLight = mix(outgoingLight, uMist, ${MIST.glsl('vMistY')});\n#include <opaque_fragment>`)
  }
  material.customProgramCacheKey = () => `${key ? key.call(material) : ''}|mist`
  return material
}
