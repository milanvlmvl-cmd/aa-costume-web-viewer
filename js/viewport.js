/**
 * Three.js WebGL2 3D viewport with ArcheAge Blinn-Phong + Normal/Specular GLSL shader
 * and instant GPU texture hot-swapping.
 */

import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";

const VERT_SHADER = /* glsl */ `
attribute vec4 aTangent;

varying vec3 vWorldPos;
varying vec3 vNormal;
varying vec2 vUV;
varying vec3 vTangent;
varying float vBitangentSign;

void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWorldPos = wp.xyz;
  mat3 nmat = mat3(modelMatrix);
  vNormal = normalize(nmat * normal);
  vTangent = normalize(nmat * aTangent.xyz);
  vBitangentSign = aTangent.w;
  vUV = uv;
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const FRAG_SHADER = /* glsl */ `
uniform sampler2D uDiffuseMap;
uniform sampler2D uNormalMap;
uniform sampler2D uSpecularMap;

uniform int uHasDiffuse;
uniform int uHasNormal;
uniform int uHasSpecular;
uniform int uSplitSpecular;
uniform int uIsSkin;
uniform int uShadingMode; // 0=lit, 1=diffuse, 2=normal, 3=specular

uniform float uAlphaTest;
uniform float uShininess;
uniform float uSpecLevel;
uniform vec3 uSpecColor;
uniform vec3 uLightDir;

varying vec3 vWorldPos;
varying vec3 vNormal;
varying vec2 vUV;
varying vec3 vTangent;
varying float vBitangentSign;

vec3 srgbToLinear(vec3 c) {
  return pow(max(c, vec3(0.0)), vec3(2.2));
}

vec3 linearToSrgb(vec3 c) {
  return pow(max(c, vec3(0.0)), vec3(1.0 / 2.2));
}

void main() {
  vec4 diffSample = (uHasDiffuse == 1)
    ? texture2D(uDiffuseMap, vUV)
    : (uIsSkin == 1 ? vec4(0.76, 0.60, 0.50, 1.0) : vec4(0.72, 0.74, 0.78, 1.0));

  if (uAlphaTest > 0.001 && diffSample.a < uAlphaTest) {
    discard;
  }

  vec3 N = normalize(vNormal);
  if (uHasNormal == 1) {
    vec3 T = normalize(vTangent - dot(vTangent, N) * N);
    vec3 B = cross(N, T) * vBitangentSign;
    vec3 mapN = texture2D(uNormalMap, vUV).xyz * 2.0 - 1.0;
    N = normalize(mat3(T, B, N) * mapN);
  }

  vec3 specSample = (uHasSpecular == 1) ? texture2D(uSpecularMap, vUV).rgb : vec3(0.08);

  if (uShadingMode == 1) {
    gl_FragColor = vec4(diffSample.rgb, 1.0);
    return;
  }
  if (uShadingMode == 2) {
    gl_FragColor = vec4(N * 0.5 + 0.5, 1.0);
    return;
  }
  if (uShadingMode == 3) {
    gl_FragColor = vec4(specSample, 1.0);
    return;
  }

  vec3 albedo = srgbToLinear(diffSample.rgb);
  vec3 V = normalize(cameraPosition - vWorldPos);
  vec3 L1 = normalize(uLightDir);
  vec3 L2 = normalize(vec3(-uLightDir.x, 0.55, -uLightDir.z));

  float ndl1 = max(dot(N, L1), 0.0);
  float ndl2 = max(dot(N, L2), 0.0);

  // Hemisphere studio ambient (Y-up in Three.js world space)
  float hemi = N.y * 0.5 + 0.5;
  vec3 ambient = mix(vec3(0.10, 0.11, 0.14), vec3(0.26, 0.28, 0.32), hemi);

  vec3 specTint;
  float shininess = max(uShininess, 4.0);
  float envStrength = 0.0;
  if (uSplitSpecular == 1 && uHasSpecular == 1) {
    float specInt = specSample.r;
    envStrength = specSample.g * 0.35;
    shininess = mix(8.0, max(uShininess, 96.0), specSample.b);
    specTint = mix(vec3(1.0), albedo, 0.35) * specInt * uSpecColor * clamp(uSpecLevel, 0.2, 3.0);
  } else {
    specTint = srgbToLinear(specSample) * uSpecColor * clamp(uSpecLevel, 0.2, 3.0);
  }

  vec3 H1 = normalize(L1 + V);
  vec3 H2 = normalize(L2 + V);
  float spec1 = pow(max(dot(N, H1), 0.0), shininess) * ndl1;
  float spec2 = pow(max(dot(N, H2), 0.0), shininess) * ndl2 * 0.35;

  float fresnel = pow(1.0 - max(dot(N, V), 0.0), 3.0);
  vec3 envRefl = mix(vec3(0.08, 0.10, 0.14), vec3(0.45, 0.50, 0.60), reflect(-V, N).y * 0.5 + 0.5);

  vec3 color = albedo * (ambient + ndl1 * vec3(1.05, 1.02, 0.98) + ndl2 * vec3(0.32, 0.36, 0.44));
  color += specTint * (spec1 * vec3(1.0, 0.98, 0.95) + spec2 * vec3(0.4, 0.45, 0.55));
  color += envRefl * (envStrength * (0.25 + 0.75 * fresnel));
  color += albedo * fresnel * 0.08;

  color = color / (color + vec3(1.0));
  gl_FragColor = vec4(linearToSrgb(color), 1.0);
}
`;

export class CostumeViewport {
  constructor(container) {
    this.container = container;
    this.scene = new THREE.Scene();

    this.bgPresets = [
      { name: "Dark", color: new THREE.Color(0x1b1e26) },
      { name: "Grey", color: new THREE.Color(0x3d4048) },
      { name: "Light", color: new THREE.Color(0xd6dbe3) },
    ];
    this.bgIndex = 0;
    this.scene.background = this.bgPresets[0].color;

    const w = Math.max(1, container.clientWidth);
    const h = Math.max(1, container.clientHeight);
    this.camera = new THREE.PerspectiveCamera(40, w / h, 0.02, 100);
    this.camera.position.set(0, 1.15, 2.5);

    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: "high-performance" });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(w, h);
    container.appendChild(this.renderer.domElement);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.target.set(0, 0.95, 0);
    this.controls.update();

    this.grid = new THREE.GridHelper(6, 24, 0x555c6e, 0x2e323d);
    this.scene.add(this.grid);

    this.modelRoot = new THREE.Group();
    // CryEngine is Z-up, facing -Y. Rotate -90 deg around X -> Y-up, facing +Z!
    this.modelRoot.rotation.x = -Math.PI / 2;
    this.scene.add(this.modelRoot);

    this.wireRoot = new THREE.Group();
    this.wireRoot.rotation.x = -Math.PI / 2;
    this.wireRoot.visible = false;
    this.scene.add(this.wireRoot);

    this.textures = new Map(); // texKey -> THREE.DataTexture
    this.subsetMeshes = [];    // { mesh, wire, mat }
    this.shaderMaterials = []; // THREE.ShaderMaterial[]
    this.shadingMode = 0;
    this.lightAzimuthDeg = -35;
    this.dummyTex = this._makeDummyTexture();

    this._onResize = () => this.resize();
    window.addEventListener("resize", this._onResize);
    this._ro = new ResizeObserver(() => this.resize());
    this._ro.observe(container);

    this._animate = () => {
      this._rafId = requestAnimationFrame(this._animate);
      this.controls.update();
      this.renderer.render(this.scene, this.camera);
    };
    this._animate();
  }

  _makeDummyTexture() {
    const tex = new THREE.DataTexture(new Uint8Array([128, 128, 255, 255]), 1, 1, THREE.RGBAFormat);
    tex.needsUpdate = true;
    return tex;
  }

  _makeDataTexture(rgba, width, height) {
    const tex = new THREE.DataTexture(new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength), width, height, THREE.RGBAFormat);
    tex.flipY = false; // CryEngine UV V=0 is top of image
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.magFilter = THREE.LinearFilter;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.generateMipmaps = true;
    tex.needsUpdate = true;
    return tex;
  }

  _lightVector() {
    const az = (this.lightAzimuthDeg * Math.PI) / 180;
    return new THREE.Vector3(Math.sin(az) * 0.8, 0.65, Math.cos(az) * 0.8).normalize();
  }

  resize() {
    const w = Math.max(1, this.container.clientWidth);
    const h = Math.max(1, this.container.clientHeight);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
  }

  clearModel() {
    for (const { mesh, wire } of this.subsetMeshes) {
      mesh.geometry.dispose();
      mesh.material.dispose();
      wire.geometry.dispose();
      wire.material.dispose();
    }
    this.subsetMeshes = [];
    this.shaderMaterials = [];
    this.modelRoot.clear();
    this.wireRoot.clear();

    for (const tex of this.textures.values()) {
      tex.dispose();
    }
    this.textures.clear();
  }

  setModel(model) {
    this.clearModel();
    if (!model) return;

    // Upload all decoded textures
    for (const [key, asset] of model.textures.entries()) {
      if (asset.rgba && asset.width > 0 && asset.height > 0) {
        this.textures.set(key, this._makeDataTexture(asset.rgba, asset.width, asset.height));
      }
    }

    const lightDir = this._lightVector();
    const wireMat = new THREE.MeshBasicMaterial({
      color: 0x26d9ff,
      wireframe: true,
      transparent: true,
      opacity: 0.35,
      depthTest: true,
    });

    for (const sub of model.subsets) {
      if (sub.numIndices <= 0) continue;
      const mat = model.materials[sub.matId] || {
        index: sub.matId,
        name: `Material_${sub.matId}`,
        visible: true,
        splitSpecular: false,
        isSkin: false,
        alphaTest: 0,
        shininess: 32,
        specularLevel: 1,
        specularColor: [1, 1, 1],
      };

      const geom = new THREE.BufferGeometry();
      geom.setAttribute("position", new THREE.BufferAttribute(model.positions, 3));
      geom.setAttribute("normal", new THREE.BufferAttribute(model.normals, 3));
      geom.setAttribute("uv", new THREE.BufferAttribute(model.uvs, 2));
      geom.setAttribute("aTangent", new THREE.BufferAttribute(model.tangents, 4));
      const subIndices = model.indices.subarray(sub.firstIndex, sub.firstIndex + sub.numIndices);
      geom.setIndex(new THREE.BufferAttribute(subIndices, 1));

      const diffTex = mat.diffuseKey ? this.textures.get(mat.diffuseKey) : null;
      const nrmTex = mat.normalKey ? this.textures.get(mat.normalKey) : null;
      const specTex = mat.specularKey ? this.textures.get(mat.specularKey) : null;

      const smat = new THREE.ShaderMaterial({
        vertexShader: VERT_SHADER,
        fragmentShader: FRAG_SHADER,
        side: THREE.DoubleSide,
        uniforms: {
          uDiffuseMap: { value: diffTex || this.dummyTex },
          uNormalMap: { value: nrmTex || this.dummyTex },
          uSpecularMap: { value: specTex || this.dummyTex },
          uHasDiffuse: { value: diffTex ? 1 : 0 },
          uHasNormal: { value: nrmTex ? 1 : 0 },
          uHasSpecular: { value: specTex ? 1 : 0 },
          uSplitSpecular: { value: mat.splitSpecular ? 1 : 0 },
          uIsSkin: { value: mat.isSkin ? 1 : 0 },
          uShadingMode: { value: this.shadingMode },
          uAlphaTest: { value: mat.alphaTest || 0 },
          uShininess: { value: mat.shininess || 32 },
          uSpecLevel: { value: mat.specularLevel || 1 },
          uSpecColor: { value: new THREE.Vector3(...(mat.specularColor || [1, 1, 1])) },
          uLightDir: { value: lightDir.clone() },
        },
      });
      smat.userData.matRef = mat;

      const mesh = new THREE.Mesh(geom, smat);
      mesh.visible = mat.visible;
      this.modelRoot.add(mesh);

      const wire = new THREE.Mesh(geom, wireMat.clone());
      wire.visible = mat.visible;
      this.wireRoot.add(wire);

      this.subsetMeshes.push({ mesh, wire, mat });
      this.shaderMaterials.push(smat);
    }

    this.frameModel(model);
  }

  frameModel(model) {
    if (!model) {
      this.controls.target.set(0, 1.0, 0);
      this.camera.position.set(0, 1.15, 2.6);
      this.controls.update();
      return;
    }
    // Transform CryEngine Z-up bbox -> Three.js Y-up (x, z, -y)
    const cx = (model.bboxMin[0] + model.bboxMax[0]) * 0.5;
    const cy = (model.bboxMin[2] + model.bboxMax[2]) * 0.5;
    const cz = -(model.bboxMin[1] + model.bboxMax[1]) * 0.5;
    const dx = model.bboxMax[0] - model.bboxMin[0];
    const dy = model.bboxMax[2] - model.bboxMin[2];
    const dz = model.bboxMax[1] - model.bboxMin[1];
    const extent = Math.max(0.4, Math.hypot(dx, dy, dz));
    const dist = extent * 1.35;

    this.controls.target.set(cx, cy, cz);
    this.camera.position.set(cx, cy + extent * 0.08, cz - dist);
    this.controls.update();
  }

  updateTexture(texKey, rgba, width, height) {
    const old = this.textures.get(texKey);
    const next = this._makeDataTexture(rgba, width, height);
    this.textures.set(texKey, next);

    for (const smat of this.shaderMaterials) {
      const mat = smat.userData.matRef;
      if (!mat) continue;
      if (mat.diffuseKey === texKey) {
        smat.uniforms.uDiffuseMap.value = next;
        smat.uniforms.uHasDiffuse.value = 1;
      }
      if (mat.normalKey === texKey) {
        smat.uniforms.uNormalMap.value = next;
        smat.uniforms.uHasNormal.value = 1;
      }
      if (mat.specularKey === texKey) {
        smat.uniforms.uSpecularMap.value = next;
        smat.uniforms.uHasSpecular.value = 1;
      }
    }
    if (old) old.dispose();
  }

  setMaterialVisible(matIndex, visible) {
    for (const item of this.subsetMeshes) {
      if (item.mat.index === matIndex) {
        item.mesh.visible = visible;
        item.wire.visible = visible;
      }
    }
  }

  setShadingMode(modeIdx) {
    this.shadingMode = modeIdx;
    for (const smat of this.shaderMaterials) {
      smat.uniforms.uShadingMode.value = modeIdx;
    }
  }

  setWireframe(enabled) {
    this.wireRoot.visible = enabled;
  }

  setShowGrid(enabled) {
    this.grid.visible = enabled;
  }

  setLightAzimuth(deg) {
    this.lightAzimuthDeg = deg;
    const v = this._lightVector();
    for (const smat of this.shaderMaterials) {
      smat.uniforms.uLightDir.value.copy(v);
    }
  }

  cycleBackground() {
    this.bgIndex = (this.bgIndex + 1) % this.bgPresets.length;
    const preset = this.bgPresets[this.bgIndex];
    this.scene.background = preset.color;
    return preset.name;
  }
}
